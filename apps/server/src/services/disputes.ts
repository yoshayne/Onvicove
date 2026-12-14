import type Stripe from 'stripe';
import { db } from '../db/client';
import { getBaseUrl } from '../lib/baseUrl';
import { stripe } from './stripe';
import { sendTenantDisputeOpened, sendTenantDisputeClosed, sendAdminDispute } from './email';

const CLOSED = new Set(['won', 'lost', 'warning_closed']);

/** What a customer said, in words a store owner understands. */
export function disputeReasonText(reason: string | null | undefined): string {
  switch (reason) {
    case 'fraudulent': return "The cardholder says they didn't make this payment";
    case 'unrecognized': return "The cardholder doesn't recognize the charge";
    case 'product_not_received': return "The customer says they didn't receive what they paid for";
    case 'product_unacceptable': return 'The customer says what they received was not as described';
    case 'duplicate': return 'The customer says they were charged twice';
    case 'subscription_canceled': return 'The customer says they cancelled a monthly plan but were still charged';
    case 'credit_not_processed': return "The customer says a refund they were promised hasn't arrived";
    case 'incorrect_account_details': return 'The customer says the payment details were wrong';
    case 'insufficient_funds': return 'The payment was returned for insufficient funds';
    case 'bank_cannot_process': return "The customer's bank could not process the payment";
    case 'debit_not_authorized': return 'The customer says they did not authorize this debit';
    case 'customer_initiated': return 'The customer disputed the payment with their bank';
    default: return 'The customer disputed the payment with their bank';
  }
}

async function tenantFor(d: Stripe.Dispute, connectAccount?: string): Promise<string | null> {
  if (connectAccount) {
    const rows = await db`SELECT id FROM tenants WHERE stripe_account_id = ${connectAccount} LIMIT 1`;
    if (rows[0]) return rows[0].id as string;
  }
  // A charge made on the platform account (older stores): the payment carries the store's id
  const pi = typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id;
  if (pi && !connectAccount) {
    try {
      const intent = await stripe.paymentIntents.retrieve(pi);
      const id = intent.metadata?.tenant_id;
      if (id) {
        const rows = await db`SELECT id FROM tenants WHERE id = ${id} LIMIT 1`;
        if (rows[0]) return rows[0].id as string;
      }
    } catch { /* not ours to resolve; recorded without a store */ }
  }
  return null;
}

/**
 * Handles every charge.dispute.* event: records the dispute, and tells the store (and us) once when it opens and once
 * when it closes. Safe to run again for the same event (Stripe retries): each email is claimed with a timestamp first,
 * and the claim is released if sending fails so the retry sends it.
 */
export async function handleDispute(d: Stripe.Dispute, connectAccount?: string): Promise<void> {
  const tenantId = await tenantFor(d, connectAccount);
  const pi = typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id ?? null;
  const charge = typeof d.charge === 'string' ? d.charge : d.charge?.id ?? null;
  const dueBy = d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000) : null;
  const isClosed = CLOSED.has(d.status);

  const rows = await db`
    INSERT INTO disputes (tenant_id, stripe_dispute_id, stripe_account_id, stripe_charge_id, payment_intent_id,
      amount_cents, currency, reason, status, evidence_due_by, opened_at, closed_at)
    VALUES (${tenantId}, ${d.id}, ${connectAccount ?? null}, ${charge}, ${pi},
      ${d.amount}, ${d.currency}, ${d.reason ?? null}, ${d.status}, ${dueBy},
      ${new Date((d.created ?? Math.floor(Date.now() / 1000)) * 1000)}, ${isClosed ? new Date() : null})
    ON CONFLICT (stripe_dispute_id) DO UPDATE SET
      tenant_id = COALESCE(disputes.tenant_id, EXCLUDED.tenant_id),
      amount_cents = EXCLUDED.amount_cents, reason = EXCLUDED.reason, status = EXCLUDED.status,
      evidence_due_by = EXCLUDED.evidence_due_by,
      closed_at = CASE WHEN ${isClosed} THEN COALESCE(disputes.closed_at, NOW()) ELSE NULL END,
      updated_at = NOW()
    RETURNING id, tenant_id
  `;
  const id = rows[0].id as string;
  const tid = (rows[0].tenant_id as string | null) ?? tenantId;

  const store = tid
    ? (await db`SELECT t.company_name, u.email AS owner_email FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id WHERE t.id = ${tid} LIMIT 1`)[0]
    : undefined;
  const base = {
    companyName: (store?.company_name as string | undefined) ?? 'Unknown store',
    amountCents: d.amount,
    currency: d.currency,
    reasonText: disputeReasonText(d.reason),
  };

  // Claim, send, and release the claim if the send fails (so Stripe's retry sends it)
  async function once(column: 'tenant_notified_at' | 'admin_notified_at' | 'closed_notified_at', send: () => Promise<void>) {
    const claimed = column === 'tenant_notified_at'
      ? await db`UPDATE disputes SET tenant_notified_at = NOW() WHERE id = ${id} AND tenant_notified_at IS NULL RETURNING id`
      : column === 'admin_notified_at'
        ? await db`UPDATE disputes SET admin_notified_at = NOW() WHERE id = ${id} AND admin_notified_at IS NULL RETURNING id`
        : await db`UPDATE disputes SET closed_notified_at = NOW() WHERE id = ${id} AND closed_notified_at IS NULL RETURNING id`;
    if (claimed.length === 0) return;
    try {
      await send();
    } catch (err) {
      if (column === 'tenant_notified_at') await db`UPDATE disputes SET tenant_notified_at = NULL WHERE id = ${id}`;
      else if (column === 'admin_notified_at') await db`UPDATE disputes SET admin_notified_at = NULL WHERE id = ${id}`;
      else await db`UPDATE disputes SET closed_notified_at = NULL WHERE id = ${id}`;
      throw err;
    }
  }

  const ownerEmail = store?.owner_email as string | undefined;
  const dashboardUrl = `${getBaseUrl()}/dashboard/payouts`;

  if (!isClosed) {
    if (ownerEmail) await once('tenant_notified_at', () => sendTenantDisputeOpened({ ...base, toEmail: ownerEmail, dueBy: dueBy ? dueBy.toISOString() : null, dashboardUrl }));
    await once('admin_notified_at', () => sendAdminDispute({ ...base, stage: 'opened', stripeAccountId: connectAccount ?? null, stripeDisputeId: d.id, dueBy: dueBy ? dueBy.toISOString() : null, adminUrl: `${getBaseUrl()}/admin/disputes` }));
  } else {
    const outcome = d.status === 'won' ? 'won' : d.status === 'lost' ? 'lost' : 'closed';
    // One claim covers both the store's and our outcome email, so neither is sent twice
    await once('closed_notified_at', async () => {
      const sends: Promise<void>[] = [
        sendAdminDispute({ ...base, stage: outcome, stripeAccountId: connectAccount ?? null, stripeDisputeId: d.id, dueBy: null, adminUrl: `${getBaseUrl()}/admin/disputes` }),
      ];
      if (ownerEmail) sends.push(sendTenantDisputeClosed({ ...base, toEmail: ownerEmail, outcome, dashboardUrl }));
      await Promise.all(sends);
    });
  }
}

/**
 * Pulls disputes straight from Stripe (every store's account, plus the platform's own) and records any we haven't seen,
 * emailing the store and us for new ones. For disputes that opened before the webhook events were switched on.
 */
export async function syncDisputesFromStripe(): Promise<{ checked: number; found: number; errors: number }> {
  const accounts = await db`SELECT stripe_account_id FROM tenants WHERE stripe_account_id IS NOT NULL LIMIT 500`;
  let found = 0;
  let errors = 0;
  const targets: (string | undefined)[] = [undefined, ...accounts.map((r) => r.stripe_account_id as string)];
  for (const acct of targets) {
    try {
      const list = await stripe.disputes.list({ limit: 50 }, acct ? { stripeAccount: acct } : undefined);
      for (const d of list.data) {
        await handleDispute(d, acct);
        found++;
      }
    } catch (err) {
      errors++;
      console.warn(`Dispute sync failed for ${acct ?? 'platform'}:`, err instanceof Error ? err.message : err);
    }
  }
  return { checked: targets.length, found, errors };
}
