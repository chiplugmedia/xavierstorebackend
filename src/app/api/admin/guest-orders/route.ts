import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { adminListGuestOrders, adminMarkGuestRefunded, GuestError } from '@/lib/guestCheckout';

export const dynamic = 'force-dynamic';

/** GET /api/admin/guest-orders?status=&search=&page= — purchases made without an account */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    return successResponse(await adminListGuestOrders({ status: q.get('status') || undefined, search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }));
  } catch (err: any) {
    console.error('[admin/guest-orders GET]', err);
    return errorResponse(err?.message || 'Could not load guest orders.', 500);
  }
}

/** POST /api/admin/guest-orders { action: 'refunded', id, note? } — you refunded the buyer through the gateway */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action !== 'refunded') return errorResponse('Unknown action.', 400);
    return successResponse({}, await adminMarkGuestRefunded(Number(body.id) || 0, String(body.note || '')));
  } catch (err: any) {
    if (err instanceof GuestError) return errorResponse(err.message, err.status);
    console.error('[admin/guest-orders POST]', err);
    return errorResponse(err?.message || 'Could not update.', 500);
  }
}
