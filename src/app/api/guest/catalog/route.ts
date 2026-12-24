import { NextRequest } from 'next/server';
import { successResponse, errorResponse } from '@/lib/session';
import { listItems } from '@/lib/giftsFlights';

export const dynamic = 'force-dynamic';

/**
 * GET /api/guest/catalog?service=esim|flight|gift — the public catalogue (no login).
 * eSIM and flights can be bought as a guest; gifts are only shown (sending one needs an account).
 */
export async function GET(req: NextRequest) {
  const s = req.nextUrl.searchParams.get('service');
  const kind = s === 'flight' || s === 'flights' ? 'flight' : s === 'esim' ? 'esim' : s === 'gift' || s === 'gifts' ? 'gift' : null;
  if (!kind) return errorResponse('Unknown service.', 400);
  try {
    return successResponse({ items: await listItems(kind) });
  } catch (err) {
    console.error('[Guest catalog]', err);
    return successResponse({ items: [] });
  }
}
