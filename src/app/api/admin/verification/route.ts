import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getGgPublicSettings, saveGgSettings, GgError } from '@/lib/globalgle';
import { adminListVerifications, adminResolveVerification, adminVerificationPackages, clearVerificationCache, VerifyError } from '@/lib/verification';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/verification?status=&search=&page= — Globalgle settings + applications */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const [settings, list] = await Promise.all([
      getGgPublicSettings(),
      adminListVerifications({ status: q.get('status') || undefined, search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }),
    ]);
    return successResponse({ settings, ...list });
  } catch (err: any) {
    console.error('[admin/verification GET]', err);
    return errorResponse(err?.message || 'Could not load verification.', 500);
  }
}

/**
 * POST /api/admin/verification
 *   { action: 'save', markups?: { verification }, enabled?: { verification } }
 *   { action: 'packages' }            → packages with cost and sell price
 *   { action: 'refund' | 'recheck', id }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'packages':
        return successResponse({ packages: await adminVerificationPackages() });
      case 'refund':
      case 'recheck':
        return successResponse({}, await adminResolveVerification(Number(body.id), body.action));
      case 'save': {
        // only this page's own settings: the key and ₦ rate are managed on Admin → Globalgle API
        const settings = await saveGgSettings({
          ...(body.markups?.verification !== undefined ? { markups: { verification: body.markups.verification } } : {}),
          ...(typeof body.enabled?.verification === 'boolean' ? { enabled: { verification: body.enabled.verification } } : {}),
        });
        clearVerificationCache();
        return successResponse({ settings }, 'Saved.');
      }
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof GgError || err instanceof VerifyError) return errorResponse(err.message, err.status >= 500 ? 502 : 400);
    console.error('[admin/verification POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
