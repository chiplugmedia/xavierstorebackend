import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { buyNumber, listOrders, FsError } from '@/lib/fivesim';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/numbers/orders — the user's numbers (open ones are brought up to date) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ orders: await listOrders(auth.session.username, Number(req.nextUrl.searchParams.get('limit')) || 30) });
  } catch (err: any) {
    if (err instanceof FsError) return errorResponse(err.message, err.status);
    console.error('[numbers GET]', err);
    return errorResponse('Could not load your numbers.', 500);
  }
}

/** POST /api/numbers/orders { service, country } — buy one number from the wallet */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const order = await buyNumber(auth.session.username, body);
    return successResponse({ order }, 'Your number is ready. Use it now and the code will appear here.', 201);
  } catch (err: any) {
    if (err instanceof FsError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[numbers POST]', err);
    return errorResponse('Could not get a number. You have not been charged.', 500);
  }
}
