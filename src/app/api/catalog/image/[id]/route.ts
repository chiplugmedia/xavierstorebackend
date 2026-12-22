import { NextRequest, NextResponse } from 'next/server';
import { getItemImage } from '@/lib/giftsFlights';

export const dynamic = 'force-dynamic';

/** GET /api/catalog/image/:id — a gift photo uploaded by an admin (public, so <img> can load it) */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const id = Math.floor(Number((await params).id)) || 0;
    const img = id > 0 ? await getItemImage(id) : null;
    if (!img) return new NextResponse('Not found', { status: 404 });
    return new NextResponse(new Uint8Array(img.data), {
      headers: {
        'Content-Type': img.mime,
        // the URL carries ?v=<version>, so a changed photo gets a new URL
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error('[catalog image]', err);
    return new NextResponse('Error', { status: 500 });
  }
}
