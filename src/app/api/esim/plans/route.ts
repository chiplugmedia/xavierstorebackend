import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { listEsimPlans, EsimError } from '@/lib/esim';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';

/** GET /api/esim/plans — plans the user can buy, priced in naira */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse(await listEsimPlans());
  } catch (err: any) {
    if (err instanceof EsimError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[eSIM plans]', err);
    return errorResponse('Could not load eSIM plans.', 500);
  }
}
