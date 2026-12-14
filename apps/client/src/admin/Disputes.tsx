import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useApi } from '../lib/api';
import Spinner from '../components/shared/Spinner';
import { formatMoney } from '../lib/metrics';

interface AdminDispute {
  id: string;
  tenant_id: string | null;
  company_name: string | null;
  amount_cents: number;
  currency: string;
  reason: string | null;
  status: string;
  evidence_due_by: string | null;
  opened_at: string;
  closed_at: string | null;
  stripe_dispute_id: string;
  stripe_account_id: string | null;
}

const CLOSED = ['won', 'lost', 'warning_closed'];
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export default function AdminDisputes() {
  const api = useApi();
  const { data, isLoading, error } = useQuery({
    queryKey: ['admin', 'disputes'],
    queryFn: () => api.get<{ disputes: AdminDispute[] }>('/admin/disputes'),
  });
  const rows = data?.disputes ?? [];
  const open = rows.filter((d) => !CLOSED.includes(d.status));

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Disputes</h1>
        <p className="mt-1 text-sm text-slate-500">
          Customer chargebacks on stores' payments, recorded from Stripe the moment they open. {open.length > 0 ? `${open.length} open.` : 'None open.'}
        </p>
      </div>

      {isLoading && <Spinner />}
      {error && <p className="text-sm text-red-600">Could not load disputes.</p>}
      {!isLoading && rows.length === 0 && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">No disputes yet.</p>}

      {rows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">Store</th>
                <th className="px-4 py-3 font-medium">Amount</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Respond by</th>
                <th className="px-4 py-3 font-medium">Opened</th>
                <th className="px-4 py-3 font-medium">Stripe</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((d) => {
                const isOpen = !CLOSED.includes(d.status);
                return (
                  <tr key={d.id} className={isOpen ? 'bg-amber-50/40' : ''}>
                    <td className="px-4 py-3 font-medium text-slate-900">
                      {d.tenant_id ? <Link className="hover:underline" to={`/admin/tenants/${d.tenant_id}`}>{d.company_name ?? 'Store'}</Link> : (d.company_name ?? 'Unknown store')}
                    </td>
                    <td className="px-4 py-3">{formatMoney(d.amount_cents, d.currency)}</td>
                    <td className="px-4 py-3">
                      <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${isOpen ? 'border-amber-200 bg-amber-50 text-amber-800' : d.status === 'won' ? 'border-green-200 bg-green-50 text-green-700' : d.status === 'lost' ? 'border-red-200 bg-red-50 text-red-700' : 'border-slate-200 bg-slate-50 text-slate-600'}`}>
                        {d.status.replace(/_/g, ' ')}
                      </span>
                    </td>
                    <td className="px-4 py-3">{isOpen && d.evidence_due_by ? day(d.evidence_due_by) : '—'}</td>
                    <td className="px-4 py-3 text-slate-500">{day(d.opened_at)}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-400">{d.stripe_dispute_id}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
