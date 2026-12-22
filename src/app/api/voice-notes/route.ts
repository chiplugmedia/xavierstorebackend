import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { voiceCatalog, listVoiceNotes, createVoiceNote, VoiceError } from '@/lib/voiceNotes';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 150;

/** GET /api/voice-notes — voices, pricing for the live estimate, and the user's notes */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const [catalog, notes] = await Promise.all([voiceCatalog(), listVoiceNotes(auth.session.username)]);
    return successResponse({ ...catalog, notes });
  } catch (err: any) {
    if (err instanceof VoiceError || err instanceof GgError) return errorResponse(err.message, err.status);
    console.error('[voice-notes GET]', err);
    return errorResponse('Could not load voice notes.', 500);
  }
}

/** POST /api/voice-notes { text, voiceId, language?, price } — make a voice note, paid from the wallet */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const note = await createVoiceNote(auth.session.username, body);
    return successResponse({ note }, 'Your voice note is ready.', 201);
  } catch (err: any) {
    if (err instanceof VoiceError || err instanceof GgError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[voice-notes POST]', err);
    return errorResponse('Could not make the voice note.', 500);
  }
}
