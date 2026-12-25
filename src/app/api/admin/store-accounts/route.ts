import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import {
  adminAddStock,
  adminDeleteStock,
  adminDeleteStoreProduct,
  adminListStock,
  adminRefundStoreOrder,
  adminSaveManyStoreProducts,
  adminSaveStoreProduct,
  adminStoreOverview,
  StoreError,
} from '@/lib/storeAccounts';

export const dynamic = 'force-dynamic';

/** GET /api/admin/store-accounts?search=&page= — products, stock counts and orders; ?stock=<productId> — unsold accounts of one product */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const stockOf = Number(q.get('stock')) || 0;
    if (stockOf) return successResponse({ stock: await adminListStock(stockOf) });
    return successResponse(await adminStoreOverview({ search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }));
  } catch (err: any) {
    if (err instanceof StoreError) return errorResponse(err.message, err.status);
    console.error('[admin/store-accounts GET]', err);
    return errorResponse(err?.message || 'Could not load store accounts.', 500);
  }
}

/**
 * POST /api/admin/store-accounts
 *  { action: 'save', id?, platform, name, category, description, price, active, sort }
 *  { action: 'saveMany', products: [{ platform, name, category, description, price, active, sort, accounts?, mode? }] }
 *  { action: 'delete', id }
 *  { action: 'addStock', productId, text, mode: 'line' | 'block' }
 *  { action: 'deleteStock', productId, ids: number[] }
 *  { action: 'refund', id, note? }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const b = await req.json().catch(() => ({}));
    switch (b.action) {
      case 'save':
        return successResponse({ id: await adminSaveStoreProduct(b) }, b.id ? 'Product updated.' : 'Product added. Now add accounts to its stock.');
      case 'saveMany': {
        const r = await adminSaveManyStoreProducts(b.products);
        return successResponse(
          r,
          `${r.products} product${r.products === 1 ? '' : 's'} added${r.accounts ? ` with ${r.accounts} account${r.accounts === 1 ? '' : 's'} in stock` : ''}${r.skipped ? ` (${r.skipped} duplicate account${r.skipped === 1 ? '' : 's'} skipped)` : ''}.`
        );
      }
      case 'delete':
        return successResponse({}, await adminDeleteStoreProduct(Number(b.id) || 0));
      case 'addStock': {
        const r = await adminAddStock(Number(b.productId) || 0, String(b.text || ''), b.mode === 'block' ? 'block' : 'line');
        return successResponse(r, `${r.added} account${r.added === 1 ? '' : 's'} added${r.skipped ? `, ${r.skipped} skipped (already in stock)` : ''}.`);
      }
      case 'deleteStock': {
        const n = await adminDeleteStock(Number(b.productId) || 0, Array.isArray(b.ids) ? b.ids : []);
        return successResponse({ removed: n }, `${n} account${n === 1 ? '' : 's'} removed.`);
      }
      case 'refund':
        return successResponse({}, await adminRefundStoreOrder(Number(b.id) || 0, String(b.note || '')));
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof StoreError) return errorResponse(err.message, err.status);
    console.error('[admin/store-accounts POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
