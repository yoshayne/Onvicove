import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useApi } from '../lib/api';
import Spinner from '../components/shared/Spinner';
import Button from '../components/shared/Button';
import { formatMoney } from '../lib/metrics';

interface Payment {
  id: string;
  created: string;
  amount_cents: number;
  currency: string;
  status: 'succeeded' | 'failed' | 'pending' | 'refunded';
  description: string | null;
  failure_message: string | null;
  receipt_url: string | null;
}

interface BillingResponse {
  plan: string;
  subscription_status: string | null;
  plan_expires_at: string | null;
  restricted_at: string | null;
  has_billing_account: boolean;
  payments: Payment[];
  open_invoice: { id: string; amount_due_cents: number; currency: string; attempt_count: number; next_attempt: string | null; pay_url: string | null } | null;
}

const STATUS_STYLE: Record<Payment['status'], string> = {
  succeeded: 'border-green-200 bg-green-50 text-green-700',
  failed: 'border-red-200 bg-red-50 text-red-700',
  pending: 'border-amber-200 bg-amber-50 text-amber-800',
  refunded: 'border-slate-200 bg-slate-50 text-slate-600',
};

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export default function TenantBilling({ tenantId, companyName }: { tenantId: string; companyName: string }) {
  const api = useApi();
  const qc = useQueryClient();
  const [result, setResult] = useState<string | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['admin', 'tenants', tenantId, 'billing'],
    queryFn: () => api.get<BillingResponse>(`/admin/tenants/${tenantId}/billing`),
  });

  const restrict = useMutation({
    mutationFn: () => api.post<{ restricted: boolean; hidden: { products: number; services: number }; emailed: boolean }>(`/admin/tenants/${tenantId}/restrict`, {}),
    onSuccess: (r) => {
      const parts = [r.hidden.products > 0 ? `${r.hidden.products} product${r.hidden.products === 1 ? '' : 's'}` : '', r.hidden.services > 0 ? `${r.hidden.services} service${r.hidden.services === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
      setResult(`Moved to Starter${parts ? `, ${parts} hidden` : ''}. ${r.emailed ? 'The owner was emailed.' : "The email couldn't be sent. Contact them directly."}`);
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
      qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId, 'billing'] });
    },
  });

  const paidPlan = data && data.plan !== 'starter';
  const failures = data?.payments.filter((p) => p.status === 'failed').length ?? 0;

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium text-slate-500">Plan billing</div>
        {data?.subscription_status && (
          <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${data.subscription_status === 'past_due' ? 'border-red-200 bg-red-50 text-red-700' : 'border-slate-200 bg-slate-50 text-slate-600'}`}>
            Stripe: {data.subscription_status.replace(/_/g, ' ')}
          </span>
        )}
      </div>

      {isLoading && <Spinner />}
      {error && <p className="text-sm text-red-600">{error instanceof Error ? error.message : "Couldn't load billing history."}</p>}

      {data && (
        <>
          {data.restricted_at && (
            <p className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              Restricted to Starter on {day(data.restricted_at)} for non-payment. The plan returns automatically once they pay.
            </p>
          )}

          {data.open_invoice && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span>
                Owes <strong>{formatMoney(data.open_invoice.amount_due_cents, data.open_invoice.currency)}</strong> · {data.open_invoice.attempt_count} attempt{data.open_invoice.attempt_count === 1 ? '' : 's'}
                {data.open_invoice.next_attempt ? ` · next retry ${day(data.open_invoice.next_attempt)}` : ''}
              </span>
              {data.open_invoice.pay_url && (
                <a href={data.open_invoice.pay_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold underline">
                  Invoice <ExternalLink size={12} />
                </a>
              )}
            </div>
          )}

          {!data.has_billing_account && <p className="text-sm text-slate-500">This store has never been billed for a plan.</p>}
          {data.has_billing_account && data.payments.length === 0 && <p className="text-sm text-slate-500">No payments yet.</p>}

          {data.payments.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Date</th>
                    <th className="py-2 pr-3 font-medium">Amount</th>
                    <th className="py-2 pr-3 font-medium">Result</th>
                    <th className="py-2 font-medium">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.payments.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2 pr-3 text-slate-700">{day(p.created)}</td>
                      <td className="py-2 pr-3 font-medium text-slate-900">{formatMoney(p.amount_cents, p.currency)}</td>
                      <td className="py-2 pr-3">
                        <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${STATUS_STYLE[p.status]}`}>{p.status}</span>
                      </td>
                      <td className="py-2 text-slate-600">
                        {p.failure_message ?? p.description ?? ''}
                        {p.receipt_url && p.status === 'succeeded' && (
                          <a href={p.receipt_url} target="_blank" rel="noreferrer" className="ml-2 text-violet-700 underline">Receipt</a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {paidPlan && (
            <div className="mt-4 border-t border-slate-100 pt-4">
              <Button
                variant="danger"
                size="sm"
                disabled={restrict.isPending}
                onClick={() => {
                  if (window.confirm(`Restrict ${companyName} to the Starter plan now?\n\nTheir paid features turn off and anything over the Starter limits is hidden right away. They are emailed that payment is needed to get their ${data.plan} plan back, and it returns automatically when they pay.`)) {
                    restrict.mutate();
                  }
                }}
              >
                {restrict.isPending ? 'Restricting…' : 'Restrict to Starter now'}
              </Button>
              <p className="mt-2 text-xs text-slate-500">
                {failures > 0 ? `${failures} failed payment${failures === 1 ? '' : 's'} on record. ` : ''}Sends the owner an email asking for payment. Their subscription stays in Stripe, so paying the invoice restores everything.
              </p>
            </div>
          )}
          {result && <p className="mt-3 text-sm text-green-700">{result}</p>}
          {restrict.isError && <p className="mt-3 text-sm text-red-600">{restrict.error instanceof Error ? restrict.error.message : 'Could not restrict this store.'}</p>}
        </>
      )}
    </div>
  );
}
