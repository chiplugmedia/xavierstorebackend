import { NextRequest, NextResponse } from 'next/server';
import { verifyGgWebhook } from '@/lib/globalgle';
import { handleEsimEvent } from '@/lib/esim';
import { handleVerificationEvent } from '@/lib/verification';

export const dynamic = 'force-dynamic';

/** GET: lets an admin confirm the endpoint is reachable */
export async function GET() {
  return NextResponse.json({ status: 'active', service: 'Globalgle webhook', timestamp: new Date().toISOString() });
}

/**
 * POST /api/webhooks/globalgle — events from Globalgle (register it in the Globalgle dashboard).
 * X-Webhook-Signature: sha256=HMAC(whsec_secret, timestamp + "." + rawBody)
 */
export async function POST(req: NextRequest) {
  const raw = await req.text(); // raw bytes: needed for the signature
  if (!(await verifyGgWebhook(raw, req.headers))) {
    console.warn('[Globalgle webhook] rejected: bad signature, old timestamp or secret not set');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }
  let evt: any;
  try {
    evt = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const event = String(evt?.event || '');
  try {
    if (event.startsWith('esim.order.')) {
      const result = await handleEsimEvent(event, evt?.data || {}, raw);
      return NextResponse.json({ received: true, result });
    }
    if (event.startsWith('verification.')) {
      const result = await handleVerificationEvent(event, evt?.data || {}, raw);
      return NextResponse.json({ received: true, result });
    }
    return NextResponse.json({ received: true, ignored: event });
  } catch (err) {
    console.error('[Globalgle webhook] processing failed', event, err);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 }); // non-2xx → retried once
  }
}
