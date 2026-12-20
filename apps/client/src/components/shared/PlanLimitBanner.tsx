import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, EyeOff } from 'lucide-react';
import { useApi } from '../../lib/api';

interface LimitStatus {
  active: boolean;
  restricted?: boolean;
  payUrl?: string | null;
  graceEndsAt: string | null;
  hidingStarted: boolean;
  products: { live: number; limit: number | null; hidden: number };
  services: { live: number; limit: number | null; hidden: number };
  overBy: { products: number; services: number };
}

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric' });

/** After a paid plan ends: tells the store what happens to products and services over the Starter limits. */
export default function PlanLimitBanner() {
  const api = useApi();
  const { data } = useQuery({
    queryKey: ['subscriptions', 'limits'],
    queryFn: () => api.get<LimitStatus>('/subscriptions/limits'),
    staleTime: 60_000,
    retry: false,
  });
  if (!data?.active) return null;

  const hiddenParts = [
    data.products.hidden > 0 ? `${data.products.hidden} product${data.products.hidden === 1 ? '' : 's'}` : '',
    data.services.hidden > 0 ? `${data.services.hidden} service${data.services.hidden === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' and ');
  const overParts = [
    data.overBy.products > 0 ? `${data.overBy.products} product${data.overBy.products === 1 ? '' : 's'}` : '',
    data.overBy.services > 0 ? `${data.overBy.services} service${data.overBy.services === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' and ');
  const limits = `Starter includes ${data.products.limit ?? 'unlimited'} products and ${data.services.limit ?? 'unlimited'} services`;

  if (data.restricted) {
    return (
      <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-red-300 bg-red-50 p-4">
        <div className="flex max-w-3xl items-start gap-3">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />
          <div className="text-sm text-slate-700">
            <p className="font-semibold text-slate-900">Payment needed to restore your plan</p>
            <p className="mt-0.5">
              Your plan payment didn't go through, so your account is on Starter. {limits}.
              {hiddenParts ? ` ${hiddenParts} ${hiddenParts.startsWith('1 ') && !hiddenParts.includes(' and ') ? 'is' : 'are'} hidden from your site for now.` : ''} Pay what's outstanding and your plan and hidden items return automatically.
            </p>
          </div>
        </div>
        {data.payUrl
          ? <a href={data.payUrl} target="_blank" rel="noreferrer" className="shrink-0 rounded-lg bg-red-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-red-700">Pay now</a>
          : <Link to="/dashboard/billing" className="shrink-0 rounded-lg bg-red-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-red-700">Go to Billing</Link>}
      </div>
    );
  }

  const waiting = !data.hidingStarted && overParts;
  if (!waiting && !hiddenParts) return null;

  return (
    <div className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border p-4 ${waiting ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-slate-50'}`}>
      <div className="flex max-w-3xl items-start gap-3">
        {waiting ? <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-600" /> : <EyeOff size={18} className="mt-0.5 shrink-0 text-slate-500" />}
        <div className="text-sm text-slate-700">
          {waiting ? (
            <>
              <p className="font-semibold text-slate-900">Your paid plan has ended</p>
              <p className="mt-0.5">
                {limits}, and you have {overParts} more than that. Everything stays live until <strong>{data.graceEndsAt ? day(data.graceEndsAt) : 'soon'}</strong>, then the extras are hidden from your site. Nothing is deleted, and they come back if you upgrade.
                To choose what stays, switch items off or drag your list into order. Featured items and the top of your list stay live first.
              </p>
            </>
          ) : (
            <>
              <p className="font-semibold text-slate-900">{hiddenParts} hidden from your site</p>
              <p className="mt-0.5">{limits}. Your hidden items are saved and come back the moment you upgrade.</p>
            </>
          )}
        </div>
      </div>
      <Link to="/dashboard/billing" className="shrink-0 rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-semibold text-white hover:bg-slate-800">Upgrade to keep everything</Link>
    </div>
  );
}
