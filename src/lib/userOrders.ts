import { listOrders as listFsOrders } from '@/lib/fivesim';
import { listMyOrders as listCatalogOrders } from '@/lib/giftsFlights';
import { listVerifications } from '@/lib/verification';
import { listVoiceNotes } from '@/lib/voiceNotes';
import { listMyStoreOrders } from '@/lib/storeAccounts';

/* ------------------------------------------------------------------ */
/* Orders from every other service, in the same shape as shop orders,  */
/* so My Orders can list everything together:                          */
/*   fsnum (5sim numbers) · esim · flight · gift · verify · voice ·    */
/*   store (accounts the admin stocks)                                 */
/* ------------------------------------------------------------------ */

export type ExtraProduct = 'fsnum' | 'esim' | 'flight' | 'gift' | 'verify' | 'voice' | 'store';
export const EXTRA_PRODUCTS: ExtraProduct[] = ['fsnum', 'esim', 'flight', 'gift', 'verify', 'voice', 'store'];

type Row = { label: string; value: string };

const base = (o: {
  id: number;
  ref: string;
  product: ExtraProduct;
  title: string;
  amount: number;
  refundAmount?: number;
  refunded?: boolean;
  status: string;
  createdAt: any;
}) => ({
  id: o.id,
  ref: o.ref,
  product: o.product,
  title: o.title,
  service: null as string | null,
  quantity: 1,
  link: null as string | null,
  phone: null as string | null,
  code: null as string | null,
  credentials: [] as string[],
  startCount: null,
  remains: null,
  delivered: null,
  amount: Number(o.amount) || 0,
  refundAmount: Number(o.refundAmount) || 0,
  refunded: !!o.refunded,
  status: o.status,
  createdAt: new Date(o.createdAt).toISOString(),
  expiresAt: null as string | null,
  // shown in the order details
  details: [] as Row[],
  note: '' as string,
  deliveredTo: '' as string,
});

/** catalog status → the shared status words */
const catalogStatus = (s: string, refunded: boolean) => (s === 'cancelled' ? (refunded ? 'refunded' : 'cancelled') : s);
const verifyStatus = (s: string) => (s === 'active' || s === 'expired' ? 'completed' : s === 'rejected' ? 'refunded' : s);
const voiceStatus = (s: string) => (s === 'ready' ? 'completed' : s);

async function fsnum(username: string) {
  return (await listFsOrders(username, 100)).map((o: any) => ({
    ...base({ id: o.id, ref: o.ref, product: 'fsnum', title: o.title, amount: o.amount, refunded: o.status === 'refunded', refundAmount: o.status === 'refunded' ? o.amount : 0, status: o.status, createdAt: o.createdAt }),
    phone: o.phone,
    code: o.code,
    expiresAt: o.expiresAt,
  }));
}

async function catalog(username: string, kind: 'esim' | 'flight' | 'gift') {
  return (await listCatalogOrders(username, kind, 100)).map((o: any) => {
    const d = o.details || {};
    const rows: Row[] = Array.isArray(d.fields)
      ? d.fields.map((f: any) => ({ label: String(f.label), value: String(f.value) }))
      : kind === 'gift'
        ? [
            { label: 'Recipient', value: d.recipientName || '' },
            { label: 'Phone', value: d.recipientPhone || '' },
            { label: 'Address', value: [d.address, d.city].filter(Boolean).join(', ') },
            { label: 'Delivery date', value: d.deliveryDate || 'Any' },
          ].filter((r) => r.value)
        : [];
    return {
      ...base({
        id: o.id,
        ref: o.ref,
        product: kind,
        title: o.itemName,
        amount: o.charge,
        refundAmount: o.refundAmount,
        refunded: o.refunded,
        status: catalogStatus(o.status, o.refunded),
        createdAt: o.createdAt,
      }),
      quantity: o.quantity || 1,
      details: rows,
      note: o.note || '',
      deliveredTo: o.deliveredTo || '',
    };
  });
}

async function verify(username: string) {
  return (await listVerifications(username)).map((o: any) => ({
    ...base({
      id: o.id,
      ref: o.ref,
      product: 'verify',
      title: `${o.packageName}${o.duration ? ` · ${o.duration}` : ''}`,
      amount: o.amount,
      refundAmount: o.refundAmount,
      refunded: o.refunded,
      status: verifyStatus(o.status),
      createdAt: o.createdAt,
    }),
    expiresAt: o.expiresAt,
    details: [
      ...Object.entries(o.info || {}).map(([k, v]) => ({ label: k, value: String(v) })),
      ...(o.status === 'active' && o.expiresAt ? [{ label: 'Active until', value: new Date(o.expiresAt).toDateString() }] : []),
    ],
    note: o.rejectionReason ? `Rejected: ${o.rejectionReason}` : '',
  }));
}

async function voice(username: string) {
  return (await listVoiceNotes(username)).map((o: any) => ({
    ...base({
      id: o.id,
      ref: o.ref,
      product: 'voice',
      title: o.kind === 'stt' ? 'Voice to text' : `Voice note${o.voiceName ? ` · ${o.voiceName}` : ''}`,
      amount: o.amount,
      refundAmount: o.refundAmount,
      refunded: o.refunded,
      status: voiceStatus(o.status),
      createdAt: o.createdAt,
    }),
    details: [
      ...(o.text ? [{ label: o.kind === 'stt' ? 'Transcript' : 'Text', value: o.text.length > 160 ? `${o.text.slice(0, 160)}…` : o.text }] : []),
      ...(o.seconds ? [{ label: 'Length', value: `${Math.round(o.seconds)}s` }] : []),
    ],
  }));
}

async function store(username: string) {
  return (await listMyStoreOrders(username, 100)).map((o) => ({
    ...base({
      id: o.id,
      ref: o.ref,
      product: 'store',
      title: o.productName,
      amount: o.charge,
      refundAmount: o.refundAmount,
      refunded: o.status === 'refunded',
      status: o.status,
      createdAt: o.createdAt,
    }),
    service: o.platform,
    quantity: o.quantity,
    credentials: o.credentials,
    note: o.note,
  }));
}

/** One service's orders, or all of them (a service that was never set up just returns nothing) */
export async function listExtraOrders(username: string, product?: string) {
  const want = (p: ExtraProduct) => !product || product === p;
  const jobs: Promise<any[]>[] = [];
  if (want('fsnum')) jobs.push(fsnum(username));
  if (want('esim')) jobs.push(catalog(username, 'esim'));
  if (want('flight')) jobs.push(catalog(username, 'flight'));
  if (want('gift')) jobs.push(catalog(username, 'gift'));
  if (want('verify')) jobs.push(verify(username));
  if (want('voice')) jobs.push(voice(username));
  if (want('store')) jobs.push(store(username));
  const lists = await Promise.all(jobs.map((j) => j.catch((e) => (console.warn('[My orders] a service list failed', e?.message), []))));
  return lists.flat();
}
