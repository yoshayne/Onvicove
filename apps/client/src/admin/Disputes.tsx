import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail, RefreshCw } from 'lucide-react';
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

function EmailStore({ dispute, onClose }: { dispute: AdminDispute; onClose: () => void }) {
  const api = useApi();
  const [note, setNote] = useState('');
  const send = useMutation({
    mutationFn: () => api.post<{ sent: boolean }>(`/admin/disputes/${dispute.id}/email`, note.trim() ? { note: note.trim() } : {}),
    onSuccess: onClose,
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex w-full max-w-md flex-col gap-3 rounded-xl bg-white p-6 shadow-xl">
        <h2 className="text-base font-semibold text-slate-900">Email {dispute.company_name ?? 'the store'}</h2>
        <p className="text-sm text-slate-500">
          Leave the box empty to send the standard reminder (amount, reason, deadline and what to do). Or write your own note and it goes out with a button to their Payouts page.
        </p>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={5}
          placeholder="Optional: your own message to the store owner"
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-violet-500 focus:outline-none"
        />
        {send.isError && <p className="text-sm text-red-600">{send.error instanceof Error ? send.error.message : "Couldn't send. Try again."}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
          <button type="button" onClick={() => send.mutate()} disabled={send.isPending} className="rounded-lg bg-violet-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-violet-700 disabled:opacity-60">
            {send.isPending ? 'Sending…' : note.trim() ? 'Send my note' : 'Send reminder'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function AdminDisputes() {
  const api = useApi();
  const qc = useQueryClient();
  const [emailing, setEmailing] = useState<AdminDispute | null>(null);
  const sync = useMutation({
    mutationFn: () => api.post<{ checked: number; found: number; errors: number }>('/admin/disputes/sync', {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'disputes'] }),
  });
  const { data, isLoading, error } = useQuery({
    queryKey: ['admin', 'disputes'],
    queryFn: () => api.get<{ disputes: AdminDispute[] }>('/admin/disputes'),
  });
  const rows = data?.disputes ?? [];
  const open = rows.filter((d) => !CLOSED.includes(d.status));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Disputes</h1>
          <p className="mt-1 text-sm text-slate-500">
            Customer chargebacks on stores' payments, recorded from Stripe the moment they open. {open.length > 0 ? `${open.length} open.` : 'None open.'}
          </p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            onClick={() => sync.mutate()}
            disabled={sync.isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw size={14} className={sync.isPending ? 'animate-spin' : ''} /> {sync.isPending ? 'Checking Stripe…' : 'Sync from Stripe'}
          </button>
          {sync.data && <p className="text-xs text-slate-500">Checked {sync.data.checked} accounts, {sync.data.found} disputes{sync.data.errors ? `, ${sync.data.errors} could not be read` : ''}.</p>}
          {sync.isError && <p className="text-xs text-red-600">Could not reach Stripe.</p>}
        </div>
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
                <th className="px-4 py-3 font-medium" />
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
                    <td className="px-4 py-3 text-right">
                      {d.tenant_id && (
                        <button type="button" onClick={() => setEmailing(d)} className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                          <Mail size={12} /> Email store
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {emailing && <EmailStore dispute={emailing} onClose={() => setEmailing(null)} />}
    </div>
  );
}
