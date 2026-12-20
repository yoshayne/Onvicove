import { stripe } from './stripe';

export interface BillingPayment {
  id: string;
  created: string;
  amount_cents: number;
  currency: string;
  status: 'succeeded' | 'failed' | 'pending' | 'refunded';
  description: string | null;
  failure_message: string | null;
  receipt_url: string | null;
}

export interface BillingHistory {
  payments: BillingPayment[];
  open_invoice: { id: string; amount_due_cents: number; currency: string; attempt_count: number; next_attempt: string | null; pay_url: string | null } | null;
}

/** The hosted page where a customer can pay their newest unpaid plan invoice (null when nothing is owed). */
export async function openInvoiceFor(customerId: string): Promise<BillingHistory['open_invoice']> {
  const list = await stripe.invoices.list({ customer: customerId, status: 'open', limit: 1 });
  const inv = list.data[0];
  if (!inv) return null;
  return {
    id: inv.id,
    amount_due_cents: inv.amount_due,
    currency: inv.currency,
    attempt_count: inv.attempt_count,
    next_attempt: inv.next_payment_attempt ? new Date(inv.next_payment_attempt * 1000).toISOString() : null,
    pay_url: inv.hosted_invoice_url ?? null,
  };
}

/** Every payment attempt on a store's plan billing (platform account), newest first, with why a card failed. */
export async function billingHistoryFor(customerId: string): Promise<BillingHistory> {
  const [charges, open_invoice] = await Promise.all([
    stripe.charges.list({ customer: customerId, limit: 36 }),
    openInvoiceFor(customerId),
  ]);
  const payments: BillingPayment[] = charges.data.map((ch) => ({
    id: ch.id,
    created: new Date(ch.created * 1000).toISOString(),
    amount_cents: ch.amount,
    currency: ch.currency,
    status: ch.refunded || ch.amount_refunded >= ch.amount ? 'refunded' : ch.status === 'succeeded' ? 'succeeded' : ch.status === 'failed' ? 'failed' : 'pending',
    description: ch.description ?? null,
    failure_message: ch.failure_message ?? null,
    receipt_url: ch.receipt_url ?? null,
  }));
  return { payments, open_invoice };
}
