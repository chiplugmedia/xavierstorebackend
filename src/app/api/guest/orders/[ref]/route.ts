import { NextRequest } from 'next/server';
import { successResponse, errorResponse } from '@/lib/session';
import { getGuestOrderView, GuestError } from '@/lib/guestCheckout';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/guest/orders/:ref?t=<token> — the guest's order (the token comes from their link / email) */
export async function GET(req: NextRequest, { params }: { params: Promise<{ ref: string }> }) {
  try {
    const { ref } = await params;
    const order = await getGuestOrderView(ref, req.nextUrl.searchParams.get('t') || '');
    return successResponse({ order });
  } catch (err: any) {
    if (err instanceof GuestError) return errorResponse(err.message, err.status);
    console.error('[Guest order]', err);
    return errorResponse('Could not load this order.', 500);
  }
}
