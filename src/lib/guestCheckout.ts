import crypto from 'crypto';
import { query, queryRow, execute } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { BACHS_MIN_NGN, BachsError, createGuestCheckout, getCheckoutSession, toKobo } from '@/lib/bachs';
import { GUEST_USERNAME, ensureGuestUser } from '@/lib/guestAccount';
import { CatalogError, placeOrder as placeCatalogOrder, publicOrder as publicCatalogOrder, quoteCatalogOrder } from '@/lib/giftsFlights';
import { ShopError, getOrderForUser, placeOrder as placeShopOrder, quoteShopOrder } from '@/lib/codedfone/orders';

/* ------------------------------------------------------------------ */
/* Guest checkout: eSIM, Buy Account and Flight Tickets without an     */
/* account. The buyer gives an email and pays by card (Bachs); once    */
/* the payment is confirmed (return page or webhook, whichever is      */
/* first) the order is placed through the guest account and the buyer */
/* gets a private link (ref + token) to follow it.                     */
/* ------------------------------------------------------------------ */

export type GuestService = 'esim' | 'flight' | 'log';
export const GUEST_SERVICES: GuestService[] = ['esim', 'flight', 'log'];
const LABEL: Record<GuestService, string> = { esim: 'eSIM', flight: 'Flight ticket', log: 'Social media account' };

/** awaiting_payment → paid → fulfilled (order placed) | refund_due; expired; refunded (by an admin) */
type GuestStatus = 'awaiting_payment' | 'paid' | 'fulfilled' | 'refund_due' | 'refunded' | 'expired';

export class GuestError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const round2 = (n: number) => Math.round(n * 100) / 100;
const siteUrl = () => (process.env.NEXT_PUBLIC_APP_URL || 'https://xavierstoree.com').replace(/\/+$/, '');
const orderLink = (ref: string, token: string) => `${siteUrl()}/guest/order/${ref}?t=${token}`;

let ensured = false;
export async function ensureGuestTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`guest_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`ref\` VARCHAR(32) NOT NULL,
    \`token\` CHAR(48) NOT NULL COMMENT 'secret in the buyer''s order link',
    \`email\` VARCHAR(160) NOT NULL,
    \`service\` VARCHAR(10) NOT NULL COMMENT 'esim | flight | log',
    \`item_name\` VARCHAR(255) NOT NULL,
    \`quantity\` INT NOT NULL DEFAULT 1,
    \`amount\` DECIMAL(14,2) NOT NULL,
    \`request\` TEXT NOT NULL COMMENT 'JSON: what was ordered (item, quantity, details)',
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'awaiting_payment',
    \`checkout_id\` VARCHAR(100) NULL,
    \`charge_id\` VARCHAR(100) NULL,
    \`order_id\` INT NULL COMMENT 'cf_orders.id (log) or catalog_orders.id (esim / flight)',
    \`error\` VARCHAR(255) NULL,
    \`refund_note\` VARCHAR(255) NULL,
    \`ip\` VARCHAR(64) NULL,
    \`paid_at\` DATETIME NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_guest_ref\` (\`ref\`),
    INDEX \`idx_guest_checkout\` (\`checkout_id\`),
    INDEX \`idx_guest_email\` (\`email\`, \`created_at\`),
    INDEX \`idx_guest_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  ensured = true;
}

const asService = (v: any): GuestService => {
  const s = String(v || '').toLowerCase();
  if (s === 'flights') return 'flight';
  if (s === 'account' || s === 'accounts') return 'log';
  if (!(GUEST_SERVICES as string[]).includes(s)) throw new GuestError('Guest checkout is available for eSIM, social media accounts and flight tickets.');
  return s as GuestService;
};

/* ------------------------------ start ------------------------------ */

/** Check the order, fix its price on the server, and open a card checkout. Nothing is ordered until it is paid. */
export async function startGuestCheckout(input: any, ip: string) {
  await ensureGuestTables();
  const service = asService(input?.service);
  const email = String(input?.email || '').trim().toLowerCase().slice(0, 160);
  if (!EMAIL.test(email)) throw new GuestError('Enter a valid email address: your order is sent there.');

  // a little protection against someone opening hundreds of checkouts
  const recent = await queryRow<any>(
    `SELECT COUNT(*) n FROM guest_orders WHERE status = 'awaiting_payment' AND created_at > NOW() - INTERVAL 1 HOUR AND (email = ? OR ip = ?)`,
    [email, ip]
  );
  if (Number(recent?.n) >= 8) throw new GuestError('Too many unpaid checkouts. Please finish one of them or try again in an hour.', 429);

  let request: Record<string, any>;
  let amount: number;
  let itemName: string;
  let quantity: number;
  try {
    if (service === 'log') {
      const q = await quoteShopOrder({ product: 'log', sku: String(input?.sku || ''), quantity: Number(input?.quantity) || 1 });
      request = { sku: q.sku, quantity: q.quantity };
      amount = q.charge;
      itemName = q.itemName;
      quantity = q.quantity;
    } else {
      const body = { itemId: input?.itemId, quantity: input?.quantity, details: input?.details };
      const q = await quoteCatalogOrder(service, body);
      request = body;
      amount = q.charge;
      itemName = q.itemName;
      quantity = q.qty;
    }
  } catch (e: any) {
    if (e instanceof ShopError || e instanceof CatalogError) throw new GuestError(e.message, e.status);
    throw e;
  }
  amount = round2(amount);
  if (amount < BACHS_MIN_NGN) throw new GuestError(`The minimum card payment is ₦${BACHS_MIN_NGN}.`);

  const ref = `GST_${Date.now()}${crypto.randomInt(1000, 9999)}`;
  const token = crypto.randomBytes(24).toString('hex');
  const res = await execute(
    `INSERT INTO guest_orders (ref, token, email, service, item_name, quantity, amount, request, status, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?)`,
    [ref, token, email, service, itemName.slice(0, 255), quantity, amount, JSON.stringify(request), ip.slice(0, 64)]
  );
  const id = Number(res.insertId);
  try {
    const chk = await createGuestCheckout({
      reference: ref,
      amount,
      email,
      description: `${LABEL[service]} · ${itemName}`,
      successUrl: orderLink(ref, token),
      cancelUrl: `${orderLink(ref, token)}&cancelled=1`,
    });
    await execute('UPDATE guest_orders SET checkout_id = ? WHERE id = ?', [chk.checkout_id, id]);
    return { ref, token, checkoutUrl: chk.checkout_url, amount, orderUrl: orderLink(ref, token) };
  } catch (e: any) {
    await execute(`UPDATE guest_orders SET status = 'expired', error = ? WHERE id = ?`, [String(e?.message || 'Checkout not created').slice(0, 255), id]);
    if (e instanceof BachsError) throw new GuestError(e.message, e.status);
    throw e;
  }
}

/* ------------------------------ payment → order ------------------------------ */

/** Credit the guest account with what the buyer paid, so the normal order code can charge it */
async function creditGuest(amount: number, ref: string) {
  await ensureGuestUser();
  await execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amount, GUEST_USERNAME]);
  await execute(
    `INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, 'Deposit', ?, ?, 1, ?, ?, NOW())`,
    [GUEST_USERNAME, amount.toFixed(2), `Guest card payment ${ref}`, ref, new Date().toTimeString().slice(0, 8)]
  );
}
/** The order did not go through: take the payment back out of the guest account (it is owed to the buyer) */
async function uncreditGuest(amount: number) {
  await execute('UPDATE users SET funds = GREATEST(funds - ?, 0) WHERE username = ?', [amount, GUEST_USERNAME]);
}

async function placeFor(g: any): Promise<{ orderId: number }> {
  const req = JSON.parse(String(g.request || '{}'));
  const amount = Number(g.amount);
  await creditGuest(amount, g.ref);
  if (g.service === 'log') {
    const uid = await ensureGuestUser();
    const before = Number((await queryRow<any>('SELECT COALESCE(MAX(id), 0) m FROM cf_orders WHERE user_id = ?', [uid]))?.m || 0);
    try {
      const o: any = await placeShopOrder(GUEST_USERNAME, { product: 'log', sku: req.sku, quantity: req.quantity });
      return { orderId: Number(o.id) };
    } catch (e) {
      // "under review" keeps the charge: the order exists and is followed like any other
      const review = await queryRow<any>(
        `SELECT id FROM cf_orders WHERE user_id = ? AND id > ? AND sku = ? AND status = 'review' ORDER BY id ASC LIMIT 1`,
        [uid, before, req.sku]
      );
      if (review) return { orderId: Number(review.id) };
      await uncreditGuest(amount); // never charged, or already refunded into the guest account
      throw e;
    }
  }
  try {
    const o: any = await placeCatalogOrder(GUEST_USERNAME, g.service, req, { guestEmail: g.email });
    return { orderId: Number(o.id) };
  } catch (e) {
    await uncreditGuest(amount);
    throw e;
  }
}

/** Paid → place the order once. Safe to call from the webhook and the return page at the same time. */
async function confirmPaid(g: any, paidAmount: any, currency: string, chargeId: string | null) {
  const claim = await execute(
    `UPDATE guest_orders SET status = 'paid', paid_at = NOW(), charge_id = ? WHERE id = ? AND status IN ('awaiting_payment', 'expired')`,
    [String(chargeId || '').slice(0, 100) || null, g.id]
  );
  if (!claim.affectedRows) return; // someone else got here first
  if (String(currency || 'NGN').toUpperCase() !== 'NGN' || toKobo(paidAmount) < toKobo(g.amount)) {
    await execute(`UPDATE guest_orders SET status = 'refund_due', error = ? WHERE id = ?`, [`Paid ${paidAmount} ${currency}: does not match`, g.id]);
    notify({ ...g, status: 'refund_due' }).catch(() => {});
    return;
  }
  try {
    const { orderId } = await placeFor(g);
    await execute(`UPDATE guest_orders SET status = 'fulfilled', order_id = ? WHERE id = ?`, [orderId, g.id]);
    notify({ ...g, status: 'fulfilled', order_id: orderId }).catch((e) => console.warn('[Guest checkout] email failed', e?.message));
  } catch (e: any) {
    const msg = e instanceof ShopError || e instanceof CatalogError ? e.message : 'The order could not be placed.';
    if (!(e instanceof ShopError || e instanceof CatalogError)) console.error('[Guest checkout] order failed', g.ref, e);
    await execute(`UPDATE guest_orders SET status = 'refund_due', error = ? WHERE id = ?`, [msg.slice(0, 255), g.id]);
    notify({ ...g, status: 'refund_due', error: msg }).catch(() => {});
  }
}

/** Ask Bachs whether this checkout was paid (return page) */
async function checkPayment(g: any) {
  if (g.status !== 'awaiting_payment' || !g.checkout_id) return;
  try {
    const chk = await getCheckoutSession(String(g.checkout_id));
    const paid = chk?.status === 'completed' && (chk?.payment_status === 'succeeded' || chk?.payment_status === 'paid' || chk?.charge?.status === 'succeeded');
    if (paid) {
      if (chk.reference && chk.reference !== g.ref) return;
      await confirmPaid(g, chk.amount, chk.currency || 'NGN', chk.charge?.id || chk.charge?.charge_id || null);
    } else if (chk?.status && chk.status !== 'open') {
      await execute(`UPDATE guest_orders SET status = 'expired' WHERE id = ? AND status = 'awaiting_payment'`, [g.id]);
    }
  } catch (e: any) {
    console.warn('[Guest checkout] payment check failed', g.ref, e?.message);
  }
}

/** Bachs webhook: returns true when the event belonged to a guest checkout */
export async function handleGuestPaymentEvent(d: any): Promise<boolean> {
  const reference = String(d?.reference || '');
  const checkoutId = String(d?.checkout_id || '');
  if (!reference.startsWith('GST_') && !checkoutId) return false;
  await ensureGuestTables();
  const g = await queryRow<any>(
    `SELECT * FROM guest_orders WHERE ${reference.startsWith('GST_') ? 'ref = ?' : 'checkout_id = ?'} LIMIT 1`,
    [reference.startsWith('GST_') ? reference : checkoutId]
  );
  if (!g) return false;
  await confirmPaid(g, d.amount, d.currency || 'NGN', d.charge_id || d.charge?.id || null);
  return true;
}

/* ------------------------------ what the buyer sees ------------------------------ */

type View = {
  ref: string;
  email: string;
  service: GuestService;
  serviceLabel: string;
  itemName: string;
  quantity: number;
  amount: number;
  createdAt: string;
  /** awaiting_payment | processing | pending | delivered | review | refund_due | refunded | expired */
  status: string;
  message: string;
  credentials: string[];
  details: { label: string; value: string }[];
  deliveredTo: string;
  orderRef: string | null;
};

async function underlying(g: any, refresh: boolean) {
  if (!g.order_id) return null;
  if (g.service === 'log') {
    try {
      return { kind: 'log' as const, o: await getOrderForUser(GUEST_USERNAME, Number(g.order_id), refresh) };
    } catch {
      return null;
    }
  }
  const row = await queryRow<any>('SELECT * FROM catalog_orders WHERE id = ?', [g.order_id]);
  return row ? { kind: 'catalog' as const, o: publicCatalogOrder(row) } : null;
}

function derive(g: any, u: Awaited<ReturnType<typeof underlying>>): { status: string; message: string } {
  const st: GuestStatus = g.status;
  if (st === 'awaiting_payment') return { status: 'awaiting_payment', message: 'We are waiting for your payment to be confirmed.' };
  if (st === 'expired') return { status: 'expired', message: 'This checkout was not paid and has expired. You have not been charged.' };
  if (st === 'refunded') return { status: 'refunded', message: `Your payment was refunded.${g.refund_note ? ` ${g.refund_note}` : ''}` };
  if (st === 'refund_due') return { status: 'refund_due', message: `We could not complete this order${g.error ? ` (${g.error})` : ''}. Your payment will be refunded; our team will contact you.` };
  if (st === 'paid' || !u) return { status: 'processing', message: 'Payment received. We are placing your order…' };
  if (u.kind === 'log') {
    const s = String(u.o.status);
    if (s === 'completed' || s === 'partial') return { status: 'delivered', message: 'Your account details are below. They were also sent to your email.' };
    if (s === 'review') return { status: 'review', message: 'We are confirming this order with our supplier. If it did not go through you will be refunded.' };
    if (s === 'refunded' || s === 'failed') return { status: 'refund_due', message: 'This order could not be filled. Your payment will be refunded; our team will contact you.' };
    return { status: 'processing', message: 'Your order is being delivered. This page updates by itself.' };
  }
  const s = String(u.o.status);
  if (s === 'completed') return { status: 'delivered', message: u.o.deliveredTo ? `Delivered to ${u.o.deliveredTo}. Check your inbox (and spam folder).` : 'Your order was delivered.' };
  if (s === 'cancelled') return { status: 'refund_due', message: 'This order was cancelled. Your payment will be refunded; our team will contact you.' };
  return { status: 'pending', message: `Pending: our team is preparing your ${g.service === 'flight' ? 'ticket' : 'eSIM'}. It will be emailed to ${g.email}.` };
}

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** The buyer's order page: needs the ref and the token from their link */
export async function getGuestOrderView(ref: string, token: string): Promise<View> {
  await ensureGuestTables();
  let g = await queryRow<any>('SELECT * FROM guest_orders WHERE ref = ? LIMIT 1', [String(ref).slice(0, 32)]);
  if (!g || !token || !sameToken(g.token, token)) throw new GuestError('Order not found. Check the link in your email.', 404);
  if (g.status === 'awaiting_payment') {
    await checkPayment(g);
    g = await queryRow<any>('SELECT * FROM guest_orders WHERE id = ?', [g.id]);
  }
  const u = await underlying(g, true);
  const { status, message } = derive(g, u);
  const details =
    u?.kind === 'catalog' && Array.isArray(u.o.details?.fields) ? u.o.details.fields.map((f: any) => ({ label: String(f.label), value: String(f.value) })) : [];
  return {
    ref: g.ref,
    email: g.email,
    service: g.service,
    serviceLabel: LABEL[g.service as GuestService],
    itemName: g.item_name,
    quantity: Number(g.quantity) || 1,
    amount: Number(g.amount),
    createdAt: new Date(g.created_at).toISOString(),
    status,
    message,
    credentials: u?.kind === 'log' ? (u.o as any).credentials || [] : [],
    details,
    deliveredTo: u?.kind === 'catalog' ? u.o.deliveredTo || '' : '',
    orderRef: u ? (u.o as any).ref : null,
  };
}

/* ------------------------------ emails ------------------------------ */

async function notify(g: any) {
  const link = orderLink(g.ref, g.token);
  const label = LABEL[g.service as GuestService];
  let subject: string;
  let lines: string[];
  if (g.status === 'refund_due') {
    subject = `We couldn’t complete your order ${g.ref}`;
    lines = [
      `We received your payment of ₦${Number(g.amount).toLocaleString('en-NG')} for ${g.item_name}, but we could not complete the order${g.error ? ` (${g.error})` : ''}.`,
      'Your payment will be refunded. Our team will contact you at this email address.',
      `Order page: ${link}`,
    ];
  } else if (g.service === 'log') {
    const u = await underlying(g, false);
    const creds: string[] = u?.kind === 'log' ? (u.o as any).credentials || [] : [];
    subject = `Your order ${g.ref}: ${g.item_name}`;
    lines = [
      `Thank you for your purchase of ${g.item_name}${Number(g.quantity) > 1 ? ` × ${g.quantity}` : ''} (₦${Number(g.amount).toLocaleString('en-NG')}).`,
      ...(creds.length
        ? ['Your login details:', ...creds.map((c, i) => `${i + 1}. ${c}`), 'Change the password and recovery email right after you log in.']
        : ['Your account details are being delivered. Open your order page to see them as soon as they arrive.']),
      `Order page: ${link}`,
    ];
  } else {
    subject = `We received your ${label.toLowerCase()} order ${g.ref}`;
    lines = [
      `Thank you! We received your payment of ₦${Number(g.amount).toLocaleString('en-NG')} for ${g.item_name}.`,
      `Your order is Pending while our team prepares it. Your ${g.service === 'flight' ? 'ticket (PDF)' : 'eSIM'} will be sent to this email address once it is approved.`,
      `Follow your order: ${link}`,
    ];
  }
  await sendMail({ to: g.email, recipientName: 'there', subject, type: 'messagetousers', data: { message: lines.join('\n\n').replace(/</g, '‹').replace(/>/g, '›') } });
}

/* ------------------------------ admin ------------------------------ */

export async function adminListGuestOrders(opts: { status?: string; search?: string; page?: number }) {
  await ensureGuestTables();
  const where: string[] = [];
  const args: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  } else {
    where.push(`status <> 'expired'`);
  }
  if (opts.search) {
    where.push('(ref LIKE ? OR email LIKE ? OR item_name LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = 25;
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) n FROM guest_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM guest_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const orders = await Promise.all(
    rows.map(async (g: any) => {
      const u = await underlying(g, false);
      const d = derive(g, u);
      return {
        id: Number(g.id),
        ref: g.ref,
        email: g.email,
        service: g.service,
        serviceLabel: LABEL[g.service as GuestService],
        itemName: g.item_name,
        quantity: Number(g.quantity),
        amount: Number(g.amount),
        paid: !!g.paid_at,
        paidAt: g.paid_at,
        chargeId: g.charge_id,
        status: d.status,
        rawStatus: g.status,
        error: g.error,
        refundNote: g.refund_note,
        orderRef: u ? (u.o as any).ref : null,
        createdAt: g.created_at,
      };
    })
  );
  const stats = await queryRow<any>(
    `SELECT COALESCE(SUM(paid_at IS NOT NULL), 0) paid, COALESCE(SUM(CASE WHEN paid_at IS NOT NULL THEN amount END), 0) revenue,
            COALESCE(SUM(status = 'refund_due'), 0) refundDue
       FROM guest_orders WHERE created_at > NOW() - INTERVAL 30 DAY`
  );
  return {
    orders,
    total,
    page,
    limit,
    stats: { paid: Number(stats?.paid || 0), revenue: Number(stats?.revenue || 0), refundDue: Number(stats?.refundDue || 0) },
  };
}

/** The admin refunded the buyer through the payment gateway: record it (and tidy the guest account) */
export async function adminMarkGuestRefunded(id: number, note: string) {
  await ensureGuestTables();
  const g = await queryRow<any>('SELECT * FROM guest_orders WHERE id = ?', [id]);
  if (!g) throw new GuestError('Order not found.', 404);
  if (!g.paid_at) throw new GuestError('This checkout was never paid.');
  if (g.status === 'refunded') throw new GuestError('Already marked as refunded.');
  const u = await underlying(g, false);
  const d = derive(g, u);
  if (d.status !== 'refund_due') throw new GuestError('Only orders that could not be completed are refunded here. Cancel the order first if needed.');
  // the order was placed and then refunded into the guest account: take that back out
  if (g.status === 'fulfilled' && u) {
    const back = u.kind === 'log' ? Number((u.o as any).refundAmount || 0) : Number((u.o as any).refundAmount || 0);
    if (back > 0) await uncreditGuest(back);
  }
  await execute(`UPDATE guest_orders SET status = 'refunded', refund_note = ? WHERE id = ?`, [String(note || '').slice(0, 255) || null, id]);
  sendMail({
    to: g.email,
    recipientName: 'there',
    subject: `Refund for your order ${g.ref}`,
    type: 'messagetousers',
    data: { message: `Your payment of ₦${Number(g.amount).toLocaleString('en-NG')} for ${g.item_name} has been refunded.${note ? `\n\n${note}` : ''}`.replace(/</g, '‹').replace(/>/g, '›') },
  }).catch(() => {});
  return 'Marked as refunded. The buyer was emailed.';
}
