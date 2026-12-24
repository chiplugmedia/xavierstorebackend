import crypto from 'crypto';
import { queryRow, execute } from '@/lib/db';
import { hashPassword } from '@/lib/auth';

/**
 * Guest checkout runs every guest purchase through one internal account, so the normal order code
 * (stock checks, provider calls, refunds, admin tools) works unchanged. The account cannot log in
 * (status 'block', random password) and is never shown to customers; each guest order is tied to the
 * buyer's email in guest_orders.
 */
export const GUEST_USERNAME = 'guest_checkout';

export async function ensureGuestUser(): Promise<number> {
  const have = await queryRow<any>('SELECT id FROM users WHERE username = ? LIMIT 1', [GUEST_USERNAME]);
  if (have) return Number(have.id);
  const now = new Date();
  const pw = await hashPassword(crypto.randomBytes(32).toString('hex'));
  const insert = (blank: null | '') =>
    execute(
      `INSERT INTO users (code, firstname, lastname, username, email, phone, gender, countryname, password, is_verified, role, status, date, time)
       VALUES (?, 'Guest', 'Checkout', ?, ?, ?, ?, 'Nigeria', ?, 1, 'user', 'block', ?, ?)`,
      [
        crypto.randomBytes(3).toString('hex').toUpperCase(),
        GUEST_USERNAME,
        'guest-checkout@xavierstoree.invalid',
        blank,
        blank,
        pw,
        now.toISOString().slice(0, 19).replace('T', ' '),
        now.toTimeString().slice(0, 8),
      ]
    );
  try {
    await insert(null);
  } catch (e: any) {
    if (e?.code === 'ER_DUP_ENTRY') {
      const again = await queryRow<any>('SELECT id FROM users WHERE username = ? LIMIT 1', [GUEST_USERNAME]);
      if (again) return Number(again.id);
    }
    if (e?.code !== 'ER_BAD_NULL_ERROR') throw e;
    await insert('');
  }
  const row = await queryRow<any>('SELECT id FROM users WHERE username = ? LIMIT 1', [GUEST_USERNAME]);
  return Number(row?.id);
}
