import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { reviewVoiceNote, VoiceError } from '@/lib/voiceNotes';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';

/** POST /api/voice-notes/:id { action: 'review', stars, comment? } — rate the voice (free) */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    if (body.action !== 'review') return errorResponse('Unknown action.', 400);
    return successResponse({ note: await reviewVoiceNote(auth.session.username, Number(id), body) }, 'Thanks for the rating.');
  } catch (err: any) {
    if (err instanceof VoiceError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[voice-note review]', err);
    return errorResponse('Could not send the rating.', 500);
  }
}
