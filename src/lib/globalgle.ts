import crypto from 'crypto';
import { query, execute } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Globalgle Developers API (https://tudowebs.com/api/v1)               */
/* Shared by every service bought through it (eSIM first).              */
/*  - Auth: Authorization: Bearer gg_live_…                             */
/*  - Errors: { error: "<code>", message }                              */
/*  - Paid POSTs carry an Idempotency-Key (our own order reference)     */
/*  - Webhooks: X-Webhook-Signature: sha256=HMAC(secret, ts + "." + raw) */
/* Prices are in USD: the admin sets how many naira $1 is worth.        */
/* ------------------------------------------------------------------ */

export const GG_BASE = (process.env.GLOBALGLE_API_BASE || 'https://tudowebs.com/api/v1').replace(/\/+$/, '');

export class GgError extends Error {
  status: number;
  code: string;
  body: any;
  constructor(message: string, status = 400, code = 'ERROR', body: any = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const str = (v: any) => String(v ?? '').trim();

/* ------------------------------ settings ------------------------------ */
// app_settings keys: gg_api_key (sealed), gg_webhook_secret (sealed), gg_usd_rate (₦ per $1),
// gg_markups (JSON % per service), gg_enabled (JSON on/off per service)

let tableReady = false;
async function ensureSettingsTable() {
  if (tableReady) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` TEXT NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  tableReady = true;
}

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new Error('JWT_SECRET must be set on the server to store the Globalgle key securely.');
  return crypto.createHash('sha256').update(`globalgle-settings:${secret}`).digest();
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
    console.error('[Globalgle] Could not decrypt a stored secret (was JWT_SECRET changed?). Re-enter it in the admin.');
    return '';
  }
}

export type GgService = 'esim' | 'travel' | 'verification' | 'voice';
export const GG_SERVICES: GgService[] = ['esim', 'travel', 'verification', 'voice'];

export type GgConfig = {
  apiKey: string;
  webhookSecret: string;
  usdRate: number;
  /** USD we expect a QR reissue to cost (charged up front; the real charge is recorded) */
  reissueUsd: number;
  /** smallest price for one voice note / transcription (₦): per-second costs are tiny */
  voiceMinNaira: number;
  markups: Record<GgService, number>;
  enabled: Record<GgService, boolean>;
};

const setKey = (k: string, v: string) => execute('INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, v]);
const json = (s: string | undefined, fallback: any) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

export async function getGgConfig(): Promise<GgConfig> {
  await ensureSettingsTable();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'gg\\_%'`);
  const m = new Map(rows.map((r: any) => [String(r.k), String(r.v)]));
  const markups = json(m.get('gg_markups'), {});
  const enabled = json(m.get('gg_enabled'), {});
  return {
    apiKey: unseal(m.get('gg_api_key') || ''),
    webhookSecret: unseal(m.get('gg_webhook_secret') || ''),
    usdRate: Number(m.get('gg_usd_rate')) || 0,
    reissueUsd: m.has('gg_reissue_usd') && Number.isFinite(Number(m.get('gg_reissue_usd'))) ? Number(m.get('gg_reissue_usd')) : 2.5,
    markups: {
      esim: Number.isFinite(Number(markups.esim)) ? Number(markups.esim) : 10,
      travel: Number.isFinite(Number(markups.travel)) ? Number(markups.travel) : 10,
      verification: Number.isFinite(Number(markups.verification)) ? Number(markups.verification) : 10,
      voice: Number.isFinite(Number(markups.voice)) ? Number(markups.voice) : 50,
    },
    enabled: { esim: enabled.esim === true, travel: enabled.travel === true, verification: enabled.verification === true, voice: enabled.voice === true },
    voiceMinNaira: m.has('gg_voice_min') && Number.isFinite(Number(m.get('gg_voice_min'))) ? Number(m.get('gg_voice_min')) : 20,
  };
}

const hint = (v: string) => (v ? `…${v.slice(-4)}` : null);

export async function getGgPublicSettings() {
  const c = await getGgConfig();
  return {
    hasApiKey: !!c.apiKey,
    apiKeyHint: hint(c.apiKey),
    hasWebhookSecret: !!c.webhookSecret,
    webhookSecretHint: hint(c.webhookSecret),
    usdRate: c.usdRate,
    reissueUsd: c.reissueUsd,
    voiceMinNaira: c.voiceMinNaira,
    markups: c.markups,
    enabled: c.enabled,
    webhookUrl: `${(process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '')}/api/webhooks/globalgle`,
  };
}

export async function saveGgSettings(input: any) {
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const k = input.apiKey.trim().replace(/^Bearer\s+/i, '');
    if (!/^gg_(live|test)_[A-Za-z0-9_-]{8,}$/.test(k)) throw new GgError('The Globalgle API key starts with “gg_live_”.');
    await setKey('gg_api_key', seal(k));
  }
  if (typeof input.webhookSecret === 'string' && input.webhookSecret.trim()) {
    const w = input.webhookSecret.trim();
    if (w.length < 8 || /\s/.test(w)) throw new GgError('That does not look like a webhook signing secret (whsec_…).');
    await setKey('gg_webhook_secret', seal(w));
  }
  if (input.clearApiKey) {
    await setKey('gg_api_key', '');
    await setKey('gg_enabled', JSON.stringify({}));
  }
  if (input.usdRate !== undefined && input.usdRate !== '') {
    const r = Number(input.usdRate);
    if (!Number.isFinite(r) || r < 0 || r > 100000) throw new GgError('Enter how many naira $1 is worth.');
    await setKey('gg_usd_rate', String(r));
  }
  if (input.reissueUsd !== undefined && input.reissueUsd !== '') {
    const r = Number(input.reissueUsd);
    if (!Number.isFinite(r) || r < 0 || r > 1000) throw new GgError('Enter the reissue cost in USD.');
    await setKey('gg_reissue_usd', String(r));
  }
  if (input.voiceMinNaira !== undefined && input.voiceMinNaira !== '') {
    const r = Number(input.voiceMinNaira);
    if (!Number.isFinite(r) || r < 0 || r > 100000) throw new GgError('Enter the minimum price per voice note in naira.');
    await setKey('gg_voice_min', String(r));
  }
  const cur = await getGgConfig();
  if (input.markups && typeof input.markups === 'object') {
    const next = { ...cur.markups };
    for (const s of GG_SERVICES) {
      if (input.markups[s] === undefined || input.markups[s] === '') continue;
      const n = Number(input.markups[s]);
      if (!Number.isFinite(n) || n < 0 || n > 500) throw new GgError('Markup must be between 0 and 500%.');
      next[s] = Math.round(n * 100) / 100;
    }
    await setKey('gg_markups', JSON.stringify(next));
  }
  if (input.enabled && typeof input.enabled === 'object') {
    const next = { ...cur.enabled };
    for (const s of GG_SERVICES) {
      if (typeof input.enabled[s] !== 'boolean') continue;
      if (input.enabled[s] && (!cur.apiKey || !(cur.usdRate > 0))) throw new GgError('Add the Globalgle API key and the naira rate for $1 first.');
      next[s] = input.enabled[s];
    }
    await setKey('gg_enabled', JSON.stringify(next));
  }
  return getGgPublicSettings();
}

/** USD cost → naira sell price (rounded up to whole naira) */
export const ggSellNaira = (usd: number, c: GgConfig, service: GgService) => Math.ceil(usd * c.usdRate * (1 + (c.markups[service] || 0) / 100));
export const ggCostNaira = (usd: number, c: GgConfig) => Math.round(usd * c.usdRate * 100) / 100;

/* ------------------------------ client ------------------------------ */

export type GgReply = { http: number; json: any; text: string };

/** Raw call; never throws on an HTTP error (the caller decides), only on network trouble */
export async function ggRaw(
  c: GgConfig,
  method: 'GET' | 'POST' | 'DELETE' | 'PATCH',
  path: string,
  body?: Record<string, any>,
  opts: { idempotencyKey?: string; timeoutMs?: number } = {}
): Promise<GgReply> {
  if (!c.apiKey) throw new GgError('The Globalgle API key is not set.', 503, 'NO_KEY');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 30000);
  let res: Response;
  try {
    res = await fetch(`${GG_BASE}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${c.apiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
    });
  } catch (e: any) {
    throw new GgError('Could not reach the provider.', 504, e?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text().catch(() => '');
  let j: any = null;
  try {
    j = text ? JSON.parse(text) : null;
  } catch {}
  return { http: res.status, json: j, text };
}

/** Turns an error reply into a GgError with a customer-safe message */
export function ggErrorFrom(r: GgReply, fallback = 'The request could not be completed.'): GgError {
  const code = str(r.json?.error) || `HTTP_${r.http}`;
  const msg = str(r.json?.message);
  console.error('[Globalgle]', r.http, code, msg.slice(0, 200));
  // problems with OUR account must not be shown to customers as-is
  if (r.http === 401 || code === 'invalid_key') return new GgError('This service is not available right now.', 503, code, r.json);
  if (r.http === 402 || code === 'insufficient_balance') return new GgError('This service is busy right now. Please try again shortly.', 503, code, r.json);
  if (r.http === 403) return new GgError('This service is not available right now.', 503, code, r.json);
  if (r.http === 429) return new GgError('Too many requests. Please wait a moment.', 429, code, r.json);
  if (r.http >= 500) return new GgError('The provider is not responding right now.', 502, code, r.json);
  return new GgError(msg || fallback, r.http === 404 ? 404 : r.http === 409 ? 409 : 400, code, r.json);
}

/** Call that must succeed (lookups); throws GgError otherwise */
export async function gg(c: GgConfig, method: 'GET' | 'POST' | 'DELETE', path: string, body?: Record<string, any>, fallback?: string) {
  const r = await ggRaw(c, method, path, body);
  if (r.http >= 200 && r.http < 300) return r.json;
  throw ggErrorFrom(r, fallback);
}

/** Admin "Test connection": GET /v1/plan */
export async function testGgConnection() {
  const c = await getGgConfig();
  if (!c.apiKey) throw new GgError('Add the Globalgle API key first.');
  const r = await ggRaw(c, 'GET', '/plan');
  if (r.http === 401) throw new GgError('Globalgle rejected the API key.', 400, 'invalid_key');
  if (r.http === 403) throw new GgError('The key works, but there is no active Globalgle API plan (plan_required).', 400, str(r.json?.error) || 'plan_required');
  if (r.http < 200 || r.http >= 300) throw new GgError(str(r.json?.message) || `Globalgle answered HTTP ${r.http}.`, 400);
  const services: any[] = Array.isArray(r.json?.services) ? r.json.services : [];
  const esim = services.find((s) => str(s.slug) === 'esim');
  const travel = services.find((s) => /travel/i.test(str(s.slug)));
  return {
    travel: travel ? { inPlan: !!travel.in_plan, available: !!travel.available } : null,
    plan: str(r.json?.plan?.name) || null,
    expiresAt: r.json?.plan?.expires_at || null,
    esim: esim ? { inPlan: !!esim.in_plan, available: !!esim.available, discountPct: Number(esim.discount_pct) || 0, keyHasScope: esim.key_has_scope !== false } : null,
  };
}

/* ------------------------------ webhooks ------------------------------ */

/** X-Webhook-Signature: sha256=<hex HMAC(secret, timestamp + "." + rawBody)>; timestamp within 10 minutes */
export async function verifyGgWebhook(raw: string, headers: Headers): Promise<boolean> {
  const c = await getGgConfig();
  if (!c.webhookSecret) return false;
  const ts = str(headers.get('x-webhook-timestamp'));
  const sig = str(headers.get('x-webhook-signature')).replace(/^sha256=/i, '').toLowerCase();
  if (!/^\d{9,11}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 600) return false;
  const want = crypto.createHmac('sha256', c.webhookSecret).update(`${ts}.${raw}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
