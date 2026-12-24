import { NextRequest } from 'next/server';
import { successResponse, errorResponse } from '@/lib/session';
import { startGuestCheckout, GuestError } from '@/lib/guestCheckout';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/guest/checkout — buy without an account (email only, paid by card)
 *   { service: 'esim' | 'flight', email, itemId, quantity, details }
 *   { service: 'log', email, sku, quantity }
 * → { checkoutUrl, ref, token, orderUrl }
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const ip = (req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '').split(',')[0].trim() || 'unknown';
    const out = await startGuestCheckout(body, ip);
    return successResponse(out, 'Redirecting you to the secure payment page…', 201);
  } catch (err: any) {
    if (err instanceof GuestError) return errorResponse(err.message, err.status);
    console.error('[Guest checkout]', err);
    return errorResponse('Could not start the payment. Please try again.', 500);
  }
}
