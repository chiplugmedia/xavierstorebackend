import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { startImeiCheck, EsimError } from '@/lib/esim';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';

/** POST /api/esim/imei-checks { imei, planId } — check the phone can take this eSIM */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    return successResponse({ check: await startImeiCheck(auth.session.username, body) }, 'Checking your phone…', 201);
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[eSIM imei check]', err);
    return errorResponse('Could not check this phone.', 500);
  }
}
