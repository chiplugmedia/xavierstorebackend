import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { applyForVerification, listVerifications, VerifyError } from '@/lib/verification';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** GET /api/verification/applications — the user's applications (pending ones re-checked) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ applications: await listVerifications(auth.session.username) });
  } catch (err: any) {
    console.error('[verification applications GET]', err);
    return errorResponse('Could not load your applications.', 500);
  }
}

/** POST /api/verification/applications { packageId, durationId, info } — pay from the wallet and apply */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const application = await applyForVerification(auth.session.username, body);
    return successResponse({ application }, 'Application sent. We’ll update you here once it’s reviewed.', 201);
  } catch (err: any) {
    if (err instanceof VerifyError || err instanceof GgError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[verification applications POST]', err);
    return errorResponse('Could not send the application.', 500);
  }
}
