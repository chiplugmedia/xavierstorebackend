import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { buyStoreAccount, listMyStoreOrders, listStoreProducts, StoreError } from '@/lib/storeAccounts';

export const dynamic = 'force-dynamic';

/** GET /api/store-accounts — accounts the admin stocks (with how many are left) + the user's purchases */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const [products, orders] = await Promise.all([listStoreProducts(), listMyStoreOrders(auth.session.username)]);
    return successResponse({ products, orders });
  } catch (err: any) {
    if (err instanceof StoreError) return errorResponse(err.message, err.status);
    console.error('[store-accounts GET]', err);
    return errorResponse('Could not load the accounts.', 500);
  }
}

/** POST /api/store-accounts { productId, quantity } — pay from the wallet; the accounts are delivered at once */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const order = await buyStoreAccount(auth.session.username, body);
    return successResponse({ order }, 'Purchase complete. Your account details are below.', 201);
  } catch (err: any) {
    if (err instanceof StoreError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[store-accounts POST]', err);
    return errorResponse('Could not complete the purchase.', 500);
  }
}
