import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { asKind, listItems, listMyOrders, placeOrder, CatalogError } from '@/lib/giftsFlights';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ kind: string }> };

/** GET /api/catalog/gifts | /api/catalog/flights | /api/catalog/esim — what's on sale + the user's orders */
export async function GET(req: NextRequest, ctx: Ctx) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const kind = asKind((await ctx.params).kind);
    const [items, orders] = await Promise.all([listItems(kind), listMyOrders(auth.session.username, kind)]);
    return successResponse({ items, orders });
  } catch (err: any) {
    if (err instanceof CatalogError) return errorResponse(err.message, err.status);
    console.error('[catalog GET]', err);
    return errorResponse('Could not load this service.', 500);
  }
}

/** POST /api/catalog/gifts | /api/catalog/flights { itemId, quantity, details } — pay from the wallet */
export async function POST(req: NextRequest, ctx: Ctx) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const kind = asKind((await ctx.params).kind);
    const body = await req.json().catch(() => ({}));
    const order = await placeOrder(auth.session.username, kind, body);
    return successResponse(
      { order },
      kind === 'gift'
        ? 'Gift ordered. We’ll arrange delivery and keep you updated.'
        : kind === 'esim'
          ? 'eSIM ordered. It shows as Pending until our team approves it, then your eSIM is sent to your email.'
          : 'Flight ticket ordered. It shows as Pending until our team approves it, then your ticket (PDF) is sent to your email.',
      201
    );
  } catch (err: any) {
    if (err instanceof CatalogError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[catalog POST]', err);
    return errorResponse('Could not complete the order.', 500);
  }
}
