import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, errorResponse } from '@/lib/session';
import { voiceAudio, voiceRef, VoiceError } from '@/lib/voiceNotes';

export const dynamic = 'force-dynamic';

/** GET /api/voice-notes/:id/audio?format=mp3|ogg[&download=1] — the user's own audio */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const { id } = await params;
    const format = req.nextUrl.searchParams.get('format') === 'ogg' ? 'ogg' : 'mp3';
    const buf = await voiceAudio(auth.session.username, Number(id), format);
    const headers: Record<string, string> = {
      'Content-Type': format === 'ogg' ? 'audio/ogg' : 'audio/mpeg',
      'Content-Length': String(buf.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (req.nextUrl.searchParams.get('download')) headers['Content-Disposition'] = `attachment; filename="${voiceRef(Number(id))}.${format}"`;
    return new NextResponse(new Uint8Array(buf), { status: 200, headers });
  } catch (err: any) {
    if (err instanceof VoiceError) return errorResponse(err.message, err.status);
    console.error('[voice-note audio]', err);
    return errorResponse('Could not load the audio.', 500);
  }
}
