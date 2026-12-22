import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { transcribe, VoiceError, MAX_AUDIO_BYTES } from '@/lib/voiceNotes';
import { GgError } from '@/lib/globalgle';

export const dynamic = 'force-dynamic';
export const maxDuration = 200;

/** POST /api/voice-notes/transcribe — multipart: audio (≤ 10 MB), language? → text */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const form = await req.formData();
    const f = form.get('audio');
    if (!f || typeof f !== 'object' || !('arrayBuffer' in f)) return errorResponse('Upload an audio file.', 400);
    const file = f as File;
    if (file.size > MAX_AUDIO_BYTES) return errorResponse('The audio must be smaller than 10 MB.', 400);
    const note = await transcribe(auth.session.username, { type: file.type || '', bytes: Buffer.from(await file.arrayBuffer()) }, String(form.get('language') || ''));
    return successResponse({ note }, 'Done.', 201);
  } catch (err: any) {
    if (err instanceof VoiceError || err instanceof GgError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[voice-notes transcribe]', err);
    return errorResponse('Could not transcribe the audio.', 500);
  }
}
