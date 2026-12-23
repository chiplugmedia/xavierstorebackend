import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getOrder, cancelOrder, FsError } from '@/lib/fivesim';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/numbers/orders/:id — one number; checks 5sim for the SMS code */
export async function GET(req: NextRequest, { params }: Ctx) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ order: await getOrder(auth.session.username, Number((await params).id) || 0) });
  } catch (err: any) {
    if (err instanceof FsError) return errorResponse(err.message, err.status);
    console.error('[numbers order GET]', err);
    return errorResponse('Could not load this number.', 500);
  }
}

/** POST /api/numbers/orders/:id { action: 'cancel' } — cancel before a code arrives (refund) */
export async function POST(req: NextRequest, { params }: Ctx) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action !== 'cancel') return errorResponse('Unknown action.', 400);
    const order = await cancelOrder(auth.session.username, Number((await params).id) || 0);
    return successResponse({ order }, order.status === 'refunded' ? 'Cancelled. The money is back in your wallet.' : 'A code arrived, so the number was kept.');
  } catch (err: any) {
    if (err instanceof FsError) return errorResponse(err.message, err.status);
    console.error('[numbers order POST]', err);
    return errorResponse('Could not cancel this number.', 500);
  }
}
