import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getImeiCheck, EsimError } from '@/lib/esim';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';

/** GET /api/esim/imei-checks/:id — poll a phone check */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const { id } = await params;
    return successResponse({ check: await getImeiCheck(auth.session.username, Number(id)) });
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[eSIM imei check GET]', err);
    return errorResponse('Could not read the phone check.', 500);
  }
}
