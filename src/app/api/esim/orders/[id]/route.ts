import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getEsimOrder, renewEsim, reissueEsim, quotePlanChange, changeEsimPlan, cancelPlanChange, travelUsage, EsimError } from '@/lib/esim';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** GET /api/esim/orders/:id — one eSIM (re-checks the provider while it is processing) */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const { id } = await params;
    return successResponse({ order: await getEsimOrder(auth.session.username, Number(id)) });
  } catch (err: any) {
    if (err instanceof EsimError) return errorResponse(err.message, err.status);
    console.error('[eSIM order GET]', err);
    return errorResponse('Could not load this eSIM.', 500);
  }
}

/**
 * POST /api/esim/orders/:id — actions on one of the user's eSIMs (prices always set on the server)
 *   { action: 'renew', durationId }
 *   { action: 'reissue', imeiCheckId }                 new QR for a checked phone
 *   { action: 'quote', planId, durationId }            price a plan change
 *   { action: 'change', planId, durationId, price }    price = the quoted naira amount the user saw
 *   { action: 'cancel' }                               :id = a booked plan change → refund
 *   { action: 'usage' }                                travel eSIM data left
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  const u = auth.session.username;
  try {
    const { id } = await params;
    const n = Number(id);
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'renew':
        return successResponse({ order: await renewEsim(u, n, body) }, 'eSIM renewed.');
      case 'reissue': {
        const order = await reissueEsim(u, n, body);
        return successResponse({ order }, order.status === 'delivered' ? 'Your new QR code is ready.' : 'New QR code ordered. It will be ready shortly.');
      }
      case 'quote':
        return successResponse({ quote: await quotePlanChange(u, n, body) });
      case 'change': {
        const order = await changeEsimPlan(u, n, body);
        return successResponse({ order }, order.status === 'booked' ? 'Plan change booked.' : 'Plan changed.');
      }
      case 'cancel':
        return successResponse({ order: await cancelPlanChange(u, n) }, 'Plan change cancelled and refunded to your wallet.');
      case 'usage':
        return successResponse({ order: await travelUsage(u, n) });
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[eSIM order POST]', err);
    return errorResponse('Could not complete this request.', 500);
  }
}
