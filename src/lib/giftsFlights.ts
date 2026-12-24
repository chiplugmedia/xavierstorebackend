import crypto from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { GUEST_USERNAME } from '@/lib/guestAccount';

/* ------------------------------------------------------------------ */
/* Sending of Gifts + Flight Tickets + eSIM products, paid from the     */
/* user's wallet. eSIM products carry an admin-built order form        */
/* (fields such as Email, IMEI, EID) that the buyer fills in.          */
/*                                                                      */
/*  - Admins keep a catalogue: gifts (name, price) and flight          */
/*    destinations (city, airport code, one-way fare per cabin).        */
/*    A flight order is a search: trip, from, to, dates, travellers,   */
/*    cabin; the fare × travellers (× 2 for return) is charged.        */
/*  - A user picks an item, fills in the details (recipient / trip),    */
/*    and the price is taken from the wallet in one DB transaction.     */
/*  - Admins fulfil the order by hand: processing → completed (with a   */
/*    note such as a ticket number), or cancel it, which refunds.       */
/* ------------------------------------------------------------------ */

export type CatalogKind = 'gift' | 'flight' | 'esim';
export const KINDS: CatalogKind[] = ['gift', 'flight', 'esim'];

export class CatalogError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const str = (v: any, max = 255) => String(v ?? '').trim().slice(0, max);
const num = (v: any) => {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const today = () => new Date().toISOString().slice(0, 10);

const PREFIX: Record<CatalogKind, string> = { gift: 'GFT', flight: 'FLT', esim: 'ESP' };
export const orderRef = (kind: CatalogKind, id: number) => `${PREFIX[kind] || 'ORD'}-${String(id).padStart(6, '0')}`;
const LABEL: Record<CatalogKind, string> = { gift: 'Gift', flight: 'Flight ticket', esim: 'eSIM' };

/** One box on an eSIM product's order form */
export type FormField = { label: string; type: 'text' | 'email' | 'number' | 'tel'; required: boolean };
const FIELD_TYPES = ['text', 'email', 'number', 'tel'];
/** Products with an admin-built order form, delivered by email when the admin approves */
const FORM_KINDS: CatalogKind[] = ['esim', 'flight'];
export const isFormKind = (k: CatalogKind) => FORM_KINDS.includes(k);

export const STATUSES = ['pending', 'processing', 'completed', 'cancelled'] as const;
export type OrderStatus = (typeof STATUSES)[number];

/* ------------------------------ tables ------------------------------ */

let ensured = false;
export async function ensureCatalogTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`catalog_items\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`kind\` VARCHAR(10) NOT NULL COMMENT 'gift | flight',
    \`name\` VARCHAR(160) NOT NULL COMMENT 'gift name, or airline for flights',
    \`description\` VARCHAR(500) NULL,
    \`category\` VARCHAR(60) NULL COMMENT 'gift category, or cabin for flights',
    \`image_url\` VARCHAR(500) NULL,
    \`from_place\` VARCHAR(80) NULL,
    \`to_place\` VARCHAR(80) NULL,
    \`trip\` VARCHAR(10) NULL COMMENT 'one_way | return',
    \`price\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'NGN; per passenger for flights',
    \`active\` TINYINT(1) NOT NULL DEFAULT 1,
    \`sort\` INT NOT NULL DEFAULT 0,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`idx_catalog_kind\` (\`kind\`, \`active\`, \`sort\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // uploaded photo (gifts), kept in the database so it is served the same way everywhere
  const cols: [string, string][] = [
    ['image_data', 'MEDIUMBLOB NULL'],
    ['image_mime', 'VARCHAR(30) NULL'],
    ['image_ver', 'INT NOT NULL DEFAULT 0'],
    // eSIM products: subtitle, delivery time, and the order form (JSON list of FormField)
    ['subtitle', 'VARCHAR(160) NULL'],
    ['delivery', 'VARCHAR(60) NULL'],
    ['form_fields', 'TEXT NULL'],
    // flight destinations: one-way fare per traveller for each cabin, JSON { premium, business, first } (economy = price)
    ['fares', 'VARCHAR(255) NULL'],
  ];
  for (const [col, ddl] of cols) {
    const has = await queryRow<any>(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'catalog_items' AND COLUMN_NAME = ?`,
      [col]
    );
    if (!Number(has?.n)) await execute(`ALTER TABLE \`catalog_items\` ADD COLUMN \`${col}\` ${ddl}`);
  }
  await execute(`CREATE TABLE IF NOT EXISTS \`catalog_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`kind\` VARCHAR(10) NOT NULL,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`item_id\` INT UNSIGNED NULL,
    \`item_name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`quantity\` INT NOT NULL DEFAULT 1 COMMENT 'gifts: quantity; flights: passengers',
    \`unit_price\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'taken from the user wallet (NGN)',
    \`details\` TEXT NULL COMMENT 'JSON: recipient / trip details',
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'pending' COMMENT 'pending | processing | completed | cancelled',
    \`admin_note\` VARCHAR(500) NULL COMMENT 'shown to the user, e.g. ticket number',
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`refund_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`request_id\` VARCHAR(60) NOT NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_catalog_request\` (\`request_id\`),
    INDEX \`idx_catalog_order_user\` (\`user_id\`, \`created_at\`),
    INDEX \`idx_catalog_order_kind\` (\`kind\`, \`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // delivery by email (eSIM / flights): who it went to, when, the subject, and whether a PDF was attached
  const orderCols: [string, string][] = [
    ['delivered_to', 'VARCHAR(160) NULL'],
    ['delivered_at', 'DATETIME NULL'],
    ['delivery_subject', 'VARCHAR(160) NULL'],
    ['delivery_file', 'VARCHAR(120) NULL'],
  ];
  for (const [col, ddl] of orderCols) {
    const has = await queryRow<any>(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'catalog_orders' AND COLUMN_NAME = ?`,
      [col]
    );
    if (!Number(has?.n)) await execute(`ALTER TABLE \`catalog_orders\` ADD COLUMN \`${col}\` ${ddl}`);
  }
  ensured = true;
}

export const asKind = (v: any): CatalogKind => {
  const k = str(v).toLowerCase();
  if (k === 'gift' || k === 'gifts') return 'gift';
  if (k === 'flight' || k === 'flights') return 'flight';
  if (k === 'esim' || k === 'esims') return 'esim';
  throw new CatalogError('Unknown service.', 404);
};

/* ------------------------------ shapes ------------------------------ */

/** Every column except the photo bytes */
const ITEM_COLS =
  'id, kind, name, description, category, image_url, from_place, to_place, trip, price, active, sort, image_mime, image_ver, subtitle, delivery, form_fields, fares, (image_data IS NOT NULL) AS has_image';

function parseFields(s: any): FormField[] {
  try {
    const j = JSON.parse(String(s || '[]'));
    return Array.isArray(j) ? j.filter((f) => f && typeof f.label === 'string') : [];
  } catch {
    return [];
  }
}

const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_IMAGE = 2 * 1024 * 1024;

/** data:image/...;base64,... → bytes (JPEG, PNG or WebP, up to 2 MB) */
function readImage(v: any): { data: Buffer; mime: string } | null {
  const s = String(v ?? '');
  if (!s) return null;
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
  if (!m || !IMAGE_TYPES[m[1].toLowerCase()]) throw new CatalogError('Upload a JPG, PNG or WebP photo.');
  const data = Buffer.from(m[2], 'base64');
  if (!data.length) throw new CatalogError('The photo is empty. Try another one.');
  if (data.length > MAX_IMAGE) throw new CatalogError('The photo is too large. Use one under 2 MB.');
  return { data, mime: m[1].toLowerCase() };
}

/** The photo for GET /api/catalog/image/:id */
export async function getItemImage(id: number) {
  await ensureCatalogTables();
  const r = await queryRow<any>('SELECT image_data, image_mime FROM catalog_items WHERE id = ? AND image_data IS NOT NULL', [id]);
  return r ? { data: r.image_data as Buffer, mime: String(r.image_mime || 'image/jpeg') } : null;
}

/* ------------------------------ flights: cabins & fares ------------------------------ */

export const CABINS = [
  { key: 'economy', label: 'Economy Class' },
  { key: 'premium', label: 'Premium Economy' },
  { key: 'business', label: 'Business Class' },
  { key: 'first', label: 'First Class' },
] as const;
type CabinKey = (typeof CABINS)[number]['key'];

/** One-way fare per traveller for each cabin; 0 = cabin not offered. Economy is the item's price. */
function parseFares(r: any): Record<CabinKey, number> {
  let extra: any = {};
  try {
    extra = r.fares ? JSON.parse(String(r.fares)) : {};
  } catch {
    extra = {};
  }
  return {
    economy: Number(r.price) || 0,
    premium: round2(Number(extra?.premium) || 0),
    business: round2(Number(extra?.business) || 0),
    first: round2(Number(extra?.first) || 0),
  };
}

export function publicItem(r: any) {
  return {
    id: Number(r.id),
    kind: r.kind as CatalogKind,
    name: r.name,
    description: r.description || '',
    category: r.category || '',
    // uploaded photo → served by GET /api/catalog/image/:id (v= busts the cache after a change)
    imageUrl: Number(r.has_image) ? `/api/catalog/image/${r.id}?v=${Number(r.image_ver) || 0}` : r.image_url || '',
    from: r.from_place || '',
    to: r.to_place || '',
    trip: r.trip === 'return' ? 'return' : 'one_way',
    price: Number(r.price) || 0,
    active: !!Number(r.active),
    sort: Number(r.sort) || 0,
    subtitle: r.subtitle || '',
    delivery: r.delivery || '',
    fields: parseFields(r.form_fields),
    // flights: the destination's airport code and the one-way fare per cabin
    code: r.kind === 'flight' ? r.to_place || '' : '',
    fares: r.kind === 'flight' ? parseFares(r) : undefined,
  };
}

function parseDetails(s: any): Record<string, any> {
  try {
    const j = JSON.parse(String(s || '{}'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

export function publicOrder(o: any) {
  return {
    id: Number(o.id),
    ref: orderRef(o.kind, Number(o.id)),
    kind: o.kind as CatalogKind,
    itemName: o.item_name,
    quantity: Number(o.quantity) || 1,
    unitPrice: Number(o.unit_price) || 0,
    charge: Number(o.charge) || 0,
    details: parseDetails(o.details),
    status: o.status as OrderStatus,
    note: o.admin_note || '',
    refunded: !!Number(o.refunded),
    refundAmount: Number(o.refund_amount) || 0,
    createdAt: o.created_at,
    deliveredTo: o.delivered_to || '',
    deliveredAt: o.delivered_at || null,
    deliveryFile: o.delivery_file || '',
  };
}

/* ------------------------------ user side ------------------------------ */

export async function listItems(kind: CatalogKind) {
  await ensureCatalogTables();
  const rows = await query<any>(`SELECT ${ITEM_COLS} FROM catalog_items WHERE kind = ? AND active = 1 ORDER BY sort ASC, id DESC`, [kind]);
  return rows.map(publicItem);
}

export async function listMyOrders(username: string, kind: CatalogKind, limit = 30) {
  await ensureCatalogTables();
  const lim = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
  const rows = await query<any>(`SELECT * FROM catalog_orders WHERE username = ? AND kind = ? ORDER BY id DESC LIMIT ${lim}`, [username, kind]);
  return rows.map(publicOrder);
}

const PHONE = /^\+?[0-9 ()-]{7,20}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Check what the user typed; returns the stored details and the quantity */
function readDetails(kind: CatalogKind, item: any, input: any): { qty: number; details: Record<string, any>; unit?: number; name?: string } {
  const d = input?.details && typeof input.details === 'object' ? input.details : {};
  if (kind === 'flight') return readFlight(item, d);
  if (isFormKind(kind)) {
    const qty = Math.floor(num(input.quantity)) || 1;
    if (qty < 1 || qty > 20) throw new CatalogError('Quantity must be between 1 and 20.');
    const values = d.values && typeof d.values === 'object' ? d.values : {};
    const filled: { label: string; value: string }[] = [];
    for (const f of parseFields(item.form_fields)) {
      const v = str(values[f.label], 200);
      if (!v) {
        if (f.required) throw new CatalogError(`Enter your ${f.label}.`);
        continue;
      }
      if (f.type === 'email' && !EMAIL.test(v)) throw new CatalogError(`Enter a valid ${f.label}.`);
      if (f.type === 'number' && !/^[0-9 ]+$/.test(v)) throw new CatalogError(`${f.label} should contain numbers only.`);
      if (f.type === 'tel' && !PHONE.test(v)) throw new CatalogError(`Enter a valid ${f.label}.`);
      filled.push({ label: f.label, value: v });
    }
    return { qty, details: { fields: filled } };
  }
  if (kind === 'gift') {
    const qty = Math.floor(num(input.quantity)) || 1;
    if (qty < 1 || qty > 20) throw new CatalogError('Quantity must be between 1 and 20.');
    const details = {
      recipientName: str(d.recipientName, 100),
      recipientPhone: str(d.recipientPhone, 20),
      address: str(d.address, 300),
      city: str(d.city, 80),
      deliveryDate: str(d.deliveryDate, 10),
      message: str(d.message, 300),
      senderName: str(d.senderName, 100),
    };
    if (details.recipientName.length < 2) throw new CatalogError('Enter the name of the person receiving the gift.');
    if (!PHONE.test(details.recipientPhone)) throw new CatalogError('Enter a valid phone number for the recipient.');
    if (details.address.length < 5) throw new CatalogError('Enter the delivery address.');
    if (details.city.length < 2) throw new CatalogError('Enter the city.');
    if (details.deliveryDate && (!isDate(details.deliveryDate) || details.deliveryDate < today())) throw new CatalogError('Pick a delivery date from today onwards.');
    return { qty, details };
  }

  throw new CatalogError('This item cannot be ordered.');
}

/**
 * A flight search: trip type, from, to (the admin's destination), dates, travellers and cabin,
 * then each traveller's name and a contact email/phone. Price = cabin fare × travellers (× 2 for return).
 */
function readFlight(item: any, d: any) {
  const trip = d.trip === 'return' ? 'return' : 'one_way';
  const cabin = CABINS.find((c) => c.key === d.cabin) || CABINS[0];
  const fare = parseFares(item)[cabin.key];
  if (!(fare > 0)) throw new CatalogError(`${cabin.label} is not available to ${item.name}. Choose another cabin.`);
  const names: string[] = (Array.isArray(d.travellers) ? d.travellers : []).map((p: any) => str(p, 100));
  const qty = names.length;
  if (qty < 1 || qty > 9) throw new CatalogError('You can book 1 to 9 travellers at a time.');
  const from = str(d.from, 80);
  const departDate = str(d.departDate, 10);
  const returnDate = trip === 'return' ? str(d.returnDate, 10) : '';
  const contactEmail = str(d.contactEmail, 120);
  const contactPhone = str(d.contactPhone, 20);
  const note = str(d.note, 300);
  if (from.length < 2) throw new CatalogError('Enter the city or airport you are flying from.');
  if (!isDate(departDate) || departDate < today()) throw new CatalogError('Pick a departure date from today onwards.');
  if (trip === 'return' && (!isDate(returnDate) || returnDate < departDate)) throw new CatalogError('Pick a return date on or after the departure date.');
  if (names.some((n) => n.length < 3)) throw new CatalogError('Enter the full name of every traveller, as on their ID.');
  if (!EMAIL.test(contactEmail)) throw new CatalogError('Enter a valid email: your ticket is sent there.');
  if (!PHONE.test(contactPhone)) throw new CatalogError('Enter a valid phone number.');

  const to = `${item.name}${item.to_place ? ` (${item.to_place})` : ''}`;
  const tripLabel = trip === 'return' ? 'Return' : 'One way';
  const details = {
    trip,
    from,
    to,
    toCode: item.to_place || '',
    departDate,
    returnDate,
    cabin: cabin.key,
    cabinLabel: cabin.label,
    travellers: names,
    contactEmail,
    contactPhone,
    note,
    // the same facts as label/value pairs: shown to the admin and used to pre-fill the delivery email
    fields: [
      { label: 'Trip', value: tripLabel },
      { label: 'From', value: from },
      { label: 'To', value: to },
      { label: 'Depart', value: departDate },
      ...(returnDate ? [{ label: 'Return', value: returnDate }] : []),
      { label: 'Cabin', value: cabin.label },
      ...names.map((n, i) => ({ label: `Traveller ${i + 1}`, value: n })),
      { label: 'Email', value: contactEmail },
      { label: 'Phone', value: contactPhone },
      ...(note ? [{ label: 'Note', value: note }] : []),
    ],
  };
  return {
    qty,
    details,
    unit: round2(fare * (trip === 'return' ? 2 : 1)),
    name: `${from} → ${to} · ${tripLabel} · ${cabin.label}`,
  };
}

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

/** Check an order and work out its price (from the catalogue, never the client) without charging anything */
export async function quoteCatalogOrder(kind: CatalogKind, input: any) {
  await ensureCatalogTables();
  const item = await queryRow<any>(`SELECT ${ITEM_COLS} FROM catalog_items WHERE id = ? AND kind = ? AND active = 1`, [Math.floor(num(input?.itemId)), kind]);
  if (!item) throw new CatalogError(kind === 'gift' ? 'That gift is no longer available.' : kind === 'esim' ? 'That eSIM is no longer available.' : 'That flight ticket is no longer available.', 404);
  const { qty, details, unit: quoted, name } = readDetails(kind, item, input || {});
  const unit = round2(quoted ?? (Number(item.price) || 0));
  const charge = round2(unit * qty);
  if (!(charge > 0)) throw new CatalogError('This item has no price yet. Please try again later.', 409);
  return { item, qty, details, unit, charge, itemName: String(name || item.name) };
}

/**
 * Pay from the wallet and save the order (price comes from the catalogue, never the client).
 * opts.guestEmail: a guest checkout (already paid by card) placed through the guest account.
 */
export async function placeOrder(username: string, kind: CatalogKind, input: any, opts: { guestEmail?: string } = {}) {
  const { item, qty, details, unit, charge, itemName } = await quoteCatalogOrder(kind, input);
  details.item = publicItem(item);
  if (opts.guestEmail) details.guestEmail = opts.guestEmail;

  const requestId = `${PREFIX[kind]}${Date.now()}${crypto.randomBytes(5).toString('hex')}`.toUpperCase();
  const id = await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT id, funds, status FROM users WHERE username = ? FOR UPDATE', [username]);
    const me = (rows as any[])[0];
    if (!me) throw new CatalogError('Account not found.', 404);
    const st = str(me.status).toLowerCase();
    if (st === 'suspended' || st === 'banned') throw new CatalogError('Your account cannot make purchases right now. Contact support.', 403);

    // a double tap guard; guest orders are already one per payment
    const [dup] = await conn.execute<any[]>(
      `SELECT id FROM catalog_orders WHERE user_id = ? AND item_id = ? AND created_at > (NOW() - INTERVAL 30 SECOND) LIMIT 1`,
      [me.id, item.id]
    );
    if (username !== GUEST_USERNAME && (dup as any[]).length) throw new CatalogError('You just placed this order. Check your orders below before trying again.', 409, 'DUPLICATE');

    if ((parseFloat(me.funds || '0') || 0) + 1e-9 < charge) throw new CatalogError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [charge, me.id]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO catalog_orders (kind, user_id, username, item_id, item_name, quantity, unit_price, charge, details, status, request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [kind, me.id, username, item.id, itemName.slice(0, 255), qty, unit, charge, JSON.stringify(details), requestId]
    );
    const oid = Number(ins.insertId);
    await addEarning(conn, username, `${LABEL[kind]} Purchase`, charge, `${LABEL[kind]} · ${itemName}${qty > 1 ? ` × ${qty}` : ''}`, orderRef(kind, oid));
    return oid;
  });
  return publicOrder(await queryRow<any>('SELECT * FROM catalog_orders WHERE id = ?', [id]));
}

/* ------------------------------ admin side ------------------------------ */

export async function adminList(kind: CatalogKind, opts: { status?: string; search?: string; page?: number }) {
  await ensureCatalogTables();
  const items = (await query<any>(`SELECT ${ITEM_COLS} FROM catalog_items WHERE kind = ? ORDER BY sort ASC, id DESC`, [kind])).map(publicItem);

  const where = ['kind = ?'];
  const args: any[] = [kind];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.search) {
    where.push('(username LIKE ? OR item_name LIKE ? OR details LIKE ? OR request_id LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s, s);
  }
  const w = `WHERE ${where.join(' AND ')}`;
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM catalog_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM catalog_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders,
            COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN charge END), 0) AS revenue,
            COALESCE(SUM(status IN ('pending','processing')), 0) AS open
       FROM catalog_orders WHERE kind = ? AND created_at > (NOW() - INTERVAL 30 DAY)`,
    [kind]
  );
  return {
    items,
    total,
    page,
    limit,
    orders: await Promise.all(
      rows.map(async (o: any) => {
        const pub = publicOrder(o);
        const u = await queryRow<any>('SELECT email, firstname FROM users WHERE username = ? LIMIT 1', [o.username]);
        // send to the email typed on the order form if there is one, else the account email
        const formEmail = (Array.isArray(pub.details?.fields) ? pub.details.fields : []).find((f: any) => EMAIL.test(String(f?.value || '')))?.value || '';
        // guest checkout: no account, the buyer's email is the only contact
        const guestEmail = String(pub.details?.guestEmail || '');
        if (guestEmail) return { ...pub, username: o.username, guest: true, userEmail: guestEmail, firstName: '', suggestedEmail: guestEmail };
        return { ...pub, username: o.username, guest: false, userEmail: u?.email || '', firstName: u?.firstname || '', suggestedEmail: formEmail || u?.email || '' };
      })
    ),
    stats: { orders: Number(stats?.orders || 0), revenue: Number(stats?.revenue || 0), open: Number(stats?.open || 0) },
  };
}

export async function adminSaveItem(kind: CatalogKind, input: any) {
  await ensureCatalogTables();
  const id = Math.floor(num(input?.id));
  const price = round2(num(input?.price));
  const row = {
    name: str(input?.name, 160),
    description: str(input?.description, 500) || null,
    category: str(input?.category, 60) || null,
    image_url: str(input?.imageUrl, 500) || null,
    // flights: a destination (city in name, airport code in to_place); the user picks dates, travellers and cabin
    from_place: null,
    to_place: kind === 'flight' ? str(input?.code, 8).toUpperCase() || null : null,
    trip: null,
    price,
    active: input?.active === false ? 0 : 1,
    sort: Math.floor(num(input?.sort)),
    subtitle: isFormKind(kind) ? str(input?.subtitle, 160) || null : null,
    delivery: isFormKind(kind) ? str(input?.delivery, 60) || null : null,
    form_fields: kind === 'esim' ? JSON.stringify(readFieldList(input?.fields)) : null,
    fares:
      kind === 'flight'
        ? JSON.stringify({
            premium: round2(Math.max(num(input?.fares?.premium), 0)),
            business: round2(Math.max(num(input?.fares?.business), 0)),
            first: round2(Math.max(num(input?.fares?.first), 0)),
          })
        : null,
  };
  if (row.name.length < 2) throw new CatalogError(kind === 'gift' ? 'Enter the gift name.' : kind === 'flight' ? 'Enter the destination city.' : 'Enter the product name.');
  if (kind === 'flight' && !/^[A-Z]{3}$/.test(row.to_place || '')) throw new CatalogError('Enter the 3-letter airport code, e.g. YYZ.');
  if (!(price > 0)) throw new CatalogError(kind === 'flight' ? 'Enter the Economy one-way fare above ₦0.' : 'Enter a price above ₦0.');
  if (row.image_url && !/^https?:\/\//i.test(row.image_url)) throw new CatalogError('The image link must start with http:// or https://');

  const needsPhoto = kind !== 'flight'; // flight destinations show their airport code; a photo is optional
  const img = readImage(input?.image);
  const cols = Object.keys(row) as (keyof typeof row)[];
  if (id) {
    const cur = await queryRow<any>('SELECT id, (image_data IS NOT NULL) AS has_image FROM catalog_items WHERE id = ? AND kind = ?', [id, kind]);
    if (!cur) throw new CatalogError('Item not found.', 404);
    if (needsPhoto && !img && !Number(cur.has_image) && !row.image_url) throw new CatalogError(kind === 'gift' ? 'Upload a photo of the gift.' : 'Upload a product image.');
    await execute(`UPDATE catalog_items SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ? AND kind = ?`, [...cols.map((c) => row[c]), id, kind]);
    if (img) await execute('UPDATE catalog_items SET image_data = ?, image_mime = ?, image_ver = image_ver + 1 WHERE id = ?', [img.data, img.mime, id]);
    return id;
  }
  if (needsPhoto && !img) throw new CatalogError(kind === 'gift' ? 'Upload a photo of the gift.' : 'Upload a product image.');
  const res = await execute(
    `INSERT INTO catalog_items (kind, ${cols.map((c) => `\`${c}\``).join(', ')}, image_data, image_mime, image_ver) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?, 1)`,
    [kind, ...cols.map((c) => row[c]), img?.data ?? null, img?.mime ?? null]
  );
  return Number(res.insertId);
}

/** The order form an admin built: 0–12 fields, each with a label, a type and required on/off */
function readFieldList(v: any): FormField[] {
  const list = Array.isArray(v) ? v : [];
  if (list.length > 12) throw new CatalogError('A product can have at most 12 fields.');
  const seen = new Set<string>();
  return list.map((f: any) => {
    const label = str(f?.label, 40);
    if (!label) throw new CatalogError('Every field needs a name, for example Email or IMEI.');
    const key = label.toLowerCase();
    if (seen.has(key)) throw new CatalogError(`The field “${label}” is listed twice.`);
    seen.add(key);
    const type = FIELD_TYPES.includes(f?.type) ? f.type : 'text';
    return { label, type, required: f?.required !== false } as FormField;
  });
}

export async function adminDeleteItem(kind: CatalogKind, id: number) {
  await ensureCatalogTables();
  // orders keep their own copy of the item, so removing it is safe
  const res = await execute('DELETE FROM catalog_items WHERE id = ? AND kind = ?', [id, kind]);
  if (!res.affectedRows) throw new CatalogError('Item not found.', 404);
}

/** Move an order on; cancelling refunds the wallet once */
export async function adminUpdateOrder(kind: CatalogKind, id: number, input: any) {
  await ensureCatalogTables();
  const status = str(input?.status) as OrderStatus;
  if (!STATUSES.includes(status)) throw new CatalogError('Unknown status.');
  const note = input?.note === undefined ? undefined : str(input.note, 500);

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM catalog_orders WHERE id = ? AND kind = ? FOR UPDATE', [id, kind]);
    const o = (rows as any[])[0];
    if (!o) throw new CatalogError('Order not found.', 404);
    if (o.status === 'cancelled') throw new CatalogError('This order was cancelled and refunded. It cannot be changed.');
    if (o.status === 'completed' && status !== 'completed') throw new CatalogError('This order is already completed.');

    await conn.execute('UPDATE catalog_orders SET status = ?, admin_note = COALESCE(?, admin_note) WHERE id = ?', [status, note ?? null, id]);
    if (status === 'cancelled' && !Number(o.refunded)) {
      const amt = round2(Number(o.charge));
      await conn.execute('UPDATE catalog_orders SET refunded = 1, refund_amount = ? WHERE id = ?', [amt, id]);
      if (amt > 0) {
        await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amt, o.username]);
        await addEarning(conn, o.username, 'Refund', amt, `Refund · ${LABEL[kind]} ${o.item_name}`, orderRef(kind, id));
      }
      return 'Order cancelled and the money returned to the user’s wallet.';
    }
    return status === 'completed' ? 'Order marked as completed.' : 'Order updated.';
  });
}

/* ------------------------------ approve & deliver by email ------------------------------ */

const MAX_PDF = 8 * 1024 * 1024;

/** data:application/pdf;base64,... → bytes (up to 8 MB) */
function readPdf(v: any): Buffer | null {
  const t = String(v ?? '');
  if (!t) return null;
  const m = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i.exec(t);
  if (!m) throw new CatalogError('Attach a PDF file.');
  const data = Buffer.from(m[1], 'base64');
  if (data.length < 5 || data.subarray(0, 5).toString('latin1') !== '%PDF-') throw new CatalogError('That file is not a valid PDF.');
  if (data.length > MAX_PDF) throw new CatalogError('The PDF is too large. Use one under 8 MB.');
  return data;
}

/**
 * Approve an eSIM / flight order: email the buyer (custom subject + message, a PDF for flights),
 * then mark it completed. Nothing changes if the email cannot be sent.
 */
export async function adminApproveOrder(kind: CatalogKind, id: number, input: any) {
  await ensureCatalogTables();
  if (!isFormKind(kind)) throw new CatalogError('Only eSIM and flight orders are approved by email.');
  const o = await queryRow<any>('SELECT * FROM catalog_orders WHERE id = ? AND kind = ?', [id, kind]);
  if (!o) throw new CatalogError('Order not found.', 404);
  if (o.status === 'completed') throw new CatalogError('This order was already approved.');
  if (o.status === 'cancelled') throw new CatalogError('This order was cancelled and refunded.');

  const to = str(input?.to, 160);
  const subject = str(input?.subject, 160);
  const message = String(input?.message ?? '').trim().slice(0, 8000);
  if (!EMAIL.test(to)) throw new CatalogError('Enter the email address to send it to.');
  if (subject.length < 3) throw new CatalogError('Enter an email subject.');
  if (message.length < 5) throw new CatalogError('Write the message the user will receive.');
  const pdf = readPdf(input?.pdf);
  if (kind === 'flight' && !pdf) throw new CatalogError('Attach the flight ticket PDF.');
  const pdfName = pdf ? (str(input?.pdfName, 100).replace(/[^\w .()-]+/g, '_').replace(/\.pdf$/i, '') || 'ticket') + '.pdf' : '';

  const u = await queryRow<any>('SELECT firstname, username FROM users WHERE username = ? LIMIT 1', [o.username]);
  const sent = await sendMail({
    to,
    recipientName: u?.firstname || u?.username || o.username,
    subject,
    type: 'messagetousers',
    // plain text: escaped and line breaks kept by the email template
    data: { message: message.replace(/</g, '‹').replace(/>/g, '›') },
    attachments: pdf ? [{ filename: pdfName, content: pdf, contentType: 'application/pdf' }] : undefined,
  });
  if (!sent.success) throw new CatalogError(`The email could not be sent${sent.error ? ` (${sent.error.slice(0, 160)})` : ''}. Check Admin → Settings → Email. The order was not changed.`, 502);

  const res = await execute(
    `UPDATE catalog_orders SET status = 'completed', delivered_to = ?, delivered_at = NOW(), delivery_subject = ?, delivery_file = ?,
            admin_note = ? WHERE id = ? AND status IN ('pending','processing')`,
    [to, subject, pdfName || null, `Sent to ${to}${pdfName ? ` with ${pdfName}` : ''}. Check your inbox (and spam folder).`, id]
  );
  if (!res.affectedRows) throw new CatalogError('The email was sent, but the order changed meanwhile. Refresh the page.', 409);
  return `Approved. Email sent to ${to}${pdfName ? ` with ${pdfName}` : ''}.`;
}

/* ------------------------------ sample items ------------------------------ */

const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://xavierstoree.com').replace(/\/+$/, '');
const ESIM_FIELDS: FormField[] = [
  { label: 'Email', type: 'email', required: true },
  { label: 'IMEI', type: 'number', required: true },
  { label: 'EID', type: 'number', required: false },
  { label: 'ZIP code', type: 'text', required: false },
];
const ESIM_SAMPLES = [
  { name: 'T-Mobile USA eSIM', subtitle: 'US number with unlimited talk & text · 30 days', price: 25000, image: 'esim-usa-tmobile.svg', sort: 1,
    description: 'A US T-Mobile line on your phone as an eSIM. Fill in your email and IMEI; the QR code and activation details are sent to your email once approved.' },
  { name: 'AT&T USA eSIM', subtitle: 'US number for calls, SMS and verification · 30 days', price: 28000, image: 'esim-usa-att.svg', sort: 2,
    description: 'A US AT&T line as an eSIM. Make sure your phone is unlocked and supports eSIM. Activation details are emailed to you once approved.' },
  { name: 'UK eSIM', subtitle: 'UK number + mobile data · 30 days', price: 18000, image: 'esim-uk.svg', sort: 3,
    description: 'A UK line with data for 30 days. Great for UK verifications and travel. Delivered to your email as a QR code.' },
  { name: 'Global Travel eSIM 10GB', subtitle: '10GB data in 100+ countries · 30 days', price: 22000, image: 'esim-global.svg', sort: 4,
    description: 'Data-only eSIM that works across 100+ countries. Install before you travel and turn it on when you land.' },
];
// one-way fare per traveller in ₦: [economy, premium, business, first] (0 = not offered)
const FLIGHT_SAMPLES: { name: string; code: string; subtitle: string; fares: [number, number, number, number] }[] = [
  { name: 'Abuja', code: 'ABV', subtitle: 'Nigeria', fares: [120000, 0, 260000, 0] },
  { name: 'Accra', code: 'ACC', subtitle: 'Ghana', fares: [350000, 0, 750000, 0] },
  { name: 'Dubai', code: 'DXB', subtitle: 'United Arab Emirates', fares: [950000, 1500000, 2800000, 4500000] },
  { name: 'Nairobi', code: 'NBO', subtitle: 'Kenya', fares: [650000, 0, 1600000, 0] },
  { name: 'London', code: 'LHR', subtitle: 'United Kingdom', fares: [1500000, 2300000, 4200000, 7000000] },
  { name: 'Toronto', code: 'YYZ', subtitle: 'Canada', fares: [1800000, 2700000, 4800000, 0] },
  { name: 'New York', code: 'JFK', subtitle: 'United States', fares: [1700000, 2600000, 4600000, 7500000] },
  { name: 'Johannesburg', code: 'JNB', subtitle: 'South Africa', fares: [800000, 0, 1900000, 0] },
];

/** Add the starter eSIM products / flight destinations; items with the same name are skipped */
export async function adminAddSamples(kind: CatalogKind) {
  await ensureCatalogTables();
  if (kind === 'gift') throw new CatalogError('Sample items are only available for eSIM and flights.');
  const have = new Set(
    (await query<any>('SELECT name FROM catalog_items WHERE kind = ?', [kind])).map((r: any) => String(r.name).trim().toLowerCase())
  );
  let added = 0;
  if (kind === 'esim') {
    for (const x of ESIM_SAMPLES) {
      if (have.has(x.name.toLowerCase())) continue;
      await execute(
        `INSERT INTO catalog_items (kind, name, description, category, image_url, price, active, sort, subtitle, delivery, form_fields)
         VALUES ('esim', ?, ?, 'eSIM', ?, ?, 1, ?, ?, 'Within 24 hours', ?)`,
        [x.name, x.description, `${APP_URL}/catalog/${x.image}`, x.price, x.sort, x.subtitle, JSON.stringify(ESIM_FIELDS)]
      );
      added++;
    }
  } else {
    let sort = 1;
    for (const x of FLIGHT_SAMPLES) {
      const s = sort++;
      if (have.has(x.name.toLowerCase())) continue;
      const [economy, premium, business, first] = x.fares;
      await execute(
        `INSERT INTO catalog_items (kind, name, description, category, to_place, price, active, sort, subtitle, fares)
         VALUES ('flight', ?, NULL, NULL, ?, ?, 1, ?, ?, ?)`,
        [x.name, x.code, economy, s, x.subtitle, JSON.stringify({ premium, business, first })]
      );
      added++;
    }
  }
  const total = kind === 'esim' ? ESIM_SAMPLES.length : FLIGHT_SAMPLES.length;
  return added
    ? `Added ${added} sample ${kind === 'esim' ? 'eSIM product' : 'destination'}${added === 1 ? '' : 's'}. Edit the prices to match yours.`
    : `All ${total} sample ${kind === 'esim' ? 'products' : 'destinations'} are already in your list.`;
}
