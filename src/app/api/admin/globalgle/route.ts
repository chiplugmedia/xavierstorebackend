import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getGgPublicSettings, saveGgSettings, testGgConnection, GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/globalgle — the shared Globalgle connection (used by Account Verification and Voice Notes) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ settings: await getGgPublicSettings() });
  } catch (err: any) {
    console.error('[admin/globalgle GET]', err);
    return errorResponse(err?.message || 'Could not load the Globalgle settings.', 500);
  }
}

/**
 * POST /api/admin/globalgle
 *   { action: 'save', apiKey?, webhookSecret?, usdRate?, clearApiKey? }
 *   { action: 'test' }  → GET /v1/plan
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action === 'test') {
      const t = await testGgConnection();
      const part = (name: string, x: any) =>
        !x ? `${name} is not listed for this key.` : !x.inPlan ? `${name} is NOT in your plan.` : !x.keyHasScope ? `This key is missing the ${name} scope.` : `${name} is included${x.available ? '' : ', but paused right now'}.`;
      return successResponse(
        { test: t },
        `Connected to Globalgle${t.plan ? ` · plan ${t.plan}` : ''}. ${part('Account Verification', t.verification)} ${part('Voice Notes', t.voice)}`
      );
    }
    if (body.action !== 'save') return errorResponse('Unknown action.', 400);
    // connection only: each service keeps its own markup and on/off on its page
    const settings = await saveGgSettings({
      apiKey: body.apiKey,
      webhookSecret: body.webhookSecret,
      usdRate: body.usdRate,
      clearApiKey: body.clearApiKey === true,
    });
    return successResponse({ settings }, 'Saved.');
  } catch (err: any) {
    if (err instanceof GgError) return errorResponse(err.message, err.status >= 500 ? 502 : 400);
    console.error('[admin/globalgle POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
