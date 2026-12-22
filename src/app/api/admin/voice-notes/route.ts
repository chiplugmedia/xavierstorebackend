import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getGgPublicSettings, saveGgSettings, GgError } from '@/lib/globalgle';
import { adminListVoiceNotes, adminRefundVoiceNote, adminVoiceCatalog, clearVoiceCache, VoiceError } from '@/lib/voiceNotes';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/voice-notes?status=&search=&page= — settings + notes */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const [settings, list] = await Promise.all([
      getGgPublicSettings(),
      adminListVoiceNotes({ status: q.get('status') || undefined, search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }),
    ]);
    return successResponse({ settings, ...list });
  } catch (err: any) {
    console.error('[admin/voice-notes GET]', err);
    return errorResponse(err?.message || 'Could not load voice notes.', 500);
  }
}

/**
 * POST /api/admin/voice-notes
 *   { action: 'save', markups?: { voice }, enabled?: { voice }, voiceMinNaira? }
 *   { action: 'catalog' }   → Globalgle pricing, voices and example prices
 *   { action: 'refund', id }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'catalog':
        return successResponse({ catalog: await adminVoiceCatalog() });
      case 'refund':
        return successResponse({}, await adminRefundVoiceNote(Number(body.id)));
      case 'save': {
        const settings = await saveGgSettings({
          ...(body.markups?.voice !== undefined ? { markups: { voice: body.markups.voice } } : {}),
          ...(typeof body.enabled?.voice === 'boolean' ? { enabled: { voice: body.enabled.voice } } : {}),
          ...(body.voiceMinNaira !== undefined ? { voiceMinNaira: body.voiceMinNaira } : {}),
        });
        clearVoiceCache();
        return successResponse({ settings }, 'Saved.');
      }
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof GgError || err instanceof VoiceError) return errorResponse(err.message, err.status >= 500 ? 502 : 400);
    console.error('[admin/voice-notes POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
