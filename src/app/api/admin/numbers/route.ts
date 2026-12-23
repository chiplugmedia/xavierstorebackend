import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getFsPublicSettings, saveFsSettings, testConnection, adminListOrders, adminResolve, FsError } from '@/lib/fivesim';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/numbers?status=&search=&page= — 5sim settings + number orders */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const [settings, list] = await Promise.all([
      getFsPublicSettings(),
      adminListOrders({ status: q.get('status') || undefined, search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }),
    ]);
    return successResponse({ settings, ...list });
  } catch (err: any) {
    console.error('[admin/numbers GET]', err);
    return errorResponse(err?.message || 'Could not load numbers.', 500);
  }
}

/**
 * POST /api/admin/numbers
 *   { action: 'save', apiKey?, clearApiKey?, usdRate?, markup?, enabled? }
 *   { action: 'test' }                → 5sim balance
 *   { action: 'refund' | 'recheck', id }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'save':
        return successResponse({ settings: await saveFsSettings(body) }, 'Saved.');
      case 'test': {
        const t = await testConnection();
        return successResponse(t, `Connected. 5sim balance: $${t.balance.toFixed(2)}${t.frozen ? ` ($${t.frozen.toFixed(2)} on hold)` : ''}.`);
      }
      case 'refund':
      case 'recheck':
        return successResponse({}, await adminResolve(Number(body.id) || 0, body.action));
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof FsError) return errorResponse(err.message, err.status);
    console.error('[admin/numbers POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
