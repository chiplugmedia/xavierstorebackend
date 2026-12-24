import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { asKind, adminList, adminSaveItem, adminDeleteItem, adminUpdateOrder, adminApproveOrder, adminAddSamples, CatalogError } from '@/lib/giftsFlights';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/gifts-flights?kind=gift|flight&status=&search=&page= — catalogue + orders */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const kind = asKind(q.get('kind'));
    return successResponse(await adminList(kind, { status: q.get('status') || undefined, search: q.get('search') || undefined, page: Number(q.get('page')) || 1 }));
  } catch (err: any) {
    if (err instanceof CatalogError) return errorResponse(err.message, err.status);
    console.error('[admin/gifts-flights GET]', err);
    return errorResponse('Could not load orders.', 500);
  }
}

/**
 * POST /api/admin/gifts-flights
 *   { kind, action: 'saveItem', item: {...} }      add or edit (with item.id)
 *   { kind, action: 'deleteItem', id }
 *   { kind, action: 'order', id, status, note? }    cancelled → refund
 *   { kind, action: 'approve', id, to, subject, message, pdf?, pdfName? }  eSIM / flight: email the buyer, then completed
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const kind = asKind(body.kind);
    switch (body.action) {
      case 'saveItem': {
        const id = await adminSaveItem(kind, body.item || {});
        return successResponse({ id }, body.item?.id ? 'Saved.' : 'Added.');
      }
      case 'deleteItem':
        await adminDeleteItem(kind, Number(body.id) || 0);
        return successResponse({}, 'Removed.');
      case 'order':
        return successResponse({}, await adminUpdateOrder(kind, Number(body.id) || 0, body));
      case 'samples':
        return successResponse({}, await adminAddSamples(kind));
      case 'approve':
        return successResponse({}, await adminApproveOrder(kind, Number(body.id) || 0, body));
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof CatalogError) return errorResponse(err.message, err.status);
    console.error('[admin/gifts-flights POST]', err);
    return errorResponse('Could not save.', 500);
  }
}
