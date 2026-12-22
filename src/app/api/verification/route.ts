import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { listVerificationPackages, VerifyError } from '@/lib/verification';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';

/** GET /api/verification — verification packages, priced in naira */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse(await listVerificationPackages());
  } catch (err: any) {
    if (err instanceof VerifyError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[verification packages]', err);
    return errorResponse('Could not load verification packages.', 500);
  }
}
