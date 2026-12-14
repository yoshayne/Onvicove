import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ExternalLink } from 'lucide-react';
import { useApi } from '../../lib/api';
import { formatMoney } from '../../lib/metrics';

export interface StoreDispute {
  id: string;
  amount_cents: number;
  currency: string;
  reason: string | null;
  status: string;
  evidence_due_by: string | null;
  opened_at: string;
  closed_at: string | null;
}

const CLOSED = ['won', 'lost', 'warning_closed'];
export const isOpenDispute = (d: StoreDispute) => !CLOSED.includes(d.status);

export function useDisputes() {
  const api = useApi();
  return useQuery({
    queryKey: ['stripe', 'disputes'],
    queryFn: () => api.get<{ disputes: StoreDispute[] }>('/stripe/disputes'),
    staleTime: 60_000,
    retry: false,
  });
}

function statusLabel(s: string): { text: string; cls: string } {
  if (s === 'won') return { text: 'Won', cls: 'bg-green-50 text-green-700 border-green-200' };
  if (s === 'lost') return { text: 'Lost', cls: 'bg-red-50 text-red-700 border-red-200' };
  if (s === 'warning_closed') return { text: 'Closed', cls: 'bg-slate-50 text-slate-600 border-slate-200' };
  if (s === 'under_review') return { text: 'Under review by the bank', cls: 'bg-blue-50 text-blue-700 border-blue-200' };
  return { text: 'Needs your response', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
}

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function OpenStripeButton({ label = 'Open my Stripe dashboard' }: { label?: string }) {
  const api = useApi();
  const open = useMutation({
    mutationFn: () => api.post<{ url: string }>('/stripe/dashboard-link', {}),
    onSuccess: (res) => { window.open(res.url, '_blank', 'noopener'); },
  });
  return (
    <div>
      <button
        type="button"
        onClick={() => open.mutate()}
        disabled={open.isPending}
        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
      >
        <ExternalLink size={14} /> {open.isPending ? 'Opening…' : label}
      </button>
      {open.isError && <p className="mt-2 text-sm text-red-600">{open.error instanceof Error ? open.error.message : "Couldn't open Stripe. Try again."}</p>}
    </div>
  );
}

/** Customer disputes (chargebacks) against this store's payments, with how to answer them. Renders nothing if there are none. */
export default function DisputesCard() {
  const { data } = useDisputes();
  const disputes = data?.disputes ?? [];
  if (disputes.length === 0) return null;
  const open = disputes.filter(isOpenDispute);

  return (
    <div className={`rounded-xl border bg-white p-6 ${open.length ? 'border-amber-300' : 'border-slate-200'}`}>
      <div className="mb-3 flex items-center gap-2">
        {open.length > 0 && <AlertTriangle size={16} className="text-amber-600" />}
        <h2 className="text-sm font-semibold text-slate-900">Customer disputes</h2>
      </div>
      {open.length > 0 && (
        <p className="mb-4 text-sm text-slate-600">
          A customer asked their bank to reverse a payment. Send your evidence (receipt, proof of delivery or service, messages with the customer) in your Stripe dashboard before the deadline, or the dispute is lost automatically.
        </p>
      )}
      <ul className="mb-4 flex flex-col divide-y divide-slate-100">
        {disputes.map((d) => {
          const s = statusLabel(d.status);
          return (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
              <div>
                <p className="font-semibold text-slate-900">{formatMoney(d.amount_cents, d.currency)}</p>
                <p className="text-xs text-slate-500">
                  Opened {day(d.opened_at)}
                  {isOpenDispute(d) && d.evidence_due_by ? ` · respond by ${day(d.evidence_due_by)}` : ''}
                </p>
              </div>
              <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${s.cls}`}>{s.text}</span>
            </li>
          );
        })}
      </ul>
      {open.length > 0 && <OpenStripeButton label="Respond in Stripe" />}
    </div>
  );
}
