import crypto from 'crypto';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { getGgConfig, gg, ggRaw, ggErrorFrom, ggCostNaira, GgError, type GgConfig, type GgReply } from '@/lib/globalgle';

/* ------------------------------------------------------------------ */
/* Voice Notes through Globalgle (/v1/voice-notes/*)                    */
/*                                                                      */
/*  GET  /voice-notes/pricing   → rate_per_min_usd, max_chars_per_note,  */
/*                                chars_per_second_estimate             */
/*  GET  /voice-notes/voices    → voice_id, name, category              */
/*  POST /voice-notes {text, voice_id, language?} + Idempotency-Key      */
/*       → note { id, seconds, mp3_base64, ogg_base64 }, charged_usd     */
/*  POST /voice-notes/transcribe {audio_base64, mime, spoken_language?}  */
/*       → { text, seconds }                                            */
/*  POST /voice-notes/:id/review {stars, comment}                       */
/*                                                                      */
/* Billing (per second of audio, so the exact cost is only known after): */
/*  - text → voice: price from the text length (chars ÷ chars/second),   */
/*    never below the admin's minimum; charged before, refunded if the   */
/*    provider refuses.                                                 */
/*  - voice → text: a hold for HOLD_SECONDS is taken first, then the     */
/*    real price (from the returned seconds) is kept and the rest goes   */
/*    back to the wallet.                                               */
/* The audio is only returned once, so we keep it (MEDIUMBLOB).          */
/* ------------------------------------------------------------------ */

export class VoiceError extends Error {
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
export const voiceRef = (id: number) => `VN-${String(id).padStart(6, '0')}`;

const HOLD_SECONDS = 600; // transcription hold: up to 10 minutes of audio
export const AUDIO_TYPES = ['audio/ogg', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/opus'];
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const LANG = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

/* ------------------------------ table ------------------------------ */

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`voice_notes\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`kind\` VARCHAR(10) NOT NULL DEFAULT 'tts' COMMENT 'tts = text to voice, stt = voice to text',
    \`voice_id\` VARCHAR(64) NULL,
    \`voice_name\` VARCHAR(120) NULL,
    \`language\` VARCHAR(16) NULL,
    \`text\` TEXT NULL,
    \`chars\` INT NOT NULL DEFAULT 0,
    \`seconds\` DECIMAL(10,2) NULL,
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'kept from the user wallet (NGN)',
    \`cost_usd\` DECIMAL(12,6) NOT NULL DEFAULT 0,
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`usd_rate\` DECIMAL(12,4) NOT NULL DEFAULT 0,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'processing' COMMENT 'processing | ready | review | refunded',
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`refund_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`request_id\` VARCHAR(60) NOT NULL,
    \`provider_id\` VARCHAR(40) NULL,
    \`mp3\` MEDIUMBLOB NULL,
    \`ogg\` MEDIUMBLOB NULL,
    \`review_stars\` TINYINT NULL,
    \`review_comment\` VARCHAR(500) NULL,
    \`error\` VARCHAR(255) NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_vn_request\` (\`request_id\`),
    INDEX \`idx_vn_user\` (\`user_id\`, \`created_at\`),
    INDEX \`idx_vn_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  ensured = true;
}

/* ------------------------------ catalogue ------------------------------ */

type Pricing = { ratePerMinUsd: number; maxChars: number; cps: number };
type Voice = { id: string; name: string; category: string };
let pricingCache: { at: number; v: Pricing } | null = null;
let voiceCache: { at: number; v: Voice[] } | null = null;
const TTL = 10 * 60 * 1000;
export const clearVoiceCache = () => {
  pricingCache = null;
  voiceCache = null;
};

async function pricing(c: GgConfig): Promise<Pricing> {
  if (pricingCache && Date.now() - pricingCache.at < TTL) return pricingCache.v;
  const j: any = await gg(c, 'GET', '/voice-notes/pricing', undefined, 'Could not load voice note pricing.');
  const v = {
    ratePerMinUsd: num(j?.rate_per_min_usd),
    maxChars: Math.max(1, Math.floor(num(j?.max_chars_per_note)) || 5000),
    cps: num(j?.chars_per_second_estimate) > 0 ? num(j.chars_per_second_estimate) : 15,
  };
  if (!(v.ratePerMinUsd > 0)) throw new VoiceError('Voice notes are being repriced. Please try again shortly.', 503);
  pricingCache = { at: Date.now(), v };
  return v;
}

async function voices(c: GgConfig): Promise<Voice[]> {
  if (voiceCache && Date.now() - voiceCache.at < TTL) return voiceCache.v;
  const j: any = await gg(c, 'GET', '/voice-notes/voices', undefined, 'Could not load voices.');
  const v: Voice[] = (Array.isArray(j?.voices) ? j.voices : [])
    .map((x: any) => ({ id: str(x.voice_id ?? x.id), name: str(x.name), category: str(x.category) || 'Other' }))
    .filter((x: Voice) => /^[A-Za-z0-9_-]{4,64}$/.test(x.id) && x.name);
  voiceCache = { at: Date.now(), v };
  return v;
}

/** USD for some seconds of audio → naira price (markup, rounded up, never below the minimum) */
const priceFor = (seconds: number, p: Pricing, c: GgConfig) =>
  Math.max(Math.ceil(c.voiceMinNaira), Math.ceil(((seconds / 60) * p.ratePerMinUsd) * c.usdRate * (1 + (c.markups.voice || 0) / 100)));

async function requireOn() {
  const c = await getGgConfig();
  if (!c.enabled.voice || !c.apiKey || !(c.usdRate > 0)) throw new VoiceError('Voice notes are not available right now.', 503, 'DISABLED');
  return c;
}

/** The user's page: voices + how prices are worked out (the page shows a live price) */
export async function voiceCatalog() {
  const c = await getGgConfig();
  if (!c.enabled.voice || !c.apiKey || !(c.usdRate > 0)) return { enabled: false, voices: [] as Voice[] };
  const [p, v] = await Promise.all([pricing(c), voices(c)]);
  return {
    enabled: true,
    voices: v,
    maxChars: p.maxChars,
    charsPerSecond: p.cps,
    // naira per second of audio (before the minimum), so the page can estimate
    nairaPerSecond: ((p.ratePerMinUsd / 60) * c.usdRate * (1 + (c.markups.voice || 0) / 100)),
    minPrice: Math.ceil(c.voiceMinNaira),
    transcribeHold: priceFor(HOLD_SECONDS, p, c),
  };
}

export async function adminVoiceCatalog() {
  const c = await getGgConfig();
  if (!c.apiKey) return null;
  clearVoiceCache();
  const [p, v] = await Promise.all([pricing(c), voices(c)]);
  return {
    pricing: p,
    voices: v,
    examples: [10, 30, 60, 180].map((s) => ({ seconds: s, costUsd: (s / 60) * p.ratePerMinUsd, cost: ggCostNaira((s / 60) * p.ratePerMinUsd, c), price: c.usdRate > 0 ? priceFor(s, p, c) : null })),
  };
}

/* ------------------------------ wallet ------------------------------ */

async function earning(conn: any, username: string, type: string, amount: number, description: string, ref: string) {
  await conn.execute('INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)', [
    username,
    type,
    amount.toFixed(2),
    description.slice(0, 255),
    ref,
    timeStr(),
    nowSql(),
  ]);
}

async function charge(uid: number, username: string, amount: number, row: Record<string, any>, label: string) {
  const requestId = `VN${Date.now()}${crypto.randomBytes(5).toString('hex')}`.toUpperCase();
  const cols = Object.keys(row);
  const id = await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT id, funds, status FROM users WHERE id = ? FOR UPDATE', [uid]);
    const me = (rows as any[])[0];
    const st = str(me?.status).toLowerCase();
    if (st === 'suspended' || st === 'banned') throw new VoiceError('Your account cannot make purchases right now. Contact support.', 403);
    if ((parseFloat(me.funds || '0') || 0) + 1e-9 < amount) throw new VoiceError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [amount, uid]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO voice_notes (user_id, username, charge, request_id, status${cols.map((k) => `, \`${k}\``).join('')}) VALUES (?, ?, ?, ?, 'processing'${cols.map(() => ', ?').join('')})`,
      [uid, username, amount, requestId, ...cols.map((k) => row[k] ?? null)]
    );
    const newId = Number(ins.insertId);
    await earning(conn, username, 'Voice Note', amount, label, voiceRef(newId));
    return newId;
  });
  return { id, requestId };
}

/** Give back `amount` (all of it = refund; part of it = unused hold). Once per note for a full refund. */
async function giveBack(id: number, amount: number, full: boolean, reason: string) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM voice_notes WHERE id = ? FOR UPDATE', [id]);
    const o = (rows as any[])[0];
    if (!o || Number(o.refunded)) return false;
    const amt = round2(Math.min(Number(o.charge), amount));
    if (full) {
      await conn.execute(`UPDATE voice_notes SET refunded = 1, refund_amount = ?, status = 'refunded', error = COALESCE(error, ?) WHERE id = ?`, [amt, reason.slice(0, 255), id]);
    } else {
      await conn.execute('UPDATE voice_notes SET charge = charge - ? WHERE id = ?', [amt, id]);
    }
    if (amt > 0) {
      await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amt, o.username]);
      await earning(conn, o.username, 'Refund', amt, full ? `Refund · voice note (${reason})` : 'Voice note · unused hold returned', voiceRef(o.id));
    }
    return true;
  });
}

/** Provider reply → refund now / review / ok */
async function settleFailure(id: number, r: GgReply, fallback: string): Promise<never> {
  const err = ggErrorFrom(r, fallback);
  if ((r.http >= 400 && r.http < 500) || r.http === 502 || r.http === 503) {
    await execute('UPDATE voice_notes SET error = ? WHERE id = ?', [`${err.code}: ${str(r.json?.message)}`.slice(0, 255), id]);
    await giveBack(id, Infinity, true, err.code);
    throw new VoiceError(`${err.message.replace(/[.\s]+$/, '')}. You have not been charged.`, err.status >= 500 ? 503 : err.status, 'FAILED');
  }
  await execute(`UPDATE voice_notes SET status = 'review', error = ? WHERE id = ?`, [`HTTP ${r.http}: ${err.code}`.slice(0, 255), id]);
  throw new VoiceError('We could not confirm this with the provider. It is under review: if it did not go through, you will be refunded.', 502, 'REVIEW');
}

async function userOf(username: string) {
  const u = await queryRow<any>('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new VoiceError('Account not found.', 404);
  return u;
}

/* ------------------------------ text → voice ------------------------------ */

export async function createVoiceNote(username: string, input: any) {
  const c = await requireOn();
  await ensureTable();
  const u = await userOf(username);
  const [p, vs] = await Promise.all([pricing(c), voices(c)]);
  const text = str(input.text).replace(/\r\n/g, '\n');
  if (!text) throw new VoiceError('Type the text for your voice note.');
  if (text.length > p.maxChars) throw new VoiceError(`Keep it under ${p.maxChars.toLocaleString()} characters.`);
  const voice = vs.find((v) => v.id === str(input.voiceId));
  if (!voice) throw new VoiceError('Pick a voice.');
  const language = str(input.language);
  if (language && !LANG.test(language)) throw new VoiceError('Unknown language.');

  const price = priceFor(text.length / p.cps, p, c);
  if (input.price !== undefined && Math.abs(num(input.price) - price) > 1) {
    throw new VoiceError(`The price is now ₦${price.toLocaleString('en-NG')}. Check and try again.`, 409, 'PRICE_CHANGED');
  }
  const dup = await queryRow<any>(
    `SELECT id FROM voice_notes WHERE user_id = ? AND kind = 'tts' AND voice_id = ? AND text = ? AND created_at > (NOW() - INTERVAL 20 SECOND) LIMIT 1`,
    [u.id, voice.id, text]
  );
  if (dup) throw new VoiceError('You just made this voice note. Check your list below.', 409, 'DUPLICATE');

  const { id, requestId } = await charge(
    u.id,
    username,
    price,
    { kind: 'tts', voice_id: voice.id, voice_name: voice.name.slice(0, 120), language: language || null, text, chars: text.length, usd_rate: c.usdRate },
    `Voice note · ${voice.name} · ${text.length} characters`
  );

  const body: Record<string, any> = { text, voice_id: voice.id };
  if (language) body.language = language;
  let r: GgReply;
  try {
    r = await ggRaw(c, 'POST', '/voice-notes', body, { idempotencyKey: requestId, timeoutMs: 120000 });
  } catch (e: any) {
    await execute(`UPDATE voice_notes SET status = 'review', error = ? WHERE id = ?`, [`${e?.code || 'NETWORK'}`.slice(0, 255), id]);
    throw new VoiceError('We could not confirm this with the provider. It is under review: if it did not go through, you will be refunded.', 502, 'REVIEW');
  }
  if (r.http < 200 || r.http >= 300) return settleFailure(id, r, 'The voice note could not be made.');

  const n = r.json?.note || {};
  const mp3 = str(n.mp3_base64) ? Buffer.from(str(n.mp3_base64), 'base64') : null;
  const ogg = str(n.ogg_base64) ? Buffer.from(str(n.ogg_base64), 'base64') : null;
  const usd = num(r.json?.charged_usd);
  await execute(`UPDATE voice_notes SET status = 'ready', provider_id = ?, seconds = ?, cost_usd = ?, cost = ?, mp3 = ?, ogg = ? WHERE id = ?`, [
    str(n.id) || null,
    num(n.seconds) || null,
    usd,
    ggCostNaira(usd, c),
    mp3,
    ogg,
    id,
  ]);
  if (usd > 0 && ggCostNaira(usd, c) > price) console.warn('[Voice note] cost above price', id, usd, price);
  return getVoiceNote(username, id);
}

/* ------------------------------ voice → text ------------------------------ */

export async function transcribe(username: string, file: { type: string; bytes: Buffer }, spokenLanguage?: string) {
  const c = await requireOn();
  await ensureTable();
  const u = await userOf(username);
  const p = await pricing(c);
  const mime = str(file.type).toLowerCase().split(';')[0];
  if (!AUDIO_TYPES.includes(mime)) throw new VoiceError('Upload an audio file (OGG, MP3, M4A, WAV or WEBM).');
  if (!file.bytes.length || file.bytes.length > MAX_AUDIO_BYTES) throw new VoiceError('The audio must be smaller than 10 MB.');
  const lang = str(spokenLanguage);
  if (lang && !LANG.test(lang)) throw new VoiceError('Unknown language.');

  // hold enough for HOLD_SECONDS; the unused part goes back right after
  const hold = priceFor(HOLD_SECONDS, p, c);
  const { id, requestId } = await charge(u.id, username, hold, { kind: 'stt', language: lang || null, usd_rate: c.usdRate }, 'Voice to text (hold)');

  const body: Record<string, any> = { audio_base64: file.bytes.toString('base64'), mime: mime === 'audio/mp3' ? 'audio/mpeg' : mime };
  if (lang) body.spoken_language = lang;
  let r: GgReply;
  try {
    r = await ggRaw(c, 'POST', '/voice-notes/transcribe', body, { idempotencyKey: requestId, timeoutMs: 180000 });
  } catch (e: any) {
    await execute(`UPDATE voice_notes SET status = 'review', error = ? WHERE id = ?`, [`${e?.code || 'NETWORK'}`.slice(0, 255), id]);
    throw new VoiceError('We could not confirm this with the provider. It is under review: if it did not go through, you will be refunded.', 502, 'REVIEW');
  }
  if (r.http < 200 || r.http >= 300) return settleFailure(id, r, 'The audio could not be transcribed.');

  const seconds = num(r.json?.seconds);
  const text = str(r.json?.text);
  const usd = num(r.json?.charged_usd) || (seconds / 60) * p.ratePerMinUsd;
  const finalPrice = Math.min(hold, priceFor(seconds, p, c));
  if (seconds > HOLD_SECONDS) console.warn('[Voice transcribe] audio longer than the hold', id, seconds);
  await execute(`UPDATE voice_notes SET status = 'ready', text = ?, chars = ?, seconds = ?, cost_usd = ?, cost = ? WHERE id = ?`, [
    text,
    text.length,
    seconds || null,
    usd,
    ggCostNaira(usd, c),
    id,
  ]);
  if (hold - finalPrice > 0) await giveBack(id, hold - finalPrice, false, 'unused hold');
  return getVoiceNote(username, id);
}

/* ------------------------------ read / review ------------------------------ */

export function publicVoiceNote(o: any) {
  return {
    id: Number(o.id),
    ref: voiceRef(Number(o.id)),
    kind: o.kind as 'tts' | 'stt',
    voiceName: o.voice_name || null,
    language: o.language || null,
    text: o.text || '',
    chars: Number(o.chars) || 0,
    seconds: o.seconds === null || o.seconds === undefined ? null : Number(o.seconds),
    amount: Number(o.charge) || 0,
    status: o.status as string,
    refunded: !!Number(o.refunded),
    refundAmount: Number(o.refund_amount) || 0,
    hasMp3: !!Number(o.has_mp3),
    hasOgg: !!Number(o.has_ogg),
    review: o.review_stars ? { stars: Number(o.review_stars), comment: o.review_comment || '' } : null,
    canReview: o.kind === 'tts' && o.status === 'ready' && !!o.provider_id && !o.review_stars,
    createdAt: new Date(o.created_at).toISOString(),
  };
}

const COLS = `id, user_id, username, kind, voice_id, voice_name, language, text, chars, seconds, charge, status, refunded, refund_amount, provider_id,
  review_stars, review_comment, created_at, mp3 IS NOT NULL AS has_mp3, ogg IS NOT NULL AS has_ogg`;

export async function listVoiceNotes(username: string) {
  await ensureTable();
  return (await query<any>(`SELECT ${COLS} FROM voice_notes WHERE username = ? ORDER BY id DESC LIMIT 50`, [username])).map(publicVoiceNote);
}

export async function getVoiceNote(username: string, id: number) {
  const o = await queryRow<any>(`SELECT ${COLS} FROM voice_notes WHERE id = ? AND username = ?`, [id, username]);
  if (!o) throw new VoiceError('Voice note not found.', 404);
  return publicVoiceNote(o);
}

/** The stored audio (owner only) */
export async function voiceAudio(username: string, id: number, format: 'mp3' | 'ogg') {
  await ensureTable();
  const o = await queryRow<any>(`SELECT ${format === 'ogg' ? 'ogg' : 'mp3'} AS audio FROM voice_notes WHERE id = ? AND username = ?`, [id, username]);
  if (!o?.audio) throw new VoiceError('Audio not found.', 404);
  return Buffer.isBuffer(o.audio) ? o.audio : Buffer.from(o.audio);
}

/** POST /voice-notes/:id/review — rate a voice (free) */
export async function reviewVoiceNote(username: string, id: number, input: any) {
  const c = await requireOn();
  await ensureTable();
  const o = await queryRow<any>(`SELECT * FROM voice_notes WHERE id = ? AND username = ? AND kind = 'tts'`, [id, username]);
  if (!o || o.status !== 'ready' || !o.provider_id) throw new VoiceError('Voice note not found.', 404);
  if (o.review_stars) throw new VoiceError('You already rated this voice note.', 409);
  const stars = Math.floor(Number(input.stars));
  if (!(stars >= 1 && stars <= 5)) throw new VoiceError('Pick 1 to 5 stars.');
  const comment = str(input.comment).slice(0, 500);
  const body: Record<string, any> = { stars };
  if (comment) body.comment = comment;
  await gg(c, 'POST', `/voice-notes/${encodeURIComponent(o.provider_id)}/review`, body, 'Could not send the rating.');
  await execute('UPDATE voice_notes SET review_stars = ?, review_comment = ? WHERE id = ?', [stars, comment || null, id]);
  return getVoiceNote(username, id);
}

/* ------------------------------ admin ------------------------------ */

export async function adminListVoiceNotes(opts: { status?: string; search?: string; page?: number }) {
  await ensureTable();
  const where: string[] = [];
  const args: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.search) {
    where.push('(username LIKE ? OR voice_name LIKE ? OR provider_id LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM voice_notes ${w}`, args))?.n || 0);
  const rows = await query<any>(
    `SELECT id, username, kind, voice_name, language, chars, seconds, charge, cost_usd, cost, status, refunded, refund_amount, provider_id, review_stars, error, created_at,
            LEFT(text, 120) AS text, 0 AS has_mp3, 0 AS has_ogg
       FROM voice_notes ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
    args
  );
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders, COALESCE(SUM(CASE WHEN status = 'ready' THEN charge END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN status = 'ready' THEN charge - cost END), 0) AS profit, COALESCE(SUM(status IN ('review','processing')), 0) AS open
       FROM voice_notes WHERE created_at > (NOW() - INTERVAL 30 DAY)`
  );
  return {
    total,
    page,
    limit,
    orders: rows.map((o: any) => ({
      ...publicVoiceNote(o),
      username: o.username,
      costUsd: Number(o.cost_usd) || 0,
      cost: Number(o.cost) || 0,
      providerId: o.provider_id || null,
      error: o.error || null,
    })),
    stats: { orders: Number(stats?.orders || 0), revenue: Number(stats?.revenue || 0), profit: Number(stats?.profit || 0), open: Number(stats?.open || 0) },
  };
}

export async function adminRefundVoiceNote(id: number) {
  await ensureTable();
  const o = await queryRow<any>('SELECT id, refunded FROM voice_notes WHERE id = ?', [id]);
  if (!o) throw new VoiceError('Voice note not found.', 404);
  if (Number(o.refunded)) throw new VoiceError('Already refunded.');
  await giveBack(id, Infinity, true, 'Refunded by admin');
  return 'Refunded to the user’s wallet.';
}

export { GgError };
