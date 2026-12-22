import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getGgPublicSettings, saveGgSettings, testGgConnection, GgError } from '@/lib/globalgle';
import { adminListEsimOrders, adminResolveEsim, adminEsimPlans, adminTravelPlans, clearEsimPlanCache, EsimError } from '@/lib/esim';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/esim?status=&search=&page= — Globalgle settings + eSIM orders */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const [settings, list] = await Promise.all([
      getGgPublicSettings(),
      adminListEsimOrders({ status: q.get('status') || undefined, search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }),
    ]);
    return successResponse({ settings, ...list });
  } catch (err: any) {
    console.error('[admin/esim GET]', err);
    return errorResponse(err?.message || 'Could not load eSIM.', 500);
  }
}

/**
 * POST /api/admin/esim
 *   { action: 'save', apiKey?, webhookSecret?, usdRate?, markups?: { esim }, enabled?: { esim }, clearApiKey? }
 *   { action: 'test' }               → GET /v1/plan
 *   { action: 'plans' }              → every Globalgle eSIM plan with cost and sell price
 *   { action: 'travelPlans', country?, page? } → travel eSIM plans with cost and sell price
 *   { action: 'refund' | 'recheck', id }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'test': {
        const t = await testGgConnection();
        const e = t.esim;
        const note = !e
          ? 'eSIM is not listed for this key.'
          : !e.inPlan
            ? 'eSIM is NOT included in your Globalgle plan.'
            : !e.keyHasScope
              ? 'This key is missing the eSIM scope.'
              : `eSIM is included${e.discountPct ? ` (${e.discountPct}% plan discount)` : ''}${e.available ? '' : ', but paused right now'}.`;
        const tr = t.travel ? (t.travel.inPlan ? ' Travel eSIM is included.' : ' Travel eSIM is NOT in your plan.') : '';
        return successResponse({ test: t }, `Connected to Globalgle${t.plan ? ` · plan ${t.plan}` : ''}. ${note}${tr}`);
      }
      case 'plans':
        return successResponse({ plans: await adminEsimPlans() });
      case 'travelPlans':
        return successResponse(await adminTravelPlans(body.country, body.page));
      case 'refund':
      case 'recheck': {
        const msg = await adminResolveEsim(Number(body.id), body.action);
        return successResponse({}, msg);
      }
      default: {
        const settings = await saveGgSettings(body);
        clearEsimPlanCache();
        return successResponse({ settings }, 'Saved.');
      }
    }
  } catch (err: any) {
    if (err instanceof GgError || err instanceof EsimError) return errorResponse(err.message, err.status >= 500 ? 502 : 400);
    console.error('[admin/esim POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
