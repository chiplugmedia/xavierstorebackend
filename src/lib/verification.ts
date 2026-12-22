import crypto from 'crypto';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { getGgConfig, gg, ggRaw, ggErrorFrom, ggSellNaira, ggCostNaira, GgError, type GgConfig, type GgReply } from '@/lib/globalgle';

/* ------------------------------------------------------------------ */
/* Account Verification through Globalgle (/v1/verification/*),         */
/* e.g. "Instagram Blue Tick", paid from the user's wallet.             */
/*                                                                      */
/*  GET  /verification/packages        → packages, fields, durations    */
/*  POST /verification/applications {package_id, duration_id, info}     */
/*       + Idempotency-Key → { application: { id, status: pending } }   */
/*  GET  /verification/applications/:id → pending → subscribed / approved */
/*       / rejected (rejection_reason), starts_at, expires_at            */
/*                                                                      */
/* Wallet: charge + save in one transaction, then apply.                */
/*  - clear refusal (4xx, 502, 503) → refund now                        */
/*  - unclear (timeout, other 5xx)  → "review" for an admin             */
/*  - rejected later                → refund (Globalgle refunds us)     */
/* ------------------------------------------------------------------ */

export class VerifyError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const str = (v: any) => String(v ?? '').trim();
const num = (v: any) => {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);
const sqlDate = (v: any) => {
  const d = v ? new Date(v) : null;
  return d && !isNaN(d.getTime()) ? d.toISOString().slice(0, 19).replace('T', ' ') : null;
};
export const verifyRef = (id: number) => `VER-${String(id).padStart(6, '0')}`;

/* ------------------------------ table ------------------------------ */

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`verification_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`package_id\` VARCHAR(40) NOT NULL,
    \`package_name\` VARCHAR(160) NOT NULL DEFAULT '',
    \`duration_id\` VARCHAR(40) NULL,
    \`duration_label\` VARCHAR(60) NULL,
    \`info\` TEXT NULL COMMENT 'JSON: what the user entered (handle, …)',
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'taken from the user wallet (NGN)',
    \`cost_usd\` DECIMAL(12,2) NOT NULL DEFAULT 0,
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`usd_rate\` DECIMAL(12,4) NOT NULL DEFAULT 0,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'processing' COMMENT 'processing | pending | active | rejected | expired | review | refunded',
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`refund_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`request_id\` VARCHAR(60) NOT NULL,
    \`provider_id\` VARCHAR(40) NULL,
    \`rejection_reason\` VARCHAR(255) NULL,
    \`starts_at\` DATETIME NULL,
    \`expires_at\` DATETIME NULL,
    \`error\` VARCHAR(255) NULL,
    \`raw\` TEXT NULL,
    \`checked_at\` DATETIME NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_ver_request\` (\`request_id\`),
    INDEX \`idx_ver_user\` (\`user_id\`, \`created_at\`),
    INDEX \`idx_ver_provider\` (\`provider_id\`),
    INDEX \`idx_ver_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  ensured = true;
}

/* ------------------------------ packages ------------------------------ */

type Field = { key: string; label: string; required: boolean };
type Duration = { id: string; label: string; days: number; usd: number };
type Pkg = { id: string; name: string; fields: Field[]; durations: Duration[] };

let cache: { at: number; list: Pkg[] } | null = null;
const TTL = 5 * 60 * 1000;
export const clearVerificationCache = () => {
  cache = null;
};

async function rawPackages(c: GgConfig): Promise<Pkg[]> {
  if (cache && Date.now() - cache.at < TTL) return cache.list;
  const j: any = await gg(c, 'GET', '/verification/packages', undefined, 'Could not load verification packages.');
  const list: Pkg[] = (Array.isArray(j?.packages) ? j.packages : [])
    .map((p: any) => ({
      id: str(p.id),
      name: str(p.name),
      fields: (Array.isArray(p.fields) ? p.fields : [])
        .map((f: any) => ({ key: str(f.key), label: str(f.label) || str(f.key), required: f.required === true }))
        .filter((f: Field) => /^[A-Za-z0-9_]{1,40}$/.test(f.key)),
      durations: (Array.isArray(p.durations) ? p.durations : [])
        .map((d: any) => ({ id: str(d.id), label: str(d.label) || str(d.id), days: Number(d.days) || 0, usd: num(d.price_usd_net ?? d.price_usd) }))
        .filter((d: Duration) => d.id && d.usd > 0),
    }))
    .filter((p: Pkg) => p.id && p.name && p.durations.length);
  cache = { at: Date.now(), list };
  return list;
}

async function requireOn() {
  const c = await getGgConfig();
  if (!c.enabled.verification || !c.apiKey || !(c.usdRate > 0)) throw new VerifyError('Account verification is not available right now.', 503, 'DISABLED');
  return c;
}

/** The user's page: packages priced in naira */
export async function listVerificationPackages() {
  const c = await getGgConfig();
  if (!c.enabled.verification || !c.apiKey || !(c.usdRate > 0)) return { enabled: false, packages: [] as any[] };
  return {
    enabled: true,
    packages: (await rawPackages(c)).map((p) => ({
      id: p.id,
      name: p.name,
      fields: p.fields,
      durations: p.durations.map((d) => ({ id: d.id, label: d.label, days: d.days, price: ggSellNaira(d.usd, c, 'verification') })),
    })),
  };
}

/** Admin: cost and sell price per duration */
export async function adminVerificationPackages() {
  const c = await getGgConfig();
  if (!c.apiKey) return [];
  clearVerificationCache();
  return (await rawPackages(c)).map((p) => ({
    ...p,
    durations: p.durations.map((d) => ({ ...d, cost: ggCostNaira(d.usd, c), price: c.usdRate > 0 ? ggSellNaira(d.usd, c, 'verification') : null })),
  }));
}

/* ------------------------------ wallet ------------------------------ */

async function refund(id: number, status: string, reason: string) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM verification_orders WHERE id = ? FOR UPDATE', [id]);
    const o = (rows as any[])[0];
    if (!o || Number(o.refunded)) return false;
    const amt = round2(Number(o.charge));
    await conn.execute('UPDATE verification_orders SET refunded = 1, refund_amount = ?, status = ?, error = COALESCE(error, ?) WHERE id = ?', [amt, status, reason.slice(0, 255), id]);
    if (amt > 0) {
      await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amt, o.username]);
      await conn.execute('INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)', [
        o.username,
        'Refund',
        amt.toFixed(2),
        `Refund · ${o.package_name}`.slice(0, 255),
        verifyRef(o.id),
        timeStr(),
        nowSql(),
      ]);
    }
    return true;
  });
}

/* ------------------------------ status ------------------------------ */

const STATUS_MAP: Record<string, string> = {
  pending: 'pending',
  processing: 'pending',
  in_review: 'pending',
  submitted: 'pending',
  subscribed: 'active',
  approved: 'active',
  active: 'active',
  completed: 'active',
  verified: 'active',
  expired: 'expired',
  rejected: 'rejected',
  declined: 'rejected',
  failed: 'rejected',
  cancelled: 'rejected',
  canceled: 'rejected',
};

async function apply(id: number, a: any, raw?: string) {
  if (!a || typeof a !== 'object') return;
  const st = STATUS_MAP[str(a.status).toLowerCase()] || null;
  await execute(
    `UPDATE verification_orders SET starts_at = COALESCE(?, starts_at), expires_at = COALESCE(?, expires_at),
        rejection_reason = COALESCE(?, rejection_reason), raw = COALESCE(?, raw), checked_at = NOW() WHERE id = ?`,
    [sqlDate(a.starts_at), sqlDate(a.expires_at), str(a.rejection_reason).slice(0, 255) || null, raw ? raw.slice(0, 4000) : null, id]
  );
  if (st === 'rejected') {
    // Globalgle does not take the money for a rejected application → the customer is refunded
    await refund(id, 'rejected', str(a.rejection_reason) || 'Rejected');
  } else if (st) {
    await execute(`UPDATE verification_orders SET status = ?, error = IF(? = 'review', error, NULL) WHERE id = ? AND refunded = 0`, [st, st, id]);
  }
}

export function publicVerification(o: any) {
  let info: Record<string, string> = {};
  try {
    info = o.info ? JSON.parse(o.info) : {};
  } catch {}
  return {
    id: Number(o.id),
    ref: verifyRef(Number(o.id)),
    packageName: o.package_name,
    duration: o.duration_label || null,
    info,
    amount: Number(o.charge) || 0,
    status: o.status as string,
    refunded: !!Number(o.refunded),
    refundAmount: Number(o.refund_amount) || 0,
    rejectionReason: o.rejection_reason || null,
    startsAt: o.starts_at ? new Date(o.starts_at).toISOString() : null,
    expiresAt: o.expires_at ? new Date(o.expires_at).toISOString() : null,
    createdAt: new Date(o.created_at).toISOString(),
  };
}

/* ------------------------------ apply ------------------------------ */

const REVIEW_MSG = 'We could not confirm this application with the provider. It is under review: if it did not go through, you will be refunded.';

export async function applyForVerification(username: string, input: any) {
  const c = await requireOn();
  await ensureTable();
  const u = await queryRow<any>('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new VerifyError('Account not found.', 404);
  const pkg = (await rawPackages(c)).find((p) => p.id === str(input.packageId));
  if (!pkg) throw new VerifyError('That verification package is not available. Pick another.', 404);
  const dur = pkg.durations.find((d) => d.id === str(input.durationId)) || (pkg.durations.length === 1 ? pkg.durations[0] : null);
  if (!dur) throw new VerifyError('Choose a duration.');

  // only the package's own fields, trimmed; required ones must be filled
  const given = input.info && typeof input.info === 'object' ? input.info : {};
  const info: Record<string, string> = {};
  for (const f of pkg.fields) {
    const v = str(given[f.key]).slice(0, 200);
    if (f.required && !v) throw new VerifyError(`Enter ${f.label}.`);
    if (v) info[f.key] = v;
  }

  const charge = ggSellNaira(dur.usd, c, 'verification');
  if (!(charge > 0)) throw new VerifyError('This package is being repriced. Please try again shortly.', 409);
  const dup = await queryRow<any>(
    `SELECT id FROM verification_orders WHERE user_id = ? AND package_id = ? AND info = ? AND status IN ('processing','review') AND created_at > (NOW() - INTERVAL 90 SECOND) LIMIT 1`,
    [u.id, pkg.id, JSON.stringify(info)]
  );
  if (dup) throw new VerifyError('You just applied for this. Check My applications before trying again.', 409, 'DUPLICATE');

  const requestId = `VER${Date.now()}${crypto.randomBytes(5).toString('hex')}`.toUpperCase();
  const id = await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT id, funds, status FROM users WHERE id = ? FOR UPDATE', [u.id]);
    const me = (rows as any[])[0];
    const st = str(me?.status).toLowerCase();
    if (st === 'suspended' || st === 'banned') throw new VerifyError('Your account cannot make purchases right now. Contact support.', 403);
    if ((parseFloat(me.funds || '0') || 0) + 1e-9 < charge) throw new VerifyError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [charge, u.id]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO verification_orders (user_id, username, package_id, package_name, duration_id, duration_label, info, charge, cost_usd, cost, usd_rate, request_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing')`,
      [u.id, username, pkg.id, pkg.name.slice(0, 160), dur.id, dur.label.slice(0, 60), JSON.stringify(info), charge, dur.usd, ggCostNaira(dur.usd, c), c.usdRate, requestId]
    );
    const newId = Number(ins.insertId);
    await conn.execute('INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)', [
      username,
      'Verification',
      charge.toFixed(2),
      `${pkg.name} · ${dur.label}`.slice(0, 255),
      verifyRef(newId),
      timeStr(),
      nowSql(),
    ]);
    return newId;
  });

  const body = { package_id: Number(pkg.id) || pkg.id, duration_id: dur.id, info };
  let r: GgReply;
  try {
    r = await ggRaw(c, 'POST', '/verification/applications', body, { idempotencyKey: requestId, timeoutMs: 90000 });
  } catch (e: any) {
    await execute(`UPDATE verification_orders SET status = 'review', error = ? WHERE id = ?`, [`${e?.code || 'NETWORK'}: ${e?.message || ''}`.slice(0, 255), id]);
    throw new VerifyError(REVIEW_MSG, 502, 'REVIEW');
  }

  if (r.http >= 200 && r.http < 300) {
    const a = r.json?.application || {};
    const usd = num(a.charge_usd) || dur.usd;
    await execute('UPDATE verification_orders SET provider_id = ?, cost_usd = ?, cost = ?, status = ? WHERE id = ?', [str(a.id) || null, usd, ggCostNaira(usd, c), 'pending', id]);
    await apply(id, a, r.text);
    return publicVerification(await queryRow<any>('SELECT * FROM verification_orders WHERE id = ?', [id]));
  }

  const err = ggErrorFrom(r, 'The application could not be sent.');
  if ((r.http >= 400 && r.http < 500) || r.http === 502 || r.http === 503) {
    await execute('UPDATE verification_orders SET error = ?, raw = ? WHERE id = ?', [`${err.code}: ${str(r.json?.message)}`.slice(0, 255), r.text.slice(0, 4000), id]);
    await refund(id, 'refunded', err.code);
    if (err.code === 'price_changed') {
      clearVerificationCache();
      throw new VerifyError('The price just changed. You have not been charged; please check the new price.', 409, 'PRICE_CHANGED');
    }
    throw new VerifyError(`${err.message.replace(/[.\s]+$/, '')}. You have not been charged.`, err.status >= 500 ? 503 : err.status, 'FAILED');
  }
  await execute(`UPDATE verification_orders SET status = 'review', error = ?, raw = ? WHERE id = ?`, [`HTTP ${r.http}: ${err.code}`.slice(0, 255), r.text.slice(0, 4000), id]);
  throw new VerifyError(REVIEW_MSG, 502, 'REVIEW');
}

/* ------------------------------ refresh ------------------------------ */

export async function refreshVerification(id: number, force = false) {
  const o = await queryRow<any>('SELECT *, TIMESTAMPDIFF(SECOND, checked_at, NOW()) AS since FROM verification_orders WHERE id = ?', [id]);
  if (!o || !o.provider_id || Number(o.refunded)) return;
  if (!force && o.since !== null && Number(o.since) < 60) return;
  const c = await getGgConfig();
  if (!c.apiKey) return;
  const r = await ggRaw(c, 'GET', `/verification/applications/${encodeURIComponent(o.provider_id)}`);
  if (r.http >= 200 && r.http < 300) await apply(id, r.json?.application || r.json, r.text);
  else await execute('UPDATE verification_orders SET checked_at = NOW() WHERE id = ?', [id]);
}

export async function listVerifications(username: string) {
  await ensureTable();
  const sql = 'SELECT * FROM verification_orders WHERE username = ? ORDER BY id DESC LIMIT 50';
  const rows = await query<any>(sql, [username]);
  const open = rows.filter((o: any) => o.status === 'pending' && o.provider_id).slice(0, 5);
  if (open.length) {
    await Promise.all(open.map((o: any) => refreshVerification(Number(o.id)).catch(() => {})));
    return (await query<any>(sql, [username])).map(publicVerification);
  }
  return rows.map(publicVerification);
}

/** Cron: follow pending applications (approval can take days) */
export async function refreshOpenVerifications(limit = 30) {
  await ensureTable();
  const rows = await query<any>(
    `SELECT id FROM verification_orders WHERE status = 'pending' AND provider_id IS NOT NULL AND refunded = 0
      AND (checked_at IS NULL OR checked_at < (NOW() - INTERVAL 10 MINUTE)) ORDER BY checked_at LIMIT ${Math.max(1, Math.min(100, limit))}`
  );
  for (const r of rows) await refreshVerification(Number(r.id), true).catch(() => {});
  return rows.length;
}

/** Webhook: verification.* events carry the application (flat or under "application") */
export async function handleVerificationEvent(event: string, data: any, raw: string) {
  await ensureTable();
  const a = data?.application && !data.id ? data.application : data;
  const pid = str(a?.id);
  if (!pid) return 'no_id';
  const o = await queryRow<any>('SELECT id FROM verification_orders WHERE provider_id = ? ORDER BY id DESC LIMIT 1', [pid]);
  if (!o) return 'unknown_application';
  await apply(Number(o.id), a, raw);
  return event;
}

/* ------------------------------ admin ------------------------------ */

export async function adminListVerifications(opts: { status?: string; search?: string; page?: number }) {
  await ensureTable();
  const where: string[] = [];
  const args: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.search) {
    where.push('(username LIKE ? OR package_name LIKE ? OR info LIKE ? OR provider_id LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM verification_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM verification_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders,
            COALESCE(SUM(CASE WHEN refunded = 0 AND status IN ('pending','active','expired') THEN charge END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN refunded = 0 AND status IN ('pending','active','expired') THEN charge - cost END), 0) AS profit,
            COALESCE(SUM(status IN ('review','processing','pending')), 0) AS open
       FROM verification_orders WHERE created_at > (NOW() - INTERVAL 30 DAY)`
  );
  return {
    total,
    page,
    limit,
    orders: rows.map((o: any) => ({
      ...publicVerification(o),
      username: o.username,
      costUsd: Number(o.cost_usd) || 0,
      cost: Number(o.cost) || 0,
      providerId: o.provider_id || null,
      error: o.error || null,
    })),
    stats: { orders: Number(stats?.orders || 0), revenue: Number(stats?.revenue || 0), profit: Number(stats?.profit || 0), open: Number(stats?.open || 0) },
  };
}

export async function adminResolveVerification(id: number, action: 'refund' | 'recheck') {
  await ensureTable();
  const o = await queryRow<any>('SELECT * FROM verification_orders WHERE id = ?', [id]);
  if (!o) throw new VerifyError('Application not found.', 404);
  if (action === 'refund') {
    if (Number(o.refunded)) throw new VerifyError('Already refunded.');
    await refund(id, 'refunded', 'Refunded by admin');
    return 'Refunded to the user’s wallet.';
  }
  if (!o.provider_id) throw new VerifyError('This application never reached the provider. Check the Globalgle dashboard, then refund it if nothing was charged there.');
  await refreshVerification(id, true);
  const now = await queryRow<any>('SELECT status FROM verification_orders WHERE id = ?', [id]);
  return `Status: ${now?.status || 'unknown'}.`;
}

export { GgError };
