import crypto from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { getGgConfig, gg, ggRaw, ggErrorFrom, ggSellNaira, ggCostNaira, GgError, type GgConfig, type GgReply, type GgService } from '@/lib/globalgle';

/* ------------------------------------------------------------------ */
/* eSIM through Globalgle (/v1/esim/*), paid from the user's wallet.    */
/*                                                                      */
/*  1. User picks a plan + duration (price = Globalgle net USD × ₦ rate  */
/*     + markup, worked out on the server).                             */
/*  2. User's phone IMEI is checked (POST /esim/imei-checks) until it   */
/*     passes.                                                          */
/*  3. Wallet is charged and the order saved in one DB transaction,     */
/*     then POST /esim/orders with our reference as Idempotency-Key.    */
/*     - clear refusal (4xx, 424, 502 provider_error, 503) → refund now */
/*     - unclear (timeout, other 5xx) → "review" for an admin           */
/*  4. Delivery (QR + activation code) arrives by webhook or re-check.  */
/* Plans that need an IMEI screenshot are hidden until the upload       */
/* endpoint is integrated.                                              */
/* ------------------------------------------------------------------ */

export class EsimError extends Error {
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
export const esimRef = (id: number) => `ESIM-${String(id).padStart(6, '0')}`;

/* ------------------------------ tables ------------------------------ */

let ensured = false;
export async function ensureEsimTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`esim_imei_checks\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`provider_check_id\` VARCHAR(40) NOT NULL,
    \`imei\` VARCHAR(20) NOT NULL,
    \`carrier_id\` VARCHAR(40) NOT NULL,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'pending',
    \`supported\` TINYINT(1) NULL,
    \`device_name\` VARCHAR(120) NULL,
    \`message\` VARCHAR(255) NULL,
    \`used\` TINYINT(1) NOT NULL DEFAULT 0,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`checked_at\` DATETIME NULL,
    INDEX \`idx_esim_check_user\` (\`user_id\`, \`created_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await execute(`CREATE TABLE IF NOT EXISTS \`esim_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`carrier_id\` VARCHAR(40) NOT NULL,
    \`plan_name\` VARCHAR(160) NOT NULL DEFAULT '',
    \`country\` VARCHAR(80) NULL,
    \`allowance\` VARCHAR(40) NULL,
    \`duration_id\` VARCHAR(40) NULL,
    \`duration_label\` VARCHAR(60) NULL,
    \`imei\` VARCHAR(20) NULL,
    \`device_name\` VARCHAR(120) NULL,
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'taken from the user wallet (NGN)',
    \`cost_usd\` DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT 'charged by Globalgle',
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'cost in NGN at the rate used',
    \`usd_rate\` DECIMAL(12,4) NOT NULL DEFAULT 0,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'processing' COMMENT 'processing | delivered | rejected | expired | review | refunded',
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`refund_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`request_id\` VARCHAR(60) NOT NULL,
    \`provider_order_id\` VARCHAR(40) NULL,
    \`qr_url\` VARCHAR(500) NULL,
    \`activation_code\` VARCHAR(500) NULL,
    \`phone_number\` VARCHAR(40) NULL,
    \`location\` VARCHAR(120) NULL,
    \`expires_at\` DATETIME NULL,
    \`error\` VARCHAR(255) NULL,
    \`raw\` TEXT NULL,
    \`checked_at\` DATETIME NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_esim_request\` (\`request_id\`),
    INDEX \`idx_esim_user\` (\`user_id\`, \`created_at\`),
    INDEX \`idx_esim_provider\` (\`provider_order_id\`),
    INDEX \`idx_esim_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // kind: new (an eSIM line) | renew | reissue | plan_change (all point at parent_id = the line) | travel (data eSIM)
  const cols: [string, string][] = [
    ['kind', "VARCHAR(20) NOT NULL DEFAULT 'new'"],
    ['parent_id', 'INT UNSIGNED NULL'],
    ['iccid', 'VARCHAR(40) NULL'],
    ['apn', 'VARCHAR(60) NULL'],
    ['note', 'VARCHAR(255) NULL'],
    ['usage_json', 'VARCHAR(500) NULL'],
    ['usage_at', 'DATETIME NULL'],
  ];
  for (const [col, ddl] of cols) {
    const has = await queryRow<any>(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'esim_orders' AND COLUMN_NAME = ?`,
      [col]
    );
    if (!Number(has?.n)) await execute(`ALTER TABLE \`esim_orders\` ADD COLUMN \`${col}\` ${ddl}`);
  }
  ensured = true;
}

/* ------------------------------ plans ------------------------------ */

type RawDuration = { id: string; label: string; days: number; usd: number };
type RawPlan = {
  id: string;
  name: string;
  country: string;
  allowance: string | null;
  oneTime: boolean;
  renewable: boolean;
  needsScreenshot: boolean;
  durations: RawDuration[];
};

let planCache: { at: number; plans: RawPlan[] } | null = null;
const PLAN_TTL = 5 * 60 * 1000;
export const clearEsimPlanCache = () => {
  planCache = null;
};

async function rawPlans(c: GgConfig): Promise<RawPlan[]> {
  if (planCache && Date.now() - planCache.at < PLAN_TTL) return planCache.plans;
  const j: any = await gg(c, 'GET', '/esim/plans', undefined, 'Could not load eSIM plans.');
  const plans: RawPlan[] = (Array.isArray(j?.plans) ? j.plans : [])
    .map((p: any) => ({
      id: str(p.id),
      name: str(p.name),
      country: str(p.country),
      allowance: str(p.allowance) || null,
      oneTime: p.one_time === true,
      renewable: p.renewable === true,
      needsScreenshot: p.requires_imei_screenshot === true,
      durations: (Array.isArray(p.durations) ? p.durations : [])
        .map((d: any) => ({
          id: str(d.id),
          label: str(d.label) || str(d.id),
          days: Number(d.days) || 0,
          // price_usd_net = what our plan actually pays (after the plan discount)
          usd: num(d.price_usd_net ?? d.price_usd),
        }))
        .filter((d: RawDuration) => d.id && d.usd > 0),
    }))
    .filter((p: RawPlan) => p.id && p.durations.length);
  planCache = { at: Date.now(), plans };
  return plans;
}

async function requireOn(service: GgService = 'esim') {
  const c = await getGgConfig();
  if (!c.enabled[service] || !c.apiKey || !(c.usdRate > 0)) throw new EsimError('eSIM is not available right now.', 503, 'DISABLED');
  return c;
}

/** What the eSIM page shows: plans the user can buy, in naira */
export async function listEsimPlans() {
  const c = await getGgConfig();
  const travel = !!(c.enabled.travel && c.apiKey && c.usdRate > 0);
  if (!c.enabled.esim || !c.apiKey || !(c.usdRate > 0)) return { enabled: false, travel, reissuePrice: 0, plans: [] as any[] };
  const plans = await rawPlans(c);
  return {
    enabled: true,
    travel,
    reissuePrice: c.reissueUsd > 0 ? ggSellNaira(c.reissueUsd, c, 'esim') : 0,
    plans: plans
      .filter((p) => !p.needsScreenshot) // the screenshot upload is not integrated yet
      .map((p) => ({
        id: p.id,
        name: p.name,
        country: p.country,
        allowance: p.allowance,
        oneTime: p.oneTime,
        renewable: p.renewable,
        durations: p.durations.map((d) => ({ id: d.id, label: d.label, days: d.days, price: ggSellNaira(d.usd, c, 'esim') })),
      })),
  };
}

/** Admin view: every plan with cost and sell price, including the hidden screenshot plans */
export async function adminEsimPlans() {
  const c = await getGgConfig();
  if (!c.apiKey) return [];
  clearEsimPlanCache();
  const plans = await rawPlans(c);
  return plans.map((p) => ({
    ...p,
    hidden: p.needsScreenshot,
    durations: p.durations.map((d) => ({ ...d, cost: ggCostNaira(d.usd, c), price: c.usdRate > 0 ? ggSellNaira(d.usd, c, 'esim') : null })),
  }));
}

/* ------------------------------ IMEI checks ------------------------------ */

const luhnOk = (s: string) => {
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    let d = Number(s[s.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

const publicCheck = (r: any) => ({
  id: Number(r.id),
  imei: r.imei,
  planId: r.carrier_id,
  status: r.status as string,
  supported: r.supported === null || r.supported === undefined ? null : !!Number(r.supported),
  deviceName: r.device_name || null,
  message: r.message || null,
});

async function userId(username: string) {
  const u = await queryRow<any>('SELECT id, status FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new EsimError('Account not found.', 404);
  return u;
}

/** Step 1: check that the user's phone can take this eSIM */
export async function startImeiCheck(username: string, input: any) {
  const c = await requireOn();
  await ensureEsimTables();
  const u = await userId(username);
  const imei = str(input.imei).replace(/\D/g, '');
  if (!/^\d{15}$/.test(imei) || !luhnOk(imei)) throw new EsimError('Enter your phone’s 15-digit IMEI. Dial *#06# to see it.');
  const plan = (await rawPlans(c)).find((p) => p.id === str(input.planId));
  if (!plan || plan.needsScreenshot) throw new EsimError('Choose an eSIM plan first.', 404);
  const recent = await queryRow<any>(`SELECT COUNT(*) AS n FROM esim_imei_checks WHERE user_id = ? AND created_at > (NOW() - INTERVAL 1 HOUR)`, [u.id]);
  if (Number(recent?.n || 0) >= 15) throw new EsimError('Too many phone checks. Please try again in an hour.', 429);

  const j: any = await gg(c, 'POST', '/esim/imei-checks', { imei, carrier_id: Number(plan.id) || plan.id }, 'We could not check this phone.');
  const ck = j?.imei_check || {};
  if (!str(ck.id)) throw new EsimError('We could not check this phone. Please try again.', 502);
  const ins = await execute(
    `INSERT INTO esim_imei_checks (user_id, provider_check_id, imei, carrier_id, status, supported, device_name, message, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [u.id, str(ck.id), imei, plan.id, str(ck.status) || 'pending', ck.supported === true ? 1 : ck.supported === false ? 0 : null, str(ck.device_name) || null, str(ck.message).slice(0, 255) || null]
  );
  return publicCheck(await queryRow<any>('SELECT * FROM esim_imei_checks WHERE id = ?', [ins.insertId]));
}

/** Step 1b: poll the check until it passes or fails */
export async function getImeiCheck(username: string, id: number) {
  const c = await requireOn();
  await ensureEsimTables();
  const u = await userId(username);
  const row = await queryRow<any>('SELECT *, TIMESTAMPDIFF(SECOND, checked_at, NOW()) AS since FROM esim_imei_checks WHERE id = ? AND user_id = ?', [id, u.id]);
  if (!row) throw new EsimError('Phone check not found.', 404);
  if (row.status === 'pending' && (row.since === null || Number(row.since) >= 2)) {
    const j: any = await gg(c, 'GET', `/esim/imei-checks/${encodeURIComponent(row.provider_check_id)}`, undefined, 'We could not read the phone check.');
    const ck = j?.imei_check || {};
    await execute(
      `UPDATE esim_imei_checks SET status = ?, supported = ?, device_name = COALESCE(?, device_name), message = COALESCE(?, message), checked_at = NOW() WHERE id = ?`,
      [str(ck.status) || row.status, ck.supported === true ? 1 : ck.supported === false ? 0 : null, str(ck.device_name) || null, str(ck.message).slice(0, 255) || null, row.id]
    );
    return publicCheck(await queryRow<any>('SELECT * FROM esim_imei_checks WHERE id = ?', [row.id]));
  }
  return publicCheck(row);
}

/* ------------------------------ wallet ------------------------------ */

async function addEarning(conn: PoolConnection, username: string, type: string, amount: number, description: string, reference: string) {
  await conn.execute('INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)', [
    username,
    type,
    amount.toFixed(2),
    description.slice(0, 255),
    reference,
    timeStr(),
    nowSql(),
  ]);
}

/** Money back to the wallet, once (guarded by refunded = 0) */
async function refundEsim(orderId: number, status: string, reason: string): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM esim_orders WHERE id = ? FOR UPDATE', [orderId]);
    const o = (rows as any[])[0];
    if (!o || Number(o.refunded)) return false;
    const amt = round2(Number(o.charge));
    await conn.execute('UPDATE esim_orders SET refunded = 1, refund_amount = ?, status = ?, error = COALESCE(error, ?) WHERE id = ?', [amt, status, reason.slice(0, 255), orderId]);
    if (amt > 0) {
      await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amt, o.username]);
      await addEarning(conn, o.username, 'Refund', amt, `Refund · eSIM ${o.plan_name}`, esimRef(o.id));
    }
    return true;
  });
}

/* ------------------------------ orders ------------------------------ */

const STATUS_MAP: Record<string, string> = {
  pending: 'processing',
  processing: 'processing',
  created: 'processing',
  delivered: 'delivered',
  active: 'delivered',
  ready: 'delivered',
  completed: 'delivered',
  expired: 'expired',
  rejected: 'rejected',
  failed: 'rejected',
  cancelled: 'rejected',
};

/** Store what Globalgle says about an order; refunds when it was rejected */
async function applyProviderOrder(orderId: number, p: any, raw?: string) {
  if (!p || typeof p !== 'object') return;
  const st = STATUS_MAP[str(p.status).toLowerCase()] || null;
  const expires = p.expires_at ? new Date(p.expires_at) : null;
  const qr = str(p.qr_url || p.qr_code_url);
  await execute(
    `UPDATE esim_orders SET
        qr_url = COALESCE(?, qr_url), activation_code = COALESCE(?, activation_code), phone_number = COALESCE(?, phone_number),
        location = COALESCE(?, location), expires_at = COALESCE(?, expires_at), iccid = COALESCE(?, iccid), apn = COALESCE(?, apn),
        raw = COALESCE(?, raw), checked_at = NOW()
      WHERE id = ?`,
    [
      /^https:\/\//i.test(qr) ? qr.slice(0, 500) : null,
      str(p.activation_code).slice(0, 500) || null,
      str(p.phone_number).slice(0, 40) || null,
      (typeof p.location === 'object' && p.location ? str(p.location.label || p.location.city) : str(p.location)).slice(0, 120) || null,
      expires && !isNaN(expires.getTime()) ? expires.toISOString().slice(0, 19).replace('T', ' ') : null,
      str(p.iccid).slice(0, 40) || null,
      str(p.apn).slice(0, 60) || null,
      raw ? raw.slice(0, 4000) : null,
      orderId,
    ]
  );
  if (st === 'rejected') {
    // Globalgle refunds us on a rejection, so the customer gets theirs back
    await refundEsim(orderId, 'rejected', str(p.rejection_reason) || 'Rejected by the provider');
  } else if (st === 'delivered' || st === 'expired') {
    await execute(`UPDATE esim_orders SET status = ?, error = NULL WHERE id = ? AND refunded = 0`, [st, orderId]);
  } else if (st === 'processing') {
    await execute(`UPDATE esim_orders SET status = 'processing' WHERE id = ? AND status = 'review' AND refunded = 0`, [orderId]);
  }
}

export function publicEsimOrder(o: any) {
  let usage: any = null;
  try {
    usage = o.usage_json ? JSON.parse(o.usage_json) : null;
  } catch {}
  return {
    id: Number(o.id),
    ref: esimRef(Number(o.id)),
    kind: (o.kind || 'new') as string,
    parentId: o.parent_id ? Number(o.parent_id) : null,
    parentRef: o.parent_id ? esimRef(Number(o.parent_id)) : null,
    planId: o.carrier_id,
    note: o.note || null,
    iccid: o.status === 'delivered' ? o.iccid || null : null,
    apn: o.apn || null,
    usage,
    planName: o.plan_name,
    country: o.country || null,
    allowance: o.allowance || null,
    duration: o.duration_label || null,
    deviceName: o.device_name || null,
    amount: Number(o.charge) || 0,
    status: o.status as string,
    refunded: !!Number(o.refunded),
    refundAmount: Number(o.refund_amount) || 0,
    qrUrl: o.status === 'delivered' ? o.qr_url || null : null,
    activationCode: o.status === 'delivered' ? o.activation_code || null : null,
    phoneNumber: o.phone_number || null,
    location: o.location || null,
    expiresAt: o.expires_at ? new Date(o.expires_at).toISOString() : null,
    error: o.refunded ? o.error || null : null,
    createdAt: new Date(o.created_at).toISOString(),
  };
}

/* ------------------------- paid call (shared) ------------------------- */

type Paid = {
  c: GgConfig;
  uid: number;
  username: string;
  charge: number;
  /** what we expect Globalgle to charge (USD); the real charge is stored on success */
  usd: number;
  /** extra esim_orders columns (names come from code, never from input) */
  row: Record<string, any>;
  title: string;
  call: (requestId: string) => Promise<GgReply>;
  onOk: (orderId: number, r: GgReply) => Promise<void>;
  fail: string;
  before?: (conn: PoolConnection) => Promise<void>;
};

const REVIEW_MSG = 'We could not confirm this order with the provider. It is under review: if it did not go through, you will be refunded.';

/**
 * 1. charge the wallet + save the order in one transaction
 * 2. call Globalgle with our reference as Idempotency-Key
 *    - 2xx → onOk
 *    - clear refusal (4xx, 502, 503) → refund now
 *    - unclear (timeout, other 5xx) → "review" for an admin
 */
async function placePaid(p: Paid): Promise<number> {
  const requestId = `ESM${Date.now()}${crypto.randomBytes(5).toString('hex')}`.toUpperCase();
  const cols = Object.keys(p.row);
  const orderId = await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT id, funds, status FROM users WHERE id = ? FOR UPDATE', [p.uid]);
    const me = (rows as any[])[0];
    const st = str(me?.status).toLowerCase();
    if (st === 'suspended' || st === 'banned') throw new EsimError('Your account cannot make purchases right now. Contact support.', 403);
    if (p.charge > 0) {
      if ((parseFloat(me.funds || '0') || 0) + 1e-9 < p.charge) throw new EsimError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
      await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [p.charge, p.uid]);
    }
    if (p.before) await p.before(conn);
    const [ins] = await conn.execute<any>(
      `INSERT INTO esim_orders (user_id, username, charge, cost, usd_rate, request_id, status${cols.map((k) => `, \`${k}\``).join('')})
       VALUES (?, ?, ?, ?, ?, ?, 'processing'${cols.map(() => ', ?').join('')})`,
      [p.uid, p.username, p.charge, ggCostNaira(p.usd, p.c), p.c.usdRate, requestId, ...cols.map((k) => p.row[k] ?? null)]
    );
    const id = Number(ins.insertId);
    if (p.charge > 0) await addEarning(conn, p.username, 'eSIM Purchase', p.charge, p.title, esimRef(id));
    return id;
  });

  let r: GgReply;
  try {
    r = await p.call(requestId);
  } catch (e: any) {
    await execute(`UPDATE esim_orders SET status = 'review', error = ? WHERE id = ?`, [`${e?.code || 'NETWORK'}: ${e?.message || ''}`.slice(0, 255), orderId]);
    console.error('[eSIM order needs review]', orderId, e?.code);
    throw new EsimError(REVIEW_MSG, 502, 'REVIEW');
  }

  if (r.http >= 200 && r.http < 300) {
    await p.onOk(orderId, r);
    return orderId;
  }

  const err = ggErrorFrom(r, p.fail);
  const definite = (r.http >= 400 && r.http < 500) || r.http === 502 || r.http === 503;
  if (definite) {
    await execute(`UPDATE esim_orders SET error = ?, raw = ? WHERE id = ?`, [`${err.code}: ${str(r.json?.message) || ''}`.slice(0, 255), r.text.slice(0, 4000), orderId]);
    await refundEsim(orderId, 'refunded', err.code);
    if (err.code === 'price_changed') {
      clearEsimPlanCache();
      throw new EsimError('The price just changed. You have not been charged; please check the new price.', 409, 'PRICE_CHANGED');
    }
    throw new EsimError(`${err.message.replace(/[.\s]+$/, '')}. You have not been charged.`, err.status >= 500 ? 503 : err.status, 'FAILED');
  }
  await execute(`UPDATE esim_orders SET status = 'review', error = ?, raw = ? WHERE id = ?`, [`HTTP ${r.http}: ${err.code}`.slice(0, 255), r.text.slice(0, 4000), orderId]);
  throw new EsimError(REVIEW_MSG, 502, 'REVIEW');
}

const orderRow = async (id: number) => publicEsimOrder(await queryRow<any>('SELECT * FROM esim_orders WHERE id = ?', [id]));
const enc = encodeURIComponent;

async function noRecentDup(sql: string, args: any[]) {
  const dup = await queryRow<any>(`${sql} AND status IN ('processing','review') AND created_at > (NOW() - INTERVAL 90 SECOND) LIMIT 1`, args);
  if (dup) throw new EsimError('You just placed this order. Check My eSIMs before trying again.', 409, 'DUPLICATE');
}

/* ------------------------------ buy ------------------------------ */

/** Step 2: buy */
export async function buyEsim(username: string, input: any) {
  const c = await requireOn();
  await ensureEsimTables();
  const u = await userId(username);
  const plan = (await rawPlans(c)).find((p) => p.id === str(input.planId));
  if (!plan || plan.needsScreenshot) throw new EsimError('That eSIM plan is not available. Pick another.', 404);
  const dur = plan.durations.find((d) => d.id === str(input.durationId)) || (plan.durations.length === 1 ? plan.durations[0] : null);
  if (!dur) throw new EsimError('Choose how long you want the eSIM for.');

  const check = await queryRow<any>('SELECT * FROM esim_imei_checks WHERE id = ? AND user_id = ?', [Number(input.imeiCheckId) || 0, u.id]);
  if (!check || check.carrier_id !== plan.id) throw new EsimError('Check your phone for this plan first.');
  if (check.status !== 'passed' || !Number(check.supported)) throw new EsimError('Your phone has not passed the eSIM check for this plan.');

  const charge = ggSellNaira(dur.usd, c, 'esim');
  if (!(charge > 0)) throw new EsimError('eSIM is being repriced. Please try again shortly.', 409);
  await noRecentDup(`SELECT id FROM esim_orders WHERE user_id = ? AND kind = 'new' AND carrier_id = ? AND imei = ?`, [u.id, plan.id, check.imei]);

  const body: Record<string, any> = { carrier_id: Number(plan.id) || plan.id, imei_check_id: Number(check.provider_check_id) || check.provider_check_id };
  if (!plan.oneTime) body.duration_id = dur.id; // one-time plans take no duration_id

  const id = await placePaid({
    c,
    uid: u.id,
    username,
    charge,
    usd: dur.usd,
    title: `eSIM ${plan.name}${plan.allowance ? ` ${plan.allowance}` : ''} · ${dur.label}`,
    row: {
      kind: 'new',
      carrier_id: plan.id,
      plan_name: plan.name.slice(0, 160),
      country: plan.country.slice(0, 80) || null,
      allowance: plan.allowance,
      duration_id: dur.id,
      duration_label: dur.label.slice(0, 60),
      imei: check.imei,
      device_name: check.device_name,
    },
    before: async (conn) => {
      await conn.execute('UPDATE esim_imei_checks SET used = 1 WHERE id = ?', [check.id]);
    },
    call: (rid) => ggRaw(c, 'POST', '/esim/orders', body, { idempotencyKey: rid, timeoutMs: 90000 }),
    onOk: async (oid, r) => {
      const p = r.json?.order || {};
      const usd = num(r.json?.charged_usd) || dur.usd;
      await execute(`UPDATE esim_orders SET provider_order_id = ?, cost_usd = ?, cost = ? WHERE id = ?`, [str(p.id) || null, usd, ggCostNaira(usd, c), oid]);
      await applyProviderOrder(oid, p, r.text);
    },
    fail: 'The eSIM could not be ordered.',
  });
  return orderRow(id);
}

/* --------------------- renew / reissue / plan change --------------------- */

/** An eSIM line the user owns that reached Globalgle */
async function lineFor(username: string, id: number) {
  const o = await queryRow<any>('SELECT * FROM esim_orders WHERE id = ? AND username = ?', [id, username]);
  if (!o || (o.kind && o.kind !== 'new')) throw new EsimError('eSIM not found.', 404);
  if (Number(o.refunded) || !o.provider_order_id) throw new EsimError('This eSIM is not active.');
  return o;
}

/** POST /esim/orders/:id/renew { duration_id } — more time on the same eSIM */
export async function renewEsim(username: string, id: number, input: any) {
  const c = await requireOn();
  await ensureEsimTables();
  const u = await userId(username);
  const line = await lineFor(username, id);
  if (!['delivered', 'expired'].includes(line.status)) throw new EsimError('Only an active or expired eSIM can be renewed.');
  const plan = (await rawPlans(c)).find((p) => p.id === line.carrier_id);
  if (!plan || plan.oneTime || !plan.renewable) throw new EsimError('This eSIM plan cannot be renewed.');
  const dur = plan.durations.find((d) => d.id === str(input.durationId)) || (plan.durations.length === 1 ? plan.durations[0] : null);
  if (!dur) throw new EsimError('Choose how long to renew for.');
  const charge = ggSellNaira(dur.usd, c, 'esim');
  if (!(charge > 0)) throw new EsimError('eSIM is being repriced. Please try again shortly.', 409);
  await noRecentDup(`SELECT id FROM esim_orders WHERE kind = 'renew' AND parent_id = ?`, [line.id]);

  const oid = await placePaid({
    c,
    uid: u.id,
    username,
    charge,
    usd: dur.usd,
    title: `eSIM renewal ${plan.name} · ${dur.label} (${esimRef(line.id)})`,
    row: {
      kind: 'renew',
      parent_id: line.id,
      carrier_id: plan.id,
      plan_name: plan.name.slice(0, 160),
      country: plan.country.slice(0, 80) || null,
      allowance: plan.allowance,
      duration_id: dur.id,
      duration_label: dur.label.slice(0, 60),
      imei: line.imei,
      device_name: line.device_name,
    },
    call: (rid) => ggRaw(c, 'POST', `/esim/orders/${enc(line.provider_order_id)}/renew`, { duration_id: dur.id }, { idempotencyKey: rid, timeoutMs: 90000 }),
    onOk: async (oid, r) => {
      const usd = num(r.json?.charged_usd) || dur.usd;
      await execute(`UPDATE esim_orders SET provider_order_id = ?, cost_usd = ?, cost = ?, status = 'delivered', raw = ?, checked_at = NOW() WHERE id = ?`, [
        str(r.json?.id) || null,
        usd,
        ggCostNaira(usd, c),
        r.text.slice(0, 4000),
        oid,
      ]);
      await refreshEsimOrder(line.id, true).catch(() => {}); // new expiry date
    },
    fail: 'The eSIM could not be renewed.',
  });
  return orderRow(oid);
}

/** POST /esim/orders/:id/reissue { imei_check_id } — a new QR (new phone or lost QR); the new phone is checked first */
export async function reissueEsim(username: string, id: number, input: any) {
  const c = await requireOn();
  await ensureEsimTables();
  const u = await userId(username);
  const line = await lineFor(username, id);
  if (line.status !== 'delivered') throw new EsimError('Only an active eSIM can get a new QR code.');
  const check = await queryRow<any>('SELECT * FROM esim_imei_checks WHERE id = ? AND user_id = ?', [Number(input.imeiCheckId) || 0, u.id]);
  if (!check || check.carrier_id !== line.carrier_id) throw new EsimError('Check the phone first.');
  if (check.status !== 'passed' || !Number(check.supported)) throw new EsimError('This phone has not passed the eSIM check.');
  const charge = c.reissueUsd > 0 ? ggSellNaira(c.reissueUsd, c, 'esim') : 0;
  await noRecentDup(`SELECT id FROM esim_orders WHERE kind = 'reissue' AND parent_id = ?`, [line.id]);

  const oid = await placePaid({
    c,
    uid: u.id,
    username,
    charge,
    usd: c.reissueUsd,
    title: `eSIM new QR · ${line.plan_name} (${esimRef(line.id)})`,
    row: {
      kind: 'reissue',
      parent_id: line.id,
      carrier_id: line.carrier_id,
      plan_name: line.plan_name,
      country: line.country,
      allowance: line.allowance,
      duration_id: line.duration_id,
      duration_label: 'New QR code',
      imei: check.imei,
      device_name: check.device_name,
    },
    before: async (conn) => {
      await conn.execute('UPDATE esim_imei_checks SET used = 1 WHERE id = ?', [check.id]);
    },
    call: (rid) =>
      ggRaw(c, 'POST', `/esim/orders/${enc(line.provider_order_id)}/reissue`, { imei_check_id: Number(check.provider_check_id) || check.provider_check_id }, { idempotencyKey: rid, timeoutMs: 90000 }),
    onOk: async (oid, r) => {
      const usd = num(r.json?.charged_usd) || c.reissueUsd;
      if (usd > c.reissueUsd + 0.01) console.warn('[eSIM reissue] Globalgle charged more than the set reissue cost', usd, c.reissueUsd);
      await execute(`UPDATE esim_orders SET provider_order_id = ?, cost_usd = ?, cost = ? WHERE id = ?`, [str(r.json?.id) || null, usd, ggCostNaira(usd, c), oid]);
      await execute(`UPDATE esim_orders SET note = ? WHERE id = ?`, [`New QR issued: ${esimRef(oid)}`, line.id]);
      await refreshEsimOrder(oid, true).catch(() => {}); // the new QR may be ready already
    },
    fail: 'A new QR code could not be issued.',
  });
  return orderRow(oid);
}

/** Price a plan change: POST /esim/orders/:id/plan-change/quote { carrier_id, duration_id } */
async function quote(c: GgConfig, line: any, input: any) {
  const target = (await rawPlans(c)).find((p) => p.id === str(input.planId));
  if (!target || target.needsScreenshot) throw new EsimError('That plan is not available. Pick another.', 404);
  const dur = target.durations.find((d) => d.id === str(input.durationId)) || (target.durations.length === 1 ? target.durations[0] : null);
  if (!dur) throw new EsimError('Choose a duration for the new plan.');
  const body: Record<string, any> = { carrier_id: Number(target.id) || target.id };
  if (!target.oneTime) body.duration_id = dur.id;
  const j: any = await gg(c, 'POST', `/esim/orders/${enc(line.provider_order_id)}/plan-change/quote`, body, 'This plan change is not possible.');
  const usd = num(j?.charge_usd);
  return {
    target,
    dur,
    body,
    usd,
    quote: {
      planId: target.id,
      planName: target.name,
      durationId: dur.id,
      durationLabel: dur.label,
      mode: str(j?.mode) || 'now',
      price: usd > 0 ? ggSellNaira(usd, c, 'esim') : 0,
      keptDays: Number(j?.kept_days) || 0,
      addedDays: Number(j?.added_days) || 0,
      totalDays: Number(j?.total_days) || 0,
      expiresAt: j?.expires_at || null,
      chargedOn: j?.charged_on || null,
    },
  };
}

export async function quotePlanChange(username: string, id: number, input: any) {
  const c = await requireOn();
  await ensureEsimTables();
  const line = await lineFor(username, id);
  if (line.status !== 'delivered') throw new EsimError('Only an active eSIM can change plan.');
  return (await quote(c, line, input)).quote;
}

/** POST /esim/orders/:id/plan-change — re-priced on the server; the user must have seen the same price */
export async function changeEsimPlan(username: string, id: number, input: any) {
  const c = await requireOn();
  await ensureEsimTables();
  const u = await userId(username);
  const line = await lineFor(username, id);
  if (line.status !== 'delivered') throw new EsimError('Only an active eSIM can change plan.');
  const q = await quote(c, line, input);
  if (Math.abs(q.quote.price - num(input.price)) > 0.5) {
    throw new EsimError(`The price of this change is now ${q.quote.price ? `₦${q.quote.price.toLocaleString('en-NG')}` : 'free'}. Check and confirm again.`, 409, 'PRICE_CHANGED');
  }
  await noRecentDup(`SELECT id FROM esim_orders WHERE kind = 'plan_change' AND parent_id = ?`, [line.id]);
  const booked = await queryRow<any>(`SELECT id FROM esim_orders WHERE kind = 'plan_change' AND parent_id = ? AND status = 'booked' AND refunded = 0 LIMIT 1`, [line.id]);
  if (booked) throw new EsimError('A plan change is already booked for this eSIM. Cancel it first.', 409);

  const oid = await placePaid({
    c,
    uid: u.id,
    username,
    charge: q.quote.price,
    usd: q.usd,
    title: `eSIM plan change → ${q.target.name} · ${q.dur.label} (${esimRef(line.id)})`,
    row: {
      kind: 'plan_change',
      parent_id: line.id,
      carrier_id: q.target.id,
      plan_name: q.target.name.slice(0, 160),
      country: q.target.country.slice(0, 80) || null,
      allowance: q.target.allowance,
      duration_id: q.dur.id,
      duration_label: q.dur.label.slice(0, 60),
      imei: line.imei,
      device_name: line.device_name,
    },
    call: (rid) => ggRaw(c, 'POST', `/esim/orders/${enc(line.provider_order_id)}/plan-change`, q.body, { idempotencyKey: rid, timeoutMs: 90000 }),
    onOk: async (oid, r) => {
      const mode = str(r.json?.mode).toLowerCase();
      const usd = num(r.json?.charged_usd) || q.usd;
      if (mode === 'charged' || (!mode && r.json?.id)) {
        await execute(`UPDATE esim_orders SET provider_order_id = ?, cost_usd = ?, cost = ?, status = 'delivered', raw = ?, checked_at = NOW() WHERE id = ?`, [
          str(r.json?.id) || null,
          usd,
          ggCostNaira(usd, c),
          r.text.slice(0, 4000),
          oid,
        ]);
        // the line now runs on the new plan
        await execute(`UPDATE esim_orders SET carrier_id = ?, plan_name = ?, country = ?, allowance = ?, duration_id = ?, duration_label = ? WHERE id = ?`, [
          q.target.id,
          q.target.name.slice(0, 160),
          q.target.country.slice(0, 80) || null,
          q.target.allowance,
          q.dur.id,
          q.dur.label.slice(0, 60),
          line.id,
        ]);
        await refreshEsimOrder(line.id, true).catch(() => {});
      } else {
        // booked for later (Globalgle charges on charged_on); the customer has paid up front and can cancel for a refund
        const on = q.quote.chargedOn ? new Date(q.quote.chargedOn) : null;
        await execute(`UPDATE esim_orders SET provider_order_id = ?, cost_usd = ?, cost = ?, status = 'booked', note = ?, raw = ? WHERE id = ?`, [
          str(r.json?.id) || null,
          usd,
          ggCostNaira(usd, c),
          on && !isNaN(on.getTime()) ? `Starts ${on.toISOString().slice(0, 10)}` : 'Booked for the end of the current plan',
          r.text.slice(0, 4000),
          oid,
        ]);
      }
    },
    fail: 'The plan could not be changed.',
  });
  return orderRow(oid);
}

/** DELETE /esim/orders/:id/plan-change/booking — cancel a booked change; the customer is refunded */
export async function cancelPlanChange(username: string, changeId: number) {
  const c = await requireOn();
  await ensureEsimTables();
  const row = await queryRow<any>(`SELECT * FROM esim_orders WHERE id = ? AND username = ? AND kind = 'plan_change'`, [changeId, username]);
  if (!row) throw new EsimError('Plan change not found.', 404);
  if (row.status !== 'booked' || Number(row.refunded)) throw new EsimError('Only a booked plan change can be cancelled.');
  const line = await queryRow<any>('SELECT provider_order_id FROM esim_orders WHERE id = ?', [row.parent_id]);
  if (!line?.provider_order_id) throw new EsimError('eSIM not found.', 404);
  const r = await ggRaw(c, 'DELETE', `/esim/orders/${enc(line.provider_order_id)}/plan-change/booking`);
  if (r.http < 200 || r.http >= 300) throw ggErrorFrom(r, 'The booking could not be cancelled.');
  await refundEsim(row.id, 'cancelled', 'Plan change cancelled');
  return orderRow(row.id);
}

/* ------------------------------ travel eSIM ------------------------------ */

type TravelPlan = { code: string; name: string; data: string; days: number; countries: { code: string; name: string }[]; topup: boolean; usd: number };
const travelCache = new Map<string, { at: number; v: { plans: TravelPlan[]; page: number; totalPages: number; total: number } }>();

async function rawTravel(c: GgConfig, country: string, page: number) {
  const key = `${country}|${page}`;
  const hit = travelCache.get(key);
  if (hit && Date.now() - hit.at < PLAN_TTL) return hit.v;
  const qs = new URLSearchParams();
  if (country) qs.set('country', country);
  if (page > 1) qs.set('page', String(page));
  const j: any = await gg(c, 'GET', `/esim/travel/plans${qs.toString() ? `?${qs}` : ''}`, undefined, 'Could not load travel eSIM plans.');
  const v: { plans: TravelPlan[]; page: number; totalPages: number; total: number } = {
    plans: (Array.isArray(j?.plans) ? j.plans : [])
      .map((p: any) => ({
        code: str(p.code),
        name: str(p.name),
        data: str(p.data),
        days: Number(p.days) || 0,
        countries: (Array.isArray(p.countries) ? p.countries : []).map((x: any) => ({ code: str(x.code), name: str(x.name) })),
        topup: p.topup === true,
        usd: num(p.price_usd_net ?? p.price_usd),
      }))
      .filter((p: TravelPlan) => p.code && p.usd > 0),
    page: Number(j?.page) || page,
    totalPages: Number(j?.total_pages) || 1,
    total: Number(j?.total) || 0,
  };
  if (travelCache.size > 300) travelCache.clear();
  travelCache.set(key, { at: Date.now(), v });
  return v;
}

const cleanCountry = (v: any) => {
  const s = str(v).toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : '';
};

export async function listTravelPlans(country: any, page: any) {
  const c = await getGgConfig();
  if (!c.enabled.travel || !c.apiKey || !(c.usdRate > 0)) return { enabled: false, plans: [] as any[], page: 1, totalPages: 1 };
  const v = await rawTravel(c, cleanCountry(country), Math.min(Math.max(Math.floor(Number(page)) || 1, 1), 200));
  return {
    enabled: true,
    page: v.page,
    totalPages: v.totalPages,
    plans: v.plans
      .filter((p) => !p.topup) // top-ups need an endpoint we do not have yet
      .map((p) => ({ code: p.code, name: p.name, data: p.data, days: p.days, countries: p.countries, price: ggSellNaira(p.usd, c, 'travel') })),
  };
}

/** POST /esim/travel/orders { plan, max_price_usd } — delivered at once (QR, ICCID, APN) */
export async function buyTravelEsim(username: string, input: any) {
  const c = await requireOn('travel');
  await ensureEsimTables();
  const u = await userId(username);
  const v = await rawTravel(c, cleanCountry(input.country), Math.max(Math.floor(Number(input.page)) || 1, 1));
  const plan = v.plans.find((p) => p.code === str(input.code) && !p.topup);
  if (!plan) throw new EsimError('That travel plan is not available. Refresh and pick again.', 404);
  const charge = ggSellNaira(plan.usd, c, 'travel');
  if (!(charge > 0)) throw new EsimError('This plan is being repriced. Please try again shortly.', 409);
  await noRecentDup(`SELECT id FROM esim_orders WHERE user_id = ? AND kind = 'travel' AND carrier_id = ?`, [u.id, plan.code]);

  const oid = await placePaid({
    c,
    uid: u.id,
    username,
    charge,
    usd: plan.usd,
    title: `Travel eSIM ${plan.name}`,
    row: {
      kind: 'travel',
      carrier_id: plan.code.slice(0, 40),
      plan_name: plan.name.slice(0, 160),
      country: plan.countries.map((x) => x.name || x.code).join(', ').slice(0, 80) || null,
      allowance: plan.data.slice(0, 40) || null,
      duration_id: String(plan.days),
      duration_label: plan.days ? `${plan.days} days` : null,
    },
    call: (rid) => ggRaw(c, 'POST', '/esim/travel/orders', { plan: plan.code, max_price_usd: plan.usd }, { idempotencyKey: rid, timeoutMs: 90000 }),
    onOk: async (oid, r) => {
      const p = r.json?.order || {};
      const usd = num(p.charged_usd ?? r.json?.charged_usd) || plan.usd;
      await execute(`UPDATE esim_orders SET provider_order_id = ?, cost_usd = ?, cost = ? WHERE id = ?`, [str(p.id) || null, usd, ggCostNaira(usd, c), oid]);
      await applyProviderOrder(oid, p, r.text);
    },
    fail: 'The travel eSIM could not be bought.',
  });
  travelCache.clear();
  return orderRow(oid);
}

/** GET /esim/travel/orders/:id?usage=1 — data used / left (cached a minute) */
export async function travelUsage(username: string, id: number) {
  const c = await requireOn('travel');
  await ensureEsimTables();
  const o = await queryRow<any>(
    `SELECT *, TIMESTAMPDIFF(SECOND, usage_at, NOW()) AS usage_age FROM esim_orders WHERE id = ? AND username = ? AND kind = 'travel'`,
    [id, username]
  );
  if (!o) throw new EsimError('Travel eSIM not found.', 404);
  if (o.status !== 'delivered' || !o.provider_order_id) throw new EsimError('This eSIM is not active.');
  if (o.usage_json && o.usage_age !== null && Number(o.usage_age) < 60) return orderRow(o.id);
  const j: any = await gg(c, 'GET', `/esim/travel/orders/${enc(o.provider_order_id)}?usage=1`, undefined, 'Could not read data usage.');
  const us = j?.order?.usage || {};
  const usage = {
    usedBytes: Number(us.used_bytes) || 0,
    remainingBytes: Number(us.remaining_bytes) || 0,
    remaining: str(us.remaining) || null,
    at: new Date().toISOString(),
  };
  await execute('UPDATE esim_orders SET usage_json = ?, usage_at = NOW() WHERE id = ?', [JSON.stringify(usage), o.id]);
  if (j?.order?.status) await applyProviderOrder(o.id, j.order);
  return orderRow(o.id);
}

/* ------------------------------ refresh ------------------------------ */

/** Re-read an order from Globalgle (throttled) */
export async function refreshEsimOrder(orderId: number, force = false) {
  const o = await queryRow<any>('SELECT *, TIMESTAMPDIFF(SECOND, checked_at, NOW()) AS since FROM esim_orders WHERE id = ?', [orderId]);
  if (!o || !o.provider_order_id || Number(o.refunded)) return;
  if (!force && o.since !== null && Number(o.since) < 15) return;
  const c = await getGgConfig();
  if (!c.apiKey) return;
  const path = o.kind === 'travel' ? `/esim/travel/orders/${enc(o.provider_order_id)}` : `/esim/orders/${enc(o.provider_order_id)}`;
  const r = await ggRaw(c, 'GET', path);
  if (r.http >= 200 && r.http < 300) await applyProviderOrder(orderId, r.json?.order || r.json, r.text);
  else await execute('UPDATE esim_orders SET checked_at = NOW() WHERE id = ?', [orderId]);
}

export async function listEsimOrders(username: string, limit = 30) {
  await ensureEsimTables();
  const n = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
  const rows = await query<any>(`SELECT * FROM esim_orders WHERE username = ? ORDER BY id DESC LIMIT ${n}`, [username]);
  // waiting orders: ask Globalgle once (webhooks normally do this)
  const open = rows.filter((o: any) => o.status === 'processing' && o.provider_order_id).slice(0, 5);
  if (open.length) {
    await Promise.all(open.map((o: any) => refreshEsimOrder(Number(o.id)).catch(() => {})));
    const fresh = await query<any>(`SELECT * FROM esim_orders WHERE username = ? ORDER BY id DESC LIMIT ${n}`, [username]);
    return fresh.map(publicEsimOrder);
  }
  return rows.map(publicEsimOrder);
}

export async function getEsimOrder(username: string, id: number) {
  await ensureEsimTables();
  const o = await queryRow<any>('SELECT id, status FROM esim_orders WHERE id = ? AND username = ?', [id, username]);
  if (!o) throw new EsimError('eSIM order not found.', 404);
  if (o.status === 'processing') await refreshEsimOrder(Number(o.id)).catch(() => {});
  return publicEsimOrder(await queryRow<any>('SELECT * FROM esim_orders WHERE id = ?', [id]));
}

/* ------------------------------ webhook ------------------------------ */

/** esim.order.* events carry the order flat, as GET /v1/esim/orders/:id returns it */
export async function handleEsimEvent(event: string, data: any, raw: string) {
  await ensureEsimTables();
  const pid = str(data?.id ?? data?.order?.id);
  if (!pid) return 'no_id';
  // travel orders have their own id series at Globalgle: never match them from esim.order.* events
  const o = await queryRow<any>(`SELECT id FROM esim_orders WHERE provider_order_id = ? AND kind <> 'travel' ORDER BY id DESC LIMIT 1`, [pid]);
  if (!o) return 'unknown_order';
  await applyProviderOrder(Number(o.id), data?.order && !data.id ? data.order : data, raw);
  return event;
}

/* ------------------------------ admin ------------------------------ */

export async function adminListEsimOrders(opts: { status?: string; search?: string; page?: number }) {
  await ensureEsimTables();
  const where: string[] = [];
  const args: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.search) {
    where.push('(username LIKE ? OR plan_name LIKE ? OR imei LIKE ? OR provider_order_id LIKE ? OR request_id LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM esim_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM esim_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders,
            COALESCE(SUM(CASE WHEN status = 'delivered' THEN charge END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN status = 'delivered' THEN charge - cost END), 0) AS profit,
            COALESCE(SUM(status IN ('review','processing')), 0) AS open
       FROM esim_orders WHERE created_at > (NOW() - INTERVAL 30 DAY)`
  );
  return {
    total,
    page,
    limit,
    orders: rows.map((o: any) => ({
      ...publicEsimOrder(o),
      qrUrl: o.qr_url || null,
      activationCode: o.activation_code || null,
      username: o.username,
      imei: o.imei,
      costUsd: Number(o.cost_usd) || 0,
      cost: Number(o.cost) || 0,
      providerOrderId: o.provider_order_id || null,
      requestId: o.request_id,
      error: o.error || null,
    })),
    stats: {
      orders: Number(stats?.orders || 0),
      revenue: Number(stats?.revenue || 0),
      profit: Number(stats?.profit || 0),
      open: Number(stats?.open || 0),
    },
  };
}

export async function adminResolveEsim(id: number, action: 'refund' | 'recheck') {
  const o = await queryRow<any>('SELECT * FROM esim_orders WHERE id = ?', [id]);
  if (!o) throw new EsimError('Order not found.', 404);
  if (action === 'refund') {
    if (Number(o.refunded)) throw new EsimError('This order was already refunded.');
    await refundEsim(id, 'refunded', 'Refunded by admin');
    return 'Refunded to the user’s wallet.';
  }
  if (!o.provider_order_id) throw new EsimError('This order never reached the provider. Check the Globalgle dashboard, then refund it if nothing was charged there.');
  await refreshEsimOrder(id, true);
  const now = await queryRow<any>('SELECT status FROM esim_orders WHERE id = ?', [id]);
  return `Status: ${now?.status || 'unknown'}.`;
}

export { GgError };

/** Admin: travel plans for a country with cost and sell price (top-ups included, marked) */
export async function adminTravelPlans(country: any, page: any) {
  const c = await getGgConfig();
  if (!c.apiKey) return { plans: [] as any[], page: 1, totalPages: 1 };
  travelCache.clear();
  const v = await rawTravel(c, cleanCountry(country), Math.max(Math.floor(Number(page)) || 1, 1));
  return {
    page: v.page,
    totalPages: v.totalPages,
    plans: v.plans.map((p) => ({ ...p, hidden: p.topup, cost: ggCostNaira(p.usd, c), price: c.usdRate > 0 ? ggSellNaira(p.usd, c, 'travel') : null })),
  };
}
