import { successResponse } from '@/lib/session';
import { listVerificationPackages } from '@/lib/verification';

export const dynamic = 'force-dynamic';

/** GET /api/public/verification — verification packages and naira prices for the public Services page (no login) */
export async function GET() {
  try {
    const r = await listVerificationPackages();
    // the form fields are only needed when applying (in the dashboard)
    return successResponse({ enabled: r.enabled, packages: r.packages.map((p: any) => ({ id: p.id, name: p.name, durations: p.durations })) });
  } catch (err) {
    console.error('[public verification]', err);
    return successResponse({ enabled: false, packages: [] });
  }
}
