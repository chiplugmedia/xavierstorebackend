import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { listTravelPlans, buyTravelEsim, EsimError } from '@/lib/esim';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** GET /api/esim/travel?country=FR&page=1 — travel data eSIM plans, priced in naira */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    return successResponse(await listTravelPlans(q.get('country'), q.get('page')));
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[travel eSIM plans]', err);
    return errorResponse('Could not load travel eSIM plans.', 500);
  }
}

/** POST /api/esim/travel { code, country, page } — buy from the wallet; delivered at once */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const order = await buyTravelEsim(auth.session.username, body);
    return successResponse({ order }, order.status === 'delivered' ? 'Your travel eSIM is ready.' : 'Travel eSIM ordered. It will be ready shortly.', 201);
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[travel eSIM POST]', err);
    return errorResponse('Could not complete the order.', 500);
  }
}
