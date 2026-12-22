import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { buyEsim, listEsimOrders, EsimError } from '@/lib/esim';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** GET /api/esim/orders — the user's eSIMs */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ orders: await listEsimOrders(auth.session.username, Number(req.nextUrl.searchParams.get('limit')) || 30) });
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[eSIM orders GET]', err);
    return errorResponse('Could not load your eSIMs.', 500);
  }
}

/** POST /api/esim/orders { planId, durationId, imeiCheckId } — buy from the wallet (price set on the server) */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const order = await buyEsim(auth.session.username, body);
    return successResponse({ order }, order.status === 'delivered' ? 'Your eSIM is ready.' : 'eSIM ordered. It will be ready shortly.', 201);
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[eSIM orders POST]', err);
    return errorResponse('Could not complete the order.', 500);
  }
}
