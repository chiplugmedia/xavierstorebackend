import crypto from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Store Accounts: social media accounts the admin stocks himself.      */
/* (The other "Buy Account" page sells a third-party supplier's stock.) */
/*                                                                      */
/*  store_account_products  what is on sale: platform, name, price      */
/*  store_account_stock     one row per account; the login details are  */
/*                          encrypted at rest and handed to one buyer   */
/*  store_account_orders    a purchase, paid from the wallet; the       */
/*                          accounts are delivered instantly            */
/* ------------------------------------------------------------------ */

export class StoreError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_QTY = 20;
const str = (v: any, max = 255) => String(v ?? '').trim().slice(0, max);
const num = (v: any) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);
export const storeRef = (id: number) => `SAC-${String(id).padStart(6, '0')}`;

/* ---------- login details are encrypted at rest (AES-256-GCM, key from JWT_SECRET) ---------- */

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new StoreError('JWT_SECRET must be set on the server to store accounts securely.', 500);
  return crypto.createHash('sha256').update(`store-accounts:${secret}`).digest();
};
function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}
function unseal(stored: string): string {
  const [v, iv, tag, body] = String(stored || '').split(':');
  if (v !== 'v1' || !iv || !tag || !body) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    console.error('[Store accounts] Could not decrypt an account (was JWT_SECRET changed?).');
    return '';
  }
}
/** what the admin sees for an unsold account: enough to recognise it, not enough to use it */
const preview = (s: string) => {
  const first = s.split('\n')[0];
  return first.length <= 6 ? `${first.slice(0, 2)}…` : `${first.slice(0, 6)}…${first.length > 14 ? first.slice(-3) : ''}`;
};

let ensured = false;
export async function ensureStoreTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS store_account_products (
    id INT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(30) NOT NULL DEFAULT 'other',
    name VARCHAR(160) NOT NULL,
    category VARCHAR(80) NOT NULL DEFAULT '',
    description TEXT NULL,
    price DECIMAL(12,2) NOT NULL DEFAULT 0,
    active TINYINT(1) NOT NULL DEFAULT 1,
    sort INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS store_account_stock (
    id INT AUTO_INCREMENT PRIMARY KEY,
    product_id INT NOT NULL,
    secret TEXT NOT NULL COMMENT 'encrypted login details',
    hash CHAR(64) NOT NULL COMMENT 'sha256 of the details: stops the same account being added twice',
    preview VARCHAR(40) NOT NULL DEFAULT '',
    status VARCHAR(12) NOT NULL DEFAULT 'available' COMMENT 'available | sold',
    order_id INT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    sold_at DATETIME NULL,
    UNIQUE KEY uq_product_hash (product_id, hash),
    KEY idx_product_status (product_id, status),
    KEY idx_order (order_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS store_account_orders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    username VARCHAR(100) NOT NULL,
    product_id INT NOT NULL,
    product_name VARCHAR(160) NOT NULL,
    platform VARCHAR(30) NOT NULL DEFAULT 'other',
    quantity INT NOT NULL DEFAULT 1,
    unit_price DECIMAL(12,2) NOT NULL,
    charge DECIMAL(12,2) NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'completed' COMMENT 'completed | refunded',
    refund_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
    admin_note VARCHAR(300) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_user (username),
    KEY idx_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ensured = true;
}

function publicProduct(r: any) {
  return {
    id: Number(r.id),
    platform: r.platform || 'other',
    name: r.name,
    category: r.category || '',
    description: r.description || '',
    price: Number(r.price) || 0,
    active: !!Number(r.active),
    sort: Number(r.sort) || 0,
    stock: Number(r.stock) || 0,
    sold: Number(r.sold) || 0,
  };
}

async function credentialsFor(orderIds: number[]) {
  const map = new Map<number, string[]>();
  if (!orderIds.length) return map;
  const rows = await query<any>(`SELECT order_id, secret FROM store_account_stock WHERE order_id IN (${orderIds.map(() => '?').join(',')}) ORDER BY id`, orderIds);
  for (const r of rows) {
    const list = map.get(Number(r.order_id)) || [];
    list.push(unseal(r.secret));
    map.set(Number(r.order_id), list);
  }
  return map;
}

function publicOrder(o: any, credentials: string[] = []) {
  return {
    id: Number(o.id),
    ref: storeRef(Number(o.id)),
    username: o.username,
    productId: Number(o.product_id),
    productName: o.product_name,
    platform: o.platform || 'other',
    quantity: Number(o.quantity) || 1,
    unitPrice: Number(o.unit_price) || 0,
    charge: Number(o.charge) || 0,
    status: o.status as 'completed' | 'refunded',
    refundAmount: Number(o.refund_amount) || 0,
    note: o.admin_note || '',
    createdAt: o.created_at,
    credentials,
  };
}

/* ------------------------------ user side ------------------------------ */

const PRODUCT_SQL = `SELECT p.*,
    (SELECT COUNT(*) FROM store_account_stock s WHERE s.product_id = p.id AND s.status = 'available') AS stock,
    (SELECT COUNT(*) FROM store_account_stock s WHERE s.product_id = p.id AND s.status = 'sold') AS sold
  FROM store_account_products p`;

export async function listStoreProducts() {
  await ensureStoreTables();
  const rows = await query<any>(`${PRODUCT_SQL} WHERE p.active = 1 AND p.price > 0 ORDER BY p.sort ASC, p.id DESC`);
  // buyers don't need the sold count
  return rows.map(publicProduct).map(({ sold: _s, active: _a, sort: _o, ...p }) => p);
}

export async function listMyStoreOrders(username: string, limit = 50) {
  await ensureStoreTables();
  const lim = Math.min(Math.max(Math.floor(limit) || 50, 1), 100);
  const rows = await query<any>(`SELECT * FROM store_account_orders WHERE username = ? ORDER BY id DESC LIMIT ${lim}`, [username]);
  const creds = await credentialsFor(rows.map((r: any) => Number(r.id)));
  return rows.map((r: any) => publicOrder(r, creds.get(Number(r.id)) || []));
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

/** Pay from the wallet; the accounts are taken from stock and delivered at once */
export async function buyStoreAccount(username: string, input: any) {
  await ensureStoreTables();
  const productId = Math.floor(num(input?.productId));
  const qty = Math.floor(num(input?.quantity) || 1);
  if (qty < 1 || qty > MAX_QTY) throw new StoreError(`You can buy 1 to ${MAX_QTY} accounts at a time.`);

  const orderId = await withTransaction(async (conn) => {
    const [pRows] = await conn.execute<any[]>('SELECT * FROM store_account_products WHERE id = ? AND active = 1 FOR UPDATE', [productId]);
    const product = (pRows as any[])[0];
    if (!product) throw new StoreError('That account is no longer on sale.', 404);
    const unit = round2(Number(product.price) || 0);
    if (!(unit > 0)) throw new StoreError('This account has no price yet. Please try again later.', 409);
    const charge = round2(unit * qty);

    const [uRows] = await conn.execute<any[]>('SELECT id, funds, status FROM users WHERE username = ? FOR UPDATE', [username]);
    const me = (uRows as any[])[0];
    if (!me) throw new StoreError('Account not found.', 404);
    const st = str(me.status).toLowerCase();
    if (st === 'suspended' || st === 'banned' || st === 'block') throw new StoreError('Your account cannot make purchases right now. Contact support.', 403);

    // a double tap guard
    const [dup] = await conn.execute<any[]>(
      'SELECT id FROM store_account_orders WHERE user_id = ? AND product_id = ? AND created_at > (NOW() - INTERVAL 10 SECOND) LIMIT 1',
      [me.id, productId]
    );
    if ((dup as any[]).length) throw new StoreError('You just bought this. Check your purchases below before buying again.', 409, 'DUPLICATE');

    const [stock] = await conn.execute<any[]>(
      `SELECT id FROM store_account_stock WHERE product_id = ? AND status = 'available' ORDER BY id LIMIT ${qty} FOR UPDATE`,
      [productId]
    );
    const ids = (stock as any[]).map((r) => Number(r.id));
    if (ids.length < qty) throw new StoreError(ids.length ? `Only ${ids.length} left in stock. Lower the quantity.` : 'Out of stock. Please check back soon.', 409, 'STOCK');

    if ((parseFloat(me.funds || '0') || 0) + 1e-9 < charge) throw new StoreError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [charge, me.id]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO store_account_orders (user_id, username, product_id, product_name, platform, quantity, unit_price, charge, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed')`,
      [me.id, username, productId, String(product.name).slice(0, 160), product.platform || 'other', qty, unit, charge]
    );
    const oid = Number(ins.insertId);
    await conn.execute(
      `UPDATE store_account_stock SET status = 'sold', order_id = ?, sold_at = NOW() WHERE id IN (${ids.map(() => '?').join(',')})`,
      [oid, ...ids]
    );
    await addEarning(conn, username, 'Account Purchase', charge, `Store account · ${product.name}${qty > 1 ? ` × ${qty}` : ''}`, storeRef(oid));
    return oid;
  });

  const row = await queryRow<any>('SELECT * FROM store_account_orders WHERE id = ?', [orderId]);
  return publicOrder(row, (await credentialsFor([orderId])).get(orderId) || []);
}

/* ------------------------------ admin side ------------------------------ */

export async function adminStoreOverview(opts: { search?: string; page?: number }) {
  await ensureStoreTables();
  const products = (await query<any>(`${PRODUCT_SQL} ORDER BY p.sort ASC, p.id DESC`)).map(publicProduct);

  const where: string[] = [];
  const args: any[] = [];
  const ref = /^SAC-?0*(\d+)$/i.exec(String(opts.search || '').trim());
  if (ref) {
    where.push('id = ?');
    args.push(Number(ref[1]));
  } else if (opts.search) {
    where.push('(username LIKE ? OR product_name LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM store_account_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM store_account_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders, COALESCE(SUM(CASE WHEN status = 'completed' THEN charge END), 0) AS revenue, COALESCE(SUM(quantity), 0) AS sold
       FROM store_account_orders WHERE created_at > (NOW() - INTERVAL 30 DAY)`
  );
  return {
    products,
    orders: rows.map((r: any) => publicOrder(r)),
    total,
    page,
    limit,
    stats: { orders: Number(stats?.orders) || 0, revenue: Number(stats?.revenue) || 0, sold: Number(stats?.sold) || 0 },
  };
}

export async function adminSaveStoreProduct(input: any) {
  await ensureStoreTables();
  const id = Math.floor(num(input?.id));
  const platform = str(input?.platform, 30).toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'other';
  const name = str(input?.name, 160);
  const category = str(input?.category, 80);
  const description = str(input?.description, 2000);
  const price = round2(num(input?.price));
  const active = input?.active === false || input?.active === 0 ? 0 : 1;
  const sort = Math.floor(num(input?.sort));
  if (name.length < 2) throw new StoreError('Enter a name for the account.');
  if (!(price > 0)) throw new StoreError('Enter a price above ₦0.');
  if (id) {
    const r = await execute('UPDATE store_account_products SET platform = ?, name = ?, category = ?, description = ?, price = ?, active = ?, sort = ? WHERE id = ?', [
      platform, name, category, description, price, active, sort, id,
    ]);
    if (!r.affectedRows) throw new StoreError('Product not found.', 404);
    return id;
  }
  const r = await execute('INSERT INTO store_account_products (platform, name, category, description, price, active, sort) VALUES (?, ?, ?, ?, ?, ?, ?)', [
    platform, name, category, description, price, active, sort,
  ]);
  return Number(r.insertId);
}

/**
 * Add several products at once, each with its own description (what the buyer gets) and, optionally,
 * its accounts. Names and prices are all checked before anything is saved.
 */
export async function adminSaveManyStoreProducts(list: any[]) {
  await ensureStoreTables();
  if (!Array.isArray(list) || !list.length) throw new StoreError('Add at least one product.');
  if (list.length > 50) throw new StoreError('Add at most 50 products at a time.');
  list.forEach((p, i) => {
    const n = `Product ${i + 1}`;
    if (str(p?.name, 160).length < 2) throw new StoreError(`${n}: enter a name.`);
    if (!(round2(num(p?.price)) > 0)) throw new StoreError(`${n}: enter a price above ₦0.`);
  });
  let products = 0;
  let accounts = 0;
  let skipped = 0;
  for (const p of list) {
    const { id: _ignored, ...rest } = p || {};
    const id = await adminSaveStoreProduct(rest);
    products++;
    if (String(p?.accounts || '').trim()) {
      const r = await adminAddStock(id, String(p.accounts), p.mode === 'block' ? 'block' : 'line');
      accounts += r.added;
      skipped += r.skipped;
    }
  }
  return { products, accounts, skipped };
}

/** Delete a product and its unsold accounts. Sold accounts stay (buyers keep seeing them in their orders). */
export async function adminDeleteStoreProduct(id: number) {
  await ensureStoreTables();
  const sold = Number((await queryRow<any>("SELECT COUNT(*) AS n FROM store_account_stock WHERE product_id = ? AND status = 'sold'", [id]))?.n || 0);
  await execute("DELETE FROM store_account_stock WHERE product_id = ? AND status = 'available'", [id]);
  if (sold) {
    // keep the row so past orders still make sense; just take it off sale
    await execute('UPDATE store_account_products SET active = 0 WHERE id = ?', [id]);
    return 'Unsold accounts removed. The product had sales, so it was hidden instead of deleted.';
  }
  await execute('DELETE FROM store_account_products WHERE id = ?', [id]);
  return 'Product deleted.';
}

/**
 * Add accounts to a product's stock. mode 'line': one account per line (e.g. user|pass|email|mailpass);
 * mode 'block': accounts separated by an empty line (for details over several lines).
 */
export async function adminAddStock(productId: number, text: string, mode: 'line' | 'block') {
  await ensureStoreTables();
  const p = await queryRow<any>('SELECT id FROM store_account_products WHERE id = ?', [productId]);
  if (!p) throw new StoreError('Product not found.', 404);
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  const parts = (mode === 'block' ? raw.split(/\n\s*\n/) : raw.split('\n')).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new StoreError('Paste at least one account.');
  if (parts.length > 2000) throw new StoreError('Add at most 2,000 accounts at a time.');
  if (parts.some((s) => s.length > 4000)) throw new StoreError('One of the accounts is too long (max 4,000 characters).');

  let added = 0;
  for (const s of parts) {
    const hash = crypto.createHash('sha256').update(s).digest('hex');
    const r = await execute('INSERT IGNORE INTO store_account_stock (product_id, secret, hash, preview) VALUES (?, ?, ?, ?)', [productId, seal(s), hash, preview(s)]);
    added += r.affectedRows;
  }
  return { added, skipped: parts.length - added };
}

export async function adminListStock(productId: number) {
  await ensureStoreTables();
  const rows = await query<any>(
    "SELECT id, preview, created_at FROM store_account_stock WHERE product_id = ? AND status = 'available' ORDER BY id DESC LIMIT 500",
    [productId]
  );
  return rows.map((r: any) => ({ id: Number(r.id), preview: r.preview, createdAt: r.created_at }));
}

export async function adminDeleteStock(productId: number, ids: number[]) {
  await ensureStoreTables();
  const list = ids.map((n) => Math.floor(Number(n))).filter((n) => n > 0).slice(0, 2000);
  if (!list.length) throw new StoreError('Pick the accounts to remove.');
  const r = await execute(
    `DELETE FROM store_account_stock WHERE product_id = ? AND status = 'available' AND id IN (${list.map(() => '?').join(',')})`,
    [productId, ...list]
  );
  return r.affectedRows;
}

/** Give the buyer their money back (e.g. an account didn't work). The accounts stay marked as sold. */
export async function adminRefundStoreOrder(id: number, note: string) {
  await ensureStoreTables();
  await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM store_account_orders WHERE id = ? FOR UPDATE', [id]);
    const o = (rows as any[])[0];
    if (!o) throw new StoreError('Order not found.', 404);
    if (o.status === 'refunded') throw new StoreError('This order was already refunded.', 409);
    const amount = round2(Number(o.charge) || 0);
    await conn.execute('UPDATE users SET funds = funds + ? WHERE id = ?', [amount, o.user_id]);
    await conn.execute("UPDATE store_account_orders SET status = 'refunded', refund_amount = ?, admin_note = ? WHERE id = ?", [amount, str(note, 300), id]);
    await addEarning(conn, o.username, 'Refund', amount, `Refund · ${o.product_name}`, storeRef(id));
  });
  return 'Refunded to the buyer’s wallet.';
}
