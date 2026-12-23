import crypto from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { detectPlatform } from '@/lib/codedfone/catalog';

/* ------------------------------------------------------------------ */
/* Buy Number through 5sim.net (activation numbers), paid from the      */
/* user's wallet.                                                       */
/*                                                                      */
/*  - Prices: GET /v1/guest/prices (USD), cheapest operator with stock  */
/*    per country + product, × admin ₦ rate + markup. Cached 10 min.    */
/*  - Buy: wallet charged + order saved in one DB transaction, then     */
/*    GET /v1/user/buy/activation/{country}/{operator}/{product}.       */
/*      clear refusal (4xx / text reply) → refund now                   */
/*      unclear (timeout, 5xx)           → "review" for an admin        */
/*  - Code: GET /v1/user/check/{id} while the user's page polls.        */
/*    SMS received → completed (then /finish). Timeout / cancel with no */
/*    SMS → refunded (once).                                            */
/* ------------------------------------------------------------------ */

export const FS_BASE = (process.env.FIVESIM_API_BASE || 'https://5sim.net/v1').replace(/\/+$/, '');

export class FsError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const str = (v: any) => String(v ?? '').trim();
const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);
const toSql = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
export const numRef = (id: number) => `NUM-${String(id).padStart(6, '0')}`;

/* ------------------------------ settings ------------------------------ */
// app_settings keys: fs_api_key (sealed), fs_usd_rate (₦ per $1), fs_markup (%), fs_enabled ('1' | '0')

let settingsReady = false;
async function ensureSettingsTable() {
  if (settingsReady) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` TEXT NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  settingsReady = true;
}

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new Error('JWT_SECRET must be set on the server to store the 5sim key securely.');
  return crypto.createHash('sha256').update(`fivesim-settings:${secret}`).digest();
};
function seal(plain: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}
function unseal(stored: string) {
  if (!stored) return '';
  const [v, iv, tag, body] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !body) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    console.error('[5sim] Could not decrypt the stored key (was JWT_SECRET changed?). Re-enter it in the admin.');
    return '';
  }
}

export type FsConfig = { apiKey: string; keySource: 'admin' | 'env' | null; usdRate: number; markup: number; enabled: boolean };

const setKey = (k: string, v: string) => execute('INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, v]);

export async function getFsConfig(): Promise<FsConfig> {
  await ensureSettingsTable();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'fs\\_%'`);
  const m = new Map(rows.map((r: any) => [String(r.k), String(r.v)]));
  const stored = unseal(m.get('fs_api_key') || '');
  const envKey = str(process.env.FIVESIM_API_KEY);
  return {
    apiKey: stored || envKey,
    keySource: stored ? 'admin' : envKey ? 'env' : null,
    usdRate: Number(m.get('fs_usd_rate')) || 0,
    markup: m.has('fs_markup') && Number.isFinite(Number(m.get('fs_markup'))) ? Number(m.get('fs_markup')) : 30,
    // on by default once a key and a ₦ rate are set
    enabled: m.get('fs_enabled') !== '0',
  };
}

/** Ready to sell: key + ₦ rate + switched on */
const isLive = (c: FsConfig) => !!c.apiKey && c.usdRate > 0 && c.enabled;

export async function getFsPublicSettings() {
  const c = await getFsConfig();
  return {
    hasApiKey: !!c.apiKey,
    apiKeyHint: c.apiKey ? `…${c.apiKey.slice(-4)}` : null,
    keySource: c.keySource,
    usdRate: c.usdRate,
    markup: c.markup,
    enabled: c.enabled,
    live: isLive(c),
  };
}

export async function saveFsSettings(input: any) {
  await ensureSettingsTable();
  if (input.clearApiKey === true) await execute(`DELETE FROM app_settings WHERE k = 'fs_api_key'`);
  else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const k = input.apiKey.trim();
    if (k.length < 20 || /\s/.test(k)) throw new FsError('That does not look like a 5sim API key.');
    await setKey('fs_api_key', seal(k));
  }
  if (input.usdRate !== undefined) {
    const r = Number(input.usdRate);
    if (!Number.isFinite(r) || r <= 0 || r > 100000) throw new FsError('Enter the naira rate for $1 (for example 1600).');
    await setKey('fs_usd_rate', String(round2(r)));
  }
  if (input.markup !== undefined) {
    const p = Number(input.markup);
    if (!Number.isFinite(p) || p < 0 || p > 1000) throw new FsError('Markup must be between 0% and 1000%.');
    await setKey('fs_markup', String(round2(p)));
  }
  if (typeof input.enabled === 'boolean') await setKey('fs_enabled', input.enabled ? '1' : '0');
  clearCatalogCache();
  return getFsPublicSettings();
}

export const sellNaira = (usd: number, c: FsConfig) => Math.ceil(usd * c.usdRate * (1 + c.markup / 100));
export const costNaira = (usd: number, c: FsConfig) => round2(usd * c.usdRate);

/* ------------------------------ HTTP ------------------------------ */

type Reply = { http: number; json: any; text: string };

async function fsRaw(c: FsConfig | null, path: string, timeoutMs = 30000): Promise<Reply> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (c) headers.Authorization = `Bearer ${c.apiKey}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${FS_BASE}${path}`, { headers, signal: ctl.signal, cache: 'no-store' });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { http: res.status, json, text };
  } finally {
    clearTimeout(t);
  }
}

/** 5sim answers errors as short plain text ("no free phones", "not enough user balance", …) */
function friendly(r: Reply): string {
  const t = str(r.json?.message || r.text).toLowerCase();
  if (r.http === 401) return 'The number provider rejected our API key. Please contact support.';
  if (t.includes('no free phones')) return 'No numbers are free for this service in this country right now. Try another country.';
  if (t.includes('not enough user balance')) return 'Numbers are temporarily unavailable. Please try again later.';
  if (t.includes('not enough rating')) return 'Numbers are temporarily unavailable. Please try again later.';
  if (t.includes('no product') || t.includes('bad country') || t.includes('bad operator') || t.includes('select')) return 'This service is not available in this country any more. Pick another.';
  if (t.includes('server offline')) return 'The number provider is offline. Please try again shortly.';
  return 'Could not get a number right now. Please try again.';
}

/* ------------------------------ catalogue ------------------------------ */

type Offer = { operator: string; usd: number; stock: number };
type Catalog = { at: number; countries: Map<string, string>; offers: Map<string, Map<string, Offer>> };
let cache: Catalog | null = null;
let loading: Promise<Catalog> | null = null;
const CACHE_MS = 10 * 60 * 1000;

export const clearCatalogCache = () => {
  cache = null;
};

async function loadCatalog(): Promise<Catalog> {
  const [cr, pr] = await Promise.all([fsRaw(null, '/guest/countries', 60000), fsRaw(null, '/guest/prices', 90000)]);
  if (cr.http !== 200 || !cr.json || pr.http !== 200 || !pr.json) throw new FsError('Could not load numbers from the provider. Please try again.', 503);
  const countries = new Map<string, string>();
  for (const [slug, v] of Object.entries<any>(cr.json)) countries.set(slug, str(v?.text_en) || slug);
  const offers = new Map<string, Map<string, Offer>>();
  for (const [country, products] of Object.entries<any>(pr.json)) {
    const per = new Map<string, Offer>();
    for (const [product, ops] of Object.entries<any>(products || {})) {
      let best: Offer | null = null;
      for (const [operator, o] of Object.entries<any>(ops || {})) {
        const usd = Number(o?.cost);
        const stock = Number(o?.count) || 0;
        if (!(usd > 0) || stock <= 0) continue;
        if (!best || usd < best.usd) best = { operator, usd, stock };
      }
      if (best) per.set(product, best);
    }
    if (per.size) offers.set(country, per);
  }
  return { at: Date.now(), countries, offers };
}

async function catalog(): Promise<Catalog> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  if (!loading) {
    loading = loadCatalog()
      .then((c) => (cache = c))
      .finally(() => {
        loading = null;
      });
  }
  try {
    return await loading;
  } catch (e) {
    if (cache) return cache; // keep selling on the last good list if a refresh fails
    throw e;
  }
}

/* 5sim names countries by slug; the site uses numeric ids, kept stable in fs_countries */
let tablesReady = false;
export async function ensureFsTables() {
  if (tablesReady) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`fs_countries\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`slug\` VARCHAR(60) NOT NULL,
    \`name\` VARCHAR(100) NOT NULL,
    UNIQUE KEY \`uq_fs_country\` (\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await execute(`CREATE TABLE IF NOT EXISTS \`fs_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`country\` VARCHAR(60) NOT NULL,
    \`country_name\` VARCHAR(100) NOT NULL DEFAULT '',
    \`operator\` VARCHAR(40) NOT NULL DEFAULT '',
    \`product\` VARCHAR(80) NOT NULL,
    \`product_name\` VARCHAR(120) NOT NULL DEFAULT '',
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'taken from the user wallet (NGN)',
    \`cost_usd\` DECIMAL(12,4) NOT NULL DEFAULT 0 COMMENT 'charged by 5sim',
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'cost in NGN at the rate used',
    \`usd_rate\` DECIMAL(12,4) NOT NULL DEFAULT 0,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'processing' COMMENT 'processing | waiting | completed | refunded | review',
    \`provider_id\` VARCHAR(40) NULL,
    \`phone\` VARCHAR(30) NULL,
    \`code\` VARCHAR(60) NULL,
    \`sms_text\` VARCHAR(1000) NULL,
    \`expires_at\` DATETIME NULL,
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`refund_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`error\` VARCHAR(255) NULL,
    \`checked_at\` DATETIME NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`idx_fs_user\` (\`user_id\`, \`created_at\`),
    INDEX \`idx_fs_status\` (\`status\`),
    INDEX \`idx_fs_provider\` (\`provider_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  tablesReady = true;
}

let idsAt = 0;
let idBySlug = new Map<string, number>();
let slugById = new Map<number, string>();
async function countryIds(cat: Catalog) {
  if (idsAt === cat.at && idBySlug.size) return;
  await ensureFsTables();
  const missing = [...cat.offers.keys()].filter((s) => !idBySlug.has(s));
  if (missing.length) {
    await execute(
      `INSERT IGNORE INTO fs_countries (slug, name) VALUES ${missing.map(() => '(?, ?)').join(', ')}`,
      missing.flatMap((s) => [s, (cat.countries.get(s) || s).slice(0, 100)])
    );
  }
  const rows = await query<any>('SELECT id, slug FROM fs_countries');
  idBySlug = new Map(rows.map((r: any) => [String(r.slug), Number(r.id)]));
  slugById = new Map(rows.map((r: any) => [Number(r.id), String(r.slug)]));
  idsAt = cat.at;
}

const NAMES: Record<string, string> = {
  whatsapp: 'WhatsApp', telegram: 'Telegram', facebook: 'Facebook', instagram: 'Instagram', google: 'Google / Gmail / YouTube',
  tiktok: 'TikTok', twitter: 'Twitter / X', snapchat: 'Snapchat', discord: 'Discord', amazon: 'Amazon', microsoft: 'Microsoft / Outlook',
  paypal: 'PayPal', openai: 'OpenAI / ChatGPT', linkedin: 'LinkedIn', netflix: 'Netflix', uber: 'Uber', yahoo: 'Yahoo', viber: 'Viber',
  wechat: 'WeChat', signal: 'Signal', apple: 'Apple', tinder: 'Tinder', bumble: 'Bumble', airbnb: 'Airbnb', binance: 'Binance',
  coinbase: 'Coinbase', bybit: 'Bybit', steam: 'Steam', spotify: 'Spotify', ebay: 'eBay', alibaba: 'Alibaba', aliexpress: 'AliExpress',
  line: 'LINE', kakaotalk: 'KakaoTalk', imo: 'imo', other: 'Any other app',
};
export const productName = (slug: string) => NAMES[slug] || slug.replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());

/** For /api/public/services?type=numbers — same shape the site already uses */
export async function publicNumbers(countryId: number) {
  const c = await getFsConfig();
  if (!isLive(c)) return { connected: false, countries: [], items: [] };
  const cat = await catalog();
  await countryIds(cat);

  const countries = [...cat.offers.entries()]
    .map(([slug, per]) => ({ id: idBySlug.get(slug) || 0, name: cat.countries.get(slug) || slug, services: per.size }))
    .filter((x) => x.id)
    .sort((a, b) => b.services - a.services || a.name.localeCompare(b.name));

  let items: any[];
  const slug = countryId ? slugById.get(countryId) : undefined;
  if (slug) {
    items = [...(cat.offers.get(slug) || new Map()).entries()]
      .map(([product, o]) => ({ id: product, name: productName(product), price: sellNaira(o.usd, c), stock: o.stock, countries: 1, platform: detectPlatform(product) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } else {
    // every country: lowest price per app
    const best = new Map<string, { usd: number; stock: number; n: number }>();
    for (const per of cat.offers.values()) {
      for (const [product, o] of per) {
        const b = best.get(product);
        if (!b) best.set(product, { usd: o.usd, stock: o.stock, n: 1 });
        else best.set(product, { usd: Math.min(b.usd, o.usd), stock: b.stock + o.stock, n: b.n + 1 });
      }
    }
    items = [...best.entries()]
      .map(([product, b]) => ({ id: product, name: productName(product), price: sellNaira(b.usd, c), stock: b.stock, countries: b.n, platform: detectPlatform(product) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  return { connected: true, countries, items };
}

/* ------------------------------ orders ------------------------------ */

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
async function refund(orderId: number, reason: string): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM fs_orders WHERE id = ? FOR UPDATE', [orderId]);
    const o = (rows as any[])[0];
    if (!o || Number(o.refunded) || o.code) return false;
    const amt = round2(Number(o.charge));
    await conn.execute(`UPDATE fs_orders SET refunded = 1, refund_amount = ?, status = 'refunded', error = COALESCE(error, ?) WHERE id = ?`, [amt, reason.slice(0, 255), orderId]);
    if (amt > 0) {
      await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amt, o.username]);
      await addEarning(conn, o.username, 'Refund', amt, `Refund · ${o.product_name} number (${o.country_name})`, numRef(o.id));
    }
    return true;
  });
}

/** Shape the Buy Number page reads */
export function publicOrder(o: any) {
  return {
    id: Number(o.id),
    ref: numRef(Number(o.id)),
    title: `${o.product_name} · ${o.country_name}`,
    phone: o.phone || null,
    code: o.code || null,
    sms: o.sms_text || null,
    amount: Number(o.charge) || 0,
    status: o.status,
    createdAt: o.created_at,
    expiresAt: o.expires_at ? new Date(o.expires_at).toISOString() : null,
    serverNow: new Date().toISOString(),
  };
}

/** Take the code out of the first SMS (5sim parses it into sms[].code) */
function readSms(p: any): { code: string; text: string } | null {
  const list = Array.isArray(p?.sms) ? p.sms : [];
  if (!list.length) return null;
  const s = list[list.length - 1];
  const text = str(s?.text).slice(0, 1000);
  const code = str(s?.code) || (text.match(/\b\d{4,8}\b/)?.[0] ?? '') || text.slice(0, 60);
  return code ? { code: code.slice(0, 60), text } : null;
}

/** Store what 5sim says about an order (SMS → completed, timed out / cancelled with no SMS → refund) */
async function apply(orderId: number, p: any) {
  if (!p || typeof p !== 'object') return;
  const sms = readSms(p);
  const st = str(p.status).toUpperCase();
  if (sms) {
    await execute(`UPDATE fs_orders SET status = 'completed', code = ?, sms_text = ?, checked_at = NOW() WHERE id = ? AND refunded = 0`, [sms.code, sms.text, orderId]);
    return;
  }
  if (st === 'TIMEOUT' || st === 'CANCELED' || st === 'BANNED') {
    await refund(orderId, `5sim: ${st}`);
    return;
  }
  await execute('UPDATE fs_orders SET checked_at = NOW() WHERE id = ?', [orderId]);
}

async function userRow(username: string) {
  const u = await queryRow<any>('SELECT id, status FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new FsError('Account not found.', 404);
  return u;
}

const REVIEW_MSG = 'We could not confirm the number with the provider. It is being checked; if no number was issued, your money comes back automatically.';

/** Buy one number (price set on the server from the live catalogue) */
export async function buyNumber(username: string, input: any) {
  const c = await getFsConfig();
  if (!isLive(c)) throw new FsError('Buying numbers is not available right now.', 503);
  await ensureFsTables();
  const u = await userRow(username);
  const cat = await catalog();
  await countryIds(cat);
  const country = slugById.get(Math.floor(Number(input?.country)) || 0) || '';
  const product = str(input?.service);
  const offer = cat.offers.get(country)?.get(product);
  if (!country || !offer) throw new FsError('This service is not available in this country right now. Pick another.', 404);

  const charge = sellNaira(offer.usd, c);
  if (!(charge > 0)) throw new FsError('Prices are being updated. Please try again shortly.', 409);
  const countryName = cat.countries.get(country) || country;
  const pName = productName(product);

  const orderId = await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT id, funds, status FROM users WHERE id = ? FOR UPDATE', [u.id]);
    const me = (rows as any[])[0];
    const st = str(me?.status).toLowerCase();
    if (st === 'suspended' || st === 'banned') throw new FsError('Your account cannot make purchases right now. Contact support.', 403);
    if ((parseFloat(me.funds || '0') || 0) + 1e-9 < charge) throw new FsError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [charge, u.id]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO fs_orders (user_id, username, country, country_name, operator, product, product_name, charge, cost_usd, cost, usd_rate, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing')`,
      [u.id, username, country, countryName.slice(0, 100), offer.operator, product, pName.slice(0, 120), charge, offer.usd, costNaira(offer.usd, c), c.usdRate]
    );
    const id = Number(ins.insertId);
    await addEarning(conn, username, 'Number Purchase', charge, `${pName} number (${countryName})`, numRef(id));
    return id;
  });

  // never pay 5sim more than the price we charged for
  const maxPrice = (offer.usd * 1.2).toFixed(4);
  let r: Reply;
  try {
    r = await fsRaw(c, `/user/buy/activation/${encodeURIComponent(country)}/${encodeURIComponent(offer.operator)}/${encodeURIComponent(product)}?maxPrice=${maxPrice}`, 45000);
  } catch (e: any) {
    await execute(`UPDATE fs_orders SET status = 'review', error = ? WHERE id = ?`, [`NETWORK: ${e?.message || ''}`.slice(0, 255), orderId]);
    throw new FsError(REVIEW_MSG, 502, 'REVIEW');
  }

  const p = r.json;
  if (r.http >= 200 && r.http < 300 && p && p.id && p.phone) {
    const expires = p.expires ? new Date(p.expires) : new Date(Date.now() + 15 * 60000);
    const usd = Number(p.price) || offer.usd;
    await execute(`UPDATE fs_orders SET status = 'waiting', provider_id = ?, phone = ?, expires_at = ?, cost_usd = ?, cost = ?, checked_at = NOW() WHERE id = ?`, [
      String(p.id),
      str(p.phone).slice(0, 30),
      toSql(Number.isNaN(expires.getTime()) ? new Date(Date.now() + 15 * 60000) : expires),
      usd,
      costNaira(usd, c),
      orderId,
    ]);
    await apply(orderId, p);
    return publicOrder(await queryRow<any>('SELECT * FROM fs_orders WHERE id = ?', [orderId]));
  }

  // a clear "no" (plain-text reply or 4xx): nothing was bought
  if (r.http < 500 || (r.http === 200 && !p)) {
    await execute(`UPDATE fs_orders SET error = ? WHERE id = ?`, [`HTTP ${r.http}: ${r.text}`.slice(0, 255), orderId]);
    await refund(orderId, 'not issued');
    if (str(r.text).toLowerCase().includes('not enough user balance')) console.error('[5sim] Provider balance is too low — top up the 5sim account.');
    clearCatalogCache();
    throw new FsError(`${friendly(r)} You have not been charged.`, r.http === 401 ? 503 : 409, 'FAILED');
  }
  await execute(`UPDATE fs_orders SET status = 'review', error = ? WHERE id = ?`, [`HTTP ${r.http}: ${r.text}`.slice(0, 255), orderId]);
  throw new FsError(REVIEW_MSG, 502, 'REVIEW');
}

/** Ask 5sim about an open order (at most every 4 seconds) */
async function refresh(o: any, force = false) {
  if (!o || !o.provider_id || o.status !== 'waiting') return;
  const since = o.checked_at ? Date.now() - new Date(o.checked_at).getTime() : Infinity;
  if (!force && since < 4000) return;
  const c = await getFsConfig();
  if (!c.apiKey) return;
  try {
    const r = await fsRaw(c, `/user/check/${encodeURIComponent(o.provider_id)}`, 20000);
    if (r.http === 200 && r.json) {
      await apply(Number(o.id), r.json);
      const now = await queryRow<any>('SELECT status FROM fs_orders WHERE id = ?', [o.id]);
      // got the code: close the order on 5sim (best effort)
      if (now?.status === 'completed') fsRaw(c, `/user/finish/${encodeURIComponent(o.provider_id)}`, 15000).catch(() => {});
    } else {
      await execute('UPDATE fs_orders SET checked_at = NOW() WHERE id = ?', [o.id]);
    }
  } catch {
    /* try again on the next poll */
  }
  // long past expiry with no answer from 5sim: refund
  const exp = o.expires_at ? new Date(o.expires_at).getTime() : 0;
  if (exp && Date.now() > exp + 10 * 60000) {
    const cur = await queryRow<any>('SELECT status FROM fs_orders WHERE id = ?', [o.id]);
    if (cur?.status === 'waiting') await refund(Number(o.id), 'expired');
  }
}

export async function getOrder(username: string, id: number) {
  await ensureFsTables();
  const o = await queryRow<any>('SELECT * FROM fs_orders WHERE id = ? AND username = ?', [id, username]);
  if (!o) throw new FsError('Order not found.', 404);
  await refresh(o);
  return publicOrder(await queryRow<any>('SELECT * FROM fs_orders WHERE id = ?', [id]));
}

export async function listOrders(username: string, limit = 30) {
  await ensureFsTables();
  const lim = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
  // bring open numbers up to date first (expired ones get refunded)
  const open = await query<any>(`SELECT * FROM fs_orders WHERE username = ? AND status = 'waiting' ORDER BY id DESC LIMIT 10`, [username]);
  for (const o of open) await refresh(o);
  const rows = await query<any>(`SELECT * FROM fs_orders WHERE username = ? ORDER BY id DESC LIMIT ${lim}`, [username]);
  return rows.map(publicOrder);
}

/** Cancel a number that has no code yet → refund */
export async function cancelOrder(username: string, id: number) {
  await ensureFsTables();
  const o = await queryRow<any>('SELECT * FROM fs_orders WHERE id = ? AND username = ?', [id, username]);
  if (!o) throw new FsError('Order not found.', 404);
  if (o.status !== 'waiting') throw new FsError('This number can no longer be cancelled.');
  const c = await getFsConfig();
  // a code may have arrived a moment ago
  await refresh(o, true);
  const cur = await queryRow<any>('SELECT * FROM fs_orders WHERE id = ?', [id]);
  if (cur.status !== 'waiting') return publicOrder(cur);

  const r = await fsRaw(c, `/user/cancel/${encodeURIComponent(o.provider_id)}`, 20000).catch(() => null);
  const st = str(r?.json?.status).toUpperCase();
  if (r && r.http === 200 && (st === 'CANCELED' || st === 'TIMEOUT' || st === 'BANNED')) {
    await refund(id, 'cancelled by user');
  } else if (r && r.json && readSms(r.json)) {
    await apply(id, r.json);
  } else {
    const t = str(r?.text).toLowerCase();
    if (t.includes('order not found') || t.includes('order expired') || t.includes('order has sms')) await refresh(cur, true);
    else throw new FsError('Could not cancel this number yet. Wait a minute and try again.', 409);
  }
  return publicOrder(await queryRow<any>('SELECT * FROM fs_orders WHERE id = ?', [id]));
}

/* ------------------------------ admin ------------------------------ */

export async function testConnection() {
  const c = await getFsConfig();
  if (!c.apiKey) throw new FsError('Add the 5sim API key first.');
  const r = await fsRaw(c, '/user/profile', 20000);
  if (r.http !== 200 || !r.json) throw new FsError(r.http === 401 ? '5sim rejected this API key.' : `5sim did not answer (HTTP ${r.http}).`, 400);
  return { balance: Number(r.json.balance) || 0, frozen: Number(r.json.frozen_balance) || 0, rating: Number(r.json.rating) || 0 };
}

export async function adminListOrders(opts: { status?: string; search?: string; page?: number }) {
  await ensureFsTables();
  const where: string[] = [];
  const args: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.search) {
    where.push('(username LIKE ? OR product_name LIKE ? OR phone LIKE ? OR provider_id LIKE ? OR country_name LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM fs_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM fs_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN charge END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN charge - cost END), 0) AS profit,
            COALESCE(SUM(status = 'review'), 0) AS review
       FROM fs_orders WHERE created_at > (NOW() - INTERVAL 30 DAY)`
  );
  return {
    total,
    page,
    limit,
    orders: rows.map((o: any) => ({
      ...publicOrder(o),
      username: o.username,
      product: o.product,
      country: o.country_name,
      operator: o.operator,
      providerId: o.provider_id || null,
      cost: Number(o.cost) || 0,
      costUsd: Number(o.cost_usd) || 0,
      refunded: !!Number(o.refunded),
      error: o.error || null,
    })),
    stats: {
      orders: Number(stats?.orders || 0),
      revenue: Number(stats?.revenue || 0),
      profit: Number(stats?.profit || 0),
      review: Number(stats?.review || 0),
    },
  };
}

export async function adminResolve(id: number, action: 'refund' | 'recheck') {
  await ensureFsTables();
  const o = await queryRow<any>('SELECT * FROM fs_orders WHERE id = ?', [id]);
  if (!o) throw new FsError('Order not found.', 404);
  if (action === 'refund') {
    if (Number(o.refunded)) throw new FsError('This order was already refunded.');
    if (o.code) throw new FsError('This number already received its code, so it cannot be refunded.');
    await refund(id, 'Refunded by admin');
    return 'Refunded to the user’s wallet.';
  }
  if (!o.provider_id) throw new FsError('This order never reached 5sim. Check your 5sim order history, then refund it if no number was issued.');
  await refresh({ ...o, status: 'waiting' }, true);
  const now = await queryRow<any>('SELECT status FROM fs_orders WHERE id = ?', [id]);
  return `Status: ${now?.status || 'unknown'}.`;
}
