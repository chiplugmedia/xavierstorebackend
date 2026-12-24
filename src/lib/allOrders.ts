import { ensureCodedfoneTables } from '@/lib/codedfone/schema';
import { ensureVtuTables } from '@/lib/vtu';
import { query } from '@/lib/db';

/**
 * Every purchase on the site in one shape, for analytics:
 * CodedFone shop orders (product smm | log | number) + bill payments (product 'vtu').
 * Text columns are forced to one collation so the UNION never fails on mixed table collations.
 */
const T = (col: string) => `CONVERT(${col} USING utf8mb4) COLLATE utf8mb4_unicode_ci`;

export const ALL_ORDERS = `(
  SELECT id, user_id, ${T('product')} AS product, ${T('item_name')} AS item_name, charge, cost, refunded, refund_amount, ${T('status')} AS status, created_at FROM cf_orders
  UNION ALL
  SELECT id, user_id, ${T("'vtu'")} AS product, ${T('item_name')} AS item_name, charge, cost, refunded, refund_amount, ${T('status')} AS status, created_at FROM vtu_orders
)`;

export async function ensureAllOrderTables() {
  await ensureCodedfoneTables();
  await ensureVtuTables();
}

/* ------------------------------------------------------------------ */
/* Every service, for the user's Analytics page                        */
/* ------------------------------------------------------------------ */

/** product keys shown on the user Analytics page */
export const ACTIVITY_PRODUCTS = ['smm', 'log', 'number', 'vtu', 'esim', 'flight', 'gift', 'verify', 'voice'] as const;
export type ActivityProduct = (typeof ACTIVITY_PRODUCTS)[number];

const inList = (col: string, xs: string[]) => `(${T(col)} IN (${xs.map((x) => `'${x}'`).join(',')}))`;

// same 'still open' statuses the shop and bill payments use
const OPEN = ['processing', 'waiting', 'pending', 'in_progress', 'review'];

/** Each source: its table, how it maps to a product key, and which statuses still need work */
const SOURCES: { table: string; sql: string }[] = [
  {
    table: 'cf_orders',
    sql: `SELECT user_id, ${T('product')} AS product, charge, refunded, refund_amount, ${inList('status', OPEN)} AS is_open, created_at FROM cf_orders`,
  },
  {
    table: 'vtu_orders',
    sql: `SELECT user_id, ${T("'vtu'")} AS product, charge, refunded, refund_amount, ${inList('status', OPEN)} AS is_open, created_at FROM vtu_orders`,
  },
  {
    // Buy Number through 5sim counts as a number purchase
    table: 'fs_orders',
    sql: `SELECT user_id, ${T("'number'")} AS product, charge, refunded, refund_amount, ${inList('status', ['processing', 'waiting', 'review'])} AS is_open, created_at FROM fs_orders`,
  },
  {
    table: 'catalog_orders',
    sql: `SELECT user_id, ${T('kind')} AS product, charge, refunded, refund_amount, ${inList('status', ['pending', 'processing'])} AS is_open, created_at FROM catalog_orders`,
  },
  {
    table: 'verification_orders',
    sql: `SELECT user_id, ${T("'verify'")} AS product, charge, refunded, refund_amount, ${inList('status', ['processing', 'pending', 'review'])} AS is_open, created_at FROM verification_orders`,
  },
  {
    table: 'voice_notes',
    sql: `SELECT user_id, ${T("'voice'")} AS product, charge, refunded, refund_amount, ${inList('status', ['processing', 'review'])} AS is_open, created_at FROM voice_notes`,
  },
];

/**
 * A UNION of every service's orders that exist in this database (a table appears the first time its
 * service is used), as (user_id, product, charge, refunded, refund_amount, is_open, created_at).
 */
export async function userActivitySql(): Promise<string> {
  await ensureAllOrderTables();
  const rows = await query<any>(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${SOURCES.map(() => '?').join(',')})`,
    SOURCES.map((s) => s.table)
  );
  const have = new Set(rows.map((r: any) => String(r.t)));
  const parts = SOURCES.filter((s) => have.has(s.table)).map((s) => s.sql);
  return `(${parts.join('\n  UNION ALL\n  ')})`;
}
