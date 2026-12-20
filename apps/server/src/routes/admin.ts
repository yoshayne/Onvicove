import { Hono } from 'hono';
import { z } from 'zod';
import { getBaseUrl } from '../lib/baseUrl';
import { domainCache } from '../services/domainCache';
import { isRailwayConfigured, railwayRemoveDomain } from '../services/railway';
import { db } from '../db/client';
import { requireAuth } from '../middleware/clerk';
import { requireAdmin } from '../middleware/admin';
import { stripe, refundStorePayment } from '../services/stripe';
import { refreshStripeStatuses } from '../services/stripeAccounts';
import { recordAdminAction } from '../services/auditLog';
import { syncDisputesFromStripe, disputeReasonText } from '../services/disputes';
import { markDowngraded, clearDowngrade, restrictForNonPayment } from '../services/planLimits';
import { billingHistoryFor, openInvoiceFor } from '../services/billingHistory';
import { getPlatformSettings, savePlatformSettings, DEFAULT_PLATFORM_SETTINGS, type PlatformSettings } from '../services/settings';
import {
  sendPlanUpgraded, sendPlanDowngraded, sendAccountSuspended, sendAccountReactivated,
  sendOrderRefunded, sendBookingRefunded, sendAdminRefund,
  sendInvite, sendTenantDisputeOpened, sendTenantNote, sendPaymentRestriction,
} from '../services/email';
import { renderFlyerSet, loadFlyerStore, FLYER_FORMATS, firstSaleInfo, sendFirstSaleToOwner } from '../services/milestones';
import { getSignedFileUrl } from '../services/storage';
import { sendFirstSaleMilestone } from '../services/email';
import { generateImpersonationToken } from '../lib/impersonate-token';
import { randomBytes } from 'crypto';

const app = new Hono();

app.use('*', requireAuth, requireAdmin);

async function logAdminAction(c: { get: (k: string) => unknown }, action: string, targetType: string, targetId: string | null, details: Record<string, unknown> = {}) {
  await recordAdminAction(c.get('adminEmail') as string, action, targetType, targetId, details);
}

// GET /api/admin/whoami — lets the sign-in flow send admins straight to the admin area
app.get('/whoami', (c) => c.json({ admin: true, email: (c as unknown as { get: (k: string) => unknown }).get('adminEmail') }));

// GET /api/admin/funnel — where new people are in the sign-up journey, and who stopped
app.get('/funnel', async (c) => {
  const admins = new Set((process.env.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));

  const noStoreRows = await db`
    SELECT u.email, u.first_name, u.last_name, u.created_at
    FROM users u
    WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.clerk_user_id = u.clerk_user_id)
    ORDER BY u.created_at DESC LIMIT 200
  `;
  const signedUpNoStore = noStoreRows.filter((r) => !admins.has(String(r.email ?? '').toLowerCase()));

  // wizard_step numbering changed when Stripe moved after launch (stepsVersion 2): older rows had one more step
  const inWizard = await db`
    SELECT t.id, t.company_name, t.created_at, t.updated_at, u.email,
      CASE WHEN t.wizard_data->>'stepsVersion' = '2' OR t.wizard_step < 10 THEN t.wizard_step ELSE t.wizard_step - 1 END AS step
    FROM tenants t
    LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id
    WHERE t.wizard_completed = FALSE AND t.clerk_user_id IS NOT NULL
    ORDER BY t.updated_at DESC LIMIT 200
  `;

  const launchedNoPayments = await db`
    SELECT t.id, t.company_name, t.created_at, t.updated_at, u.email, (t.stripe_account_id IS NOT NULL) AS stripe_started
    FROM tenants t
    LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id
    WHERE t.wizard_completed = TRUE AND t.is_active = TRUE AND COALESCE(t.stripe_onboarded, FALSE) = FALSE
    ORDER BY t.updated_at DESC LIMIT 200
  `;

  const [totals] = await db`
    SELECT
      COUNT(*) FILTER (WHERE wizard_completed) AS launched,
      COUNT(*) FILTER (WHERE wizard_completed AND stripe_onboarded) AS payments_ready
    FROM tenants WHERE clerk_user_id IS NOT NULL
  `;

  // Did people take the theme the wizard recommended for their kind of business?
  const recRows = await db`
    SELECT recommended_theme_id AS theme, COUNT(*)::int AS offered, COUNT(*) FILTER (WHERE theme_id = recommended_theme_id)::int AS accepted
    FROM tenants
    WHERE wizard_completed = TRUE AND recommended_theme_id IS NOT NULL AND clerk_user_id IS NOT NULL
    GROUP BY recommended_theme_id ORDER BY offered DESC
  `;
  const recTotal = recRows.reduce((n, r) => n + Number(r.offered), 0);
  const recAccepted = recRows.reduce((n, r) => n + Number(r.accepted), 0);

  return c.json({
    recommendations: { offered: recTotal, accepted: recAccepted, by_theme: recRows },
    counts: {
      signed_up_no_store: signedUpNoStore.length,
      in_wizard: inWizard.length,
      launched: Number(totals.launched),
      launched_no_payments: launchedNoPayments.length,
      payments_ready: Number(totals.payments_ready),
    },
    signed_up_no_store: signedUpNoStore,
    in_wizard: inWizard,
    launched_no_payments: launchedNoPayments,
  });
});

// GET /api/admin/stats — platform-wide overview
app.get('/stats', async (c) => {
  await refreshStripeStatuses();
  const [tenantCounts] = await db`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE is_active) AS active,
      COUNT(*) FILTER (WHERE plan = 'starter') AS starter,
      COUNT(*) FILTER (WHERE plan = 'pro') AS pro,
      COUNT(*) FILTER (WHERE plan = 'business') AS business,
      COUNT(*) FILTER (WHERE stripe_onboarded) AS stripe_onboarded,
      COUNT(*) FILTER (WHERE stripe_account_id IS NOT NULL AND NOT COALESCE(stripe_onboarded, FALSE)) AS stripe_needs_info,
      COUNT(*) FILTER (WHERE plan IN ('pro','business') AND stripe_subscription_status IN ('active','trialing','past_due')) AS paid_subscriptions,
      COUNT(*) FILTER (WHERE plan = 'pro' AND stripe_subscription_status IN ('active','trialing','past_due')) AS paid_pro,
      COUNT(*) FILTER (WHERE plan = 'business' AND stripe_subscription_status IN ('active','trialing','past_due')) AS paid_business
    FROM tenants
  `;

  const [revenue] = await db`
    SELECT
      COALESCE(SUM(platform_fee_cents), 0) AS platform_fee_cents,
      COALESCE(SUM(gross_amount_cents), 0) AS gross_amount_cents,
      COALESCE(SUM(net_to_tenant_cents), 0) AS net_to_tenant_cents,
      COUNT(*) FILTER (WHERE gross_amount_cents > 0) AS transaction_count
    FROM platform_transactions
  `;

  const recentTenants = await db`
    SELECT id, company_name, slug, plan, is_active, created_at
    FROM tenants ORDER BY created_at DESC LIMIT 5
  `;

  // Subscription income: paying Pro / Business stores x their plan price (this is separate from per-sale fees below)
  const settings = await getPlatformSettings();
  const mrrCents = Number(tenantCounts.paid_pro) * settings.plans.pro.price_cents + Number(tenantCounts.paid_business) * settings.plans.business.price_cents;

  return c.json({ tenants: tenantCounts, revenue, recent_tenants: recentTenants, mrr_cents: mrrCents });
});

// GET /api/admin/tenants?search=&plan=&status=
app.get('/tenants', async (c) => {
  await refreshStripeStatuses();
  const search = c.req.query('search');
  const plan = c.req.query('plan');
  const status = c.req.query('status'); // 'active' | 'inactive'

  const conditions = [db`1=1`];
  if (search) {
    conditions.push(db`(company_name ILIKE ${'%' + search + '%'} OR slug ILIKE ${'%' + search + '%'}
      OR EXISTS (SELECT 1 FROM users su WHERE su.clerk_user_id = t.clerk_user_id AND su.email ILIKE ${'%' + search + '%'})
      OR t.page_content->>'contact.email' ILIKE ${'%' + search + '%'})`);
  }
  if (plan) conditions.push(db`plan = ${plan}`);
  if (status === 'active') conditions.push(db`is_active = TRUE`);
  if (status === 'inactive') conditions.push(db`is_active = FALSE`);

  const whereClause = conditions.reduce((acc, cond) => db`${acc} AND ${cond}`);

  const tenants = await db`
    SELECT t.id, t.company_name, t.slug, t.plan, t.plan_expires_at, t.is_active,
           t.stripe_onboarded, (t.stripe_account_id IS NOT NULL) AS stripe_started, t.stripe_subscription_status, t.industry, t.city, t.created_at,
           t.created_by_admin, t.admin_created_by,
           (t.clerk_user_id IS NULL) AS unclaimed,
           (SELECT u.email FROM users u WHERE u.clerk_user_id = t.clerk_user_id LIMIT 1) AS owner_email,
           NULLIF(TRIM(t.page_content->>'contact.email'), '') AS contact_email,
           (SELECT ti.invite_email FROM tenant_invites ti WHERE ti.tenant_id = t.id AND ti.claimed_at IS NULL AND ti.expires_at > NOW() ORDER BY ti.created_at DESC LIMIT 1) AS pending_invite_email
    FROM tenants t
    WHERE ${whereClause}
    ORDER BY t.created_at DESC
    LIMIT 100
  `;

  return c.json({ tenants });
});

// GET /api/admin/tenants/:id
app.get('/tenants/:id', async (c) => {
  const id = c.req.param('id');
  await refreshStripeStatuses();
  const rows = await db`SELECT * FROM tenants WHERE id = ${id} LIMIT 1`;
  const tenant = rows[0];
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404);

  const [counts] = await db`
    SELECT
      (SELECT COUNT(*) FROM products WHERE tenant_id = ${id}) AS products,
      (SELECT COUNT(*) FROM services WHERE tenant_id = ${id}) AS services,
      (SELECT COUNT(*) FROM orders WHERE tenant_id = ${id}) AS orders,
      (SELECT COUNT(*) FROM bookings WHERE tenant_id = ${id}) AS bookings,
      (SELECT COUNT(*) FROM customers WHERE tenant_id = ${id}) AS customers
  `;

  // Who signed up (their login email) and the contact email shown on the store
  const [owner] = await db`SELECT email, first_name, last_name FROM users WHERE clerk_user_id = ${tenant.clerk_user_id as string | null} LIMIT 1`;
  const [invite] = await db`
    SELECT invite_email FROM tenant_invites
    WHERE tenant_id = ${id} AND claimed_at IS NULL AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1
  `;
  const contactEmail = ((tenant.page_content as Record<string, unknown> | null)?.['contact.email'] as string | undefined)?.trim() || null;

  return c.json({
    tenant: {
      ...tenant,
      owner_email: (owner?.email as string | undefined) ?? null,
      owner_name: owner ? `${owner.first_name ?? ''} ${owner.last_name ?? ''}`.trim() || null : null,
      contact_email: contactEmail,
      pending_invite_email: (invite?.invite_email as string | undefined) ?? null,
    },
    counts,
  });
});

// PUT /api/admin/tenants/:id/owner-email — record the sign-up email of a store's owner by hand. Used when the owner's
// record never reached our database; the email is what re-attaches the store after a Clerk change.
const ownerEmailSchema = z.object({ email: z.string().trim().toLowerCase().email() });

app.put('/tenants/:id/owner-email', async (c) => {
  const id = c.req.param('id');
  const parsed = ownerEmailSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Enter a valid email address' }, 400);

  const rows = await db`SELECT id, company_name, clerk_user_id FROM tenants WHERE id = ${id} LIMIT 1`;
  const tenant = rows[0];
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404);
  if (!tenant.clerk_user_id) return c.json({ error: 'This store has no owner yet. Send an invite instead.' }, 400);

  await db`
    INSERT INTO users (clerk_user_id, email) VALUES (${tenant.clerk_user_id as string}, ${parsed.data.email})
    ON CONFLICT (clerk_user_id) DO UPDATE SET email = EXCLUDED.email, updated_at = NOW()
  `;
  await logAdminAction(c, 'set_owner_email', 'tenant', id, { company_name: tenant.company_name, email: parsed.data.email });
  return c.json({ owner_email: parsed.data.email });
});

const updateTenantSchema = z.object({
  plan: z.enum(['starter', 'pro', 'business']).optional(),
  plan_expires_at: z.string().datetime().nullable().optional(),
  is_active: z.boolean().optional(),
});

// GET /api/admin/tenants/:id/billing — the store's own plan billing: every payment attempt (with why a card failed) and what is owed now
app.get('/tenants/:id/billing', async (c) => {
  const id = c.req.param('id');
  const [t] = await db`SELECT plan, stripe_customer_id, stripe_subscription_id, stripe_subscription_status, plan_expires_at, billing_restricted_at FROM tenants WHERE id = ${id} LIMIT 1`;
  if (!t) return c.json({ error: 'Tenant not found' }, 404);
  const base = {
    plan: t.plan, subscription_status: t.stripe_subscription_status ?? null, plan_expires_at: t.plan_expires_at ?? null,
    restricted_at: t.billing_restricted_at ?? null, has_billing_account: !!t.stripe_customer_id,
  };
  if (!t.stripe_customer_id) return c.json({ ...base, payments: [], open_invoice: null });
  try {
    return c.json({ ...base, ...(await billingHistoryFor(t.stripe_customer_id as string)) });
  } catch (err) {
    console.error('Billing history error:', err instanceof Error ? err.message : err);
    return c.json({ error: "Couldn't load billing history from Stripe." }, 502);
  }
});

// POST /api/admin/tenants/:id/restrict — plan payment failed: Starter now, extras hidden now, owner told what to pay
app.post('/tenants/:id/restrict', async (c) => {
  const id = c.req.param('id');
  const rows = await db`SELECT t.*, u.email AS owner_email FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id WHERE t.id = ${id} LIMIT 1`;
  const t = rows[0];
  if (!t) return c.json({ error: 'Tenant not found' }, 404);
  if (t.plan === 'starter') return c.json({ error: 'This store is already on Starter.' }, 400);
  const previousPlan = t.plan as string;

  const hidden = await restrictForNonPayment(id);
  await logAdminAction(c, 'restrict_for_nonpayment', 'tenant', id, { company_name: t.company_name, previous_plan: previousPlan, hidden_products: hidden.products, hidden_services: hidden.services });
  domainCache.invalidateSlug(t.slug as string);

  let emailed = false;
  if (t.owner_email) {
    const payUrl = t.stripe_customer_id
      ? await openInvoiceFor(t.stripe_customer_id as string).then((i) => i?.pay_url ?? null).catch(() => null)
      : null;
    try {
      await sendPaymentRestriction({
        toEmail: t.owner_email as string, companyName: t.company_name as string, previousPlan,
        hidden, payUrl, billingUrl: `${getBaseUrl()}/dashboard/billing`,
      });
      emailed = true;
    } catch (err) {
      console.error('Restriction email error:', err);
    }
  }
  return c.json({ restricted: true, hidden, emailed });
});

// PATCH /api/admin/tenants/:id
app.patch('/tenants/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const parsed = updateTenantSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }

  const updates = parsed.data;
  const keys = Object.keys(updates);
  if (keys.length === 0) return c.json({ error: 'No updates provided' }, 400);

  const beforeRows = await db`SELECT t.*, u.email, u.first_name, u.last_name FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id WHERE t.id = ${id} LIMIT 1`;
  if (!beforeRows[0]) return c.json({ error: 'Tenant not found' }, 404);
  const before = beforeRows[0];

  const rows = await db`
    UPDATE tenants
    SET ${db(updates as Record<string, unknown>, ...keys)}, updated_at = NOW()
    WHERE id = ${id}
    RETURNING *
  `;
  if (!rows[0]) return c.json({ error: 'Tenant not found' }, 404);

  await logAdminAction(c, 'update_tenant', 'tenant', id, updates);

  // Suspending/reactivating or renaming changes whether/where the custom domain resolves
  domainCache.invalidate(before.custom_domain as string | null);
  domainCache.invalidate(rows[0].custom_domain as string | null);
  domainCache.invalidateSlug(before.slug as string);
  domainCache.invalidateSlug(rows[0].slug as string);

  if (updates.plan && updates.plan !== before.plan) {
    if (updates.plan === 'starter') await markDowngraded(id);
    else await clearDowngrade(id);
  }

  const baseUrl = getBaseUrl();
  const ownerEmail = before.email as string | null;
  if (ownerEmail) {
    const toName = `${before.first_name ?? ''} ${before.last_name ?? ''}`.trim() || ownerEmail;
    const companyName = before.company_name as string;

    if (updates.plan && updates.plan !== before.plan) {
      const PLAN_RANK: Record<string, number> = { starter: 0, pro: 1, business: 2 };
      const wasUpgrade = (PLAN_RANK[updates.plan] ?? 0) > (PLAN_RANK[before.plan as string] ?? 0);
      const fn = wasUpgrade ? sendPlanUpgraded : sendPlanDowngraded;
      fn({ toEmail: ownerEmail, toName, companyName, newPlan: updates.plan, dashboardUrl: `${baseUrl}/dashboard` })
        .catch((err) => console.error('Plan change email error:', err));
    }

    if (updates.is_active === false && before.is_active !== false) {
      sendAccountSuspended({ toEmail: ownerEmail, toName, companyName })
        .catch((err) => console.error('Suspended email error:', err));
    }
    if (updates.is_active === true && before.is_active === false) {
      sendAccountReactivated({ toEmail: ownerEmail, toName, companyName, dashboardUrl: `${baseUrl}/dashboard` })
        .catch((err) => console.error('Reactivated email error:', err));
    }
  }

  return c.json({ tenant: rows[0] });
});

// DELETE /api/admin/tenants/:id
app.delete('/tenants/:id', async (c) => {
  const id = c.req.param('id');
  const rows = await db`SELECT t.company_name, u.email, u.first_name, u.last_name FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id WHERE t.id = ${id} LIMIT 1`;
  if (!rows[0]) return c.json({ error: 'Tenant not found' }, 404);

  // Manually delete in dependency order — some FKs lack CASCADE on older deployments
  await db`DELETE FROM platform_transactions WHERE tenant_id = ${id}`;
  await db`DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ${id})`;
  await db`DELETE FROM order_items WHERE tenant_id = ${id}`;
  await db`DELETE FROM ai_photo_generations WHERE session_id IN (SELECT id FROM ai_photo_sessions WHERE tenant_id = ${id})`;
  await db`DELETE FROM bookings WHERE tenant_id = ${id}`;
  await db`DELETE FROM orders WHERE tenant_id = ${id}`;
  await db`DELETE FROM product_variants WHERE tenant_id = ${id}`;
  await db`DELETE FROM ai_photo_sessions WHERE tenant_id = ${id}`;
  await db`DELETE FROM products WHERE tenant_id = ${id}`;
  await db`DELETE FROM services WHERE tenant_id = ${id}`;
  await db`DELETE FROM staff WHERE tenant_id = ${id}`;
  await db`DELETE FROM customers WHERE tenant_id = ${id}`;
  await db`DELETE FROM page_sections WHERE tenant_id = ${id}`;
  await db`DELETE FROM discount_codes WHERE tenant_id = ${id}`;
  const doomed = await db`SELECT slug, custom_domain, custom_domain_railway_id FROM tenants WHERE id = ${id} LIMIT 1`;
  domainCache.invalidate(doomed[0]?.custom_domain as string | null);
  domainCache.invalidateSlug(doomed[0]?.slug as string | null);
  if (doomed[0]?.custom_domain_railway_id && isRailwayConfigured()) {
    await railwayRemoveDomain(doomed[0].custom_domain_railway_id as string).catch((err) => console.error('Railway domain cleanup failed:', err));
  }
  await db`DELETE FROM tenants WHERE id = ${id}`;
  await logAdminAction(c, 'delete_tenant', 'tenant', id, { company_name: rows[0].company_name });

  return c.json({ deleted: true });
});

// DELETE /api/admin/tenants — delete ALL tenants
app.delete('/tenants', async (c) => {
  const tenants = await db`SELECT id, company_name FROM tenants`;
  for (const t of tenants) {
    await db`DELETE FROM platform_transactions WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ${t.id})`;
    await db`DELETE FROM order_items WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM ai_photo_generations WHERE session_id IN (SELECT id FROM ai_photo_sessions WHERE tenant_id = ${t.id})`;
    await db`DELETE FROM bookings WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM orders WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM product_variants WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM ai_photo_sessions WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM products WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM services WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM staff WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM customers WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM page_sections WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM discount_codes WHERE tenant_id = ${t.id}`;
    await db`DELETE FROM tenants WHERE id = ${t.id}`;
  }
  await logAdminAction(c, 'delete_all_tenants', 'tenant', null, { count: tenants.length });
  return c.json({ deleted: tenants.length });
});

// GET /api/admin/disputes — every customer dispute across stores, open ones first
app.get('/disputes', async (c) => {
  const rows = await db`
    SELECT d.id, d.amount_cents, d.currency, d.reason, d.status, d.evidence_due_by, d.opened_at, d.closed_at,
      d.stripe_dispute_id, d.stripe_account_id, t.company_name, t.id AS tenant_id
    FROM disputes d LEFT JOIN tenants t ON t.id = d.tenant_id
    ORDER BY (d.status IN ('won','lost','warning_closed')), d.evidence_due_by ASC NULLS LAST, d.opened_at DESC
    LIMIT 200
  `;
  return c.json({ disputes: rows });
});

// POST /api/admin/disputes/sync — pull disputes from Stripe now (ones that opened before the webhook events were on)
app.post('/disputes/sync', async (c) => {
  const result = await syncDisputesFromStripe();
  await logAdminAction(c, 'sync_disputes', 'dispute', null, result);
  return c.json(result);
});

// POST /api/admin/disputes/:id/email — email the store about a dispute: the standard reminder, or the admin's own note
app.post('/disputes/:id/email', async (c) => {
  const parsed = z.object({ note: z.string().trim().max(2000).optional() }).safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  const rows = await db`
    SELECT d.*, t.company_name, u.email AS owner_email
    FROM disputes d LEFT JOIN tenants t ON t.id = d.tenant_id LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id
    WHERE d.id = ${c.req.param('id')} LIMIT 1
  `;
  const d = rows[0];
  if (!d) return c.json({ error: 'Dispute not found' }, 404);
  if (!d.owner_email) return c.json({ error: 'This dispute has no store with an email on file.' }, 400);
  const dashboardUrl = `${getBaseUrl()}/dashboard/payouts`;
  try {
    if (parsed.data.note) {
      await sendTenantNote({
        toEmail: d.owner_email as string, companyName: d.company_name as string,
        subject: `About your customer dispute — ${d.company_name as string}`, note: parsed.data.note, buttonText: 'Open Payouts', buttonUrl: dashboardUrl,
      });
    } else {
      await sendTenantDisputeOpened({
        toEmail: d.owner_email as string, companyName: d.company_name as string, amountCents: d.amount_cents as number, currency: d.currency as string,
        reasonText: disputeReasonText(d.reason as string | null), dueBy: d.evidence_due_by ? new Date(d.evidence_due_by as string).toISOString() : null, dashboardUrl,
      });
    }
  } catch (err) {
    console.error('Dispute email error:', err);
    return c.json({ error: "The email couldn't be sent. Try again." }, 502);
  }
  await logAdminAction(c, 'email_dispute', 'dispute', d.id as string, { company_name: d.company_name, custom_note: !!parsed.data.note });
  return c.json({ sent: true });
});

// GET /api/admin/audit-log?action=&admin_email=&target_type=&date_from=&date_to=&page=
app.get('/audit-log', async (c) => {
  const q = (k: string) => c.req.query(k) || undefined;
  const page = Math.max(0, parseInt(c.req.query('page') ?? '0', 10) || 0);
  const PAGE_SIZE = 50;

  const conditions = [db`1=1`];
  if (q('action')) conditions.push(db`l.action = ${q('action')!}`);
  if (q('admin_email')) conditions.push(db`l.admin_email = ${q('admin_email')!}`);
  if (q('target_type')) conditions.push(db`l.target_type = ${q('target_type')!}`);
  if (q('date_from')) conditions.push(db`l.created_at >= ${q('date_from')!}::date`);
  if (q('date_to')) conditions.push(db`l.created_at < (${q('date_to')!}::date + 1)`);
  const whereClause = conditions.reduce((acc, cond) => db`${acc} AND ${cond}`);

  // target_label: who/what the action was done to, in words (kept from the log itself when the target is gone)
  const logs = await db`
    SELECT l.*,
      CASE l.target_type
        WHEN 'tenant' THEN COALESCE((SELECT t.company_name FROM tenants t WHERE t.id::text = l.target_id), l.details->>'company_name')
        WHEN 'platform_coupon' THEN COALESCE(l.details->>'code', (SELECT pc.code FROM platform_coupons pc WHERE pc.id::text = l.target_id))
        WHEN 'order' THEN (SELECT '#' || o.order_number FROM orders o WHERE o.id::text = l.target_id)
        WHEN 'booking' THEN (SELECT s.name FROM bookings b JOIN services s ON s.id = b.service_id WHERE b.id::text = l.target_id)
        ELSE NULL
      END AS target_label
    FROM admin_audit_log l
    WHERE ${whereClause}
    ORDER BY l.created_at DESC
    LIMIT ${PAGE_SIZE} OFFSET ${page * PAGE_SIZE}
  `;

  const [actions, admins] = await Promise.all([
    db`SELECT DISTINCT action FROM admin_audit_log ORDER BY action`,
    db`SELECT DISTINCT admin_email FROM admin_audit_log ORDER BY admin_email`,
  ]);

  return c.json({
    logs,
    page,
    page_size: PAGE_SIZE,
    filters: { actions: actions.map((r) => r.action), admins: admins.map((r) => r.admin_email) },
  });
});

// GET /api/admin/transactions?tenant_id=&reference_type=&date_from=&date_to=&page=
// Every sale / refund in the ledger, newest first, 50 per page, with totals for the whole filter (not just the page).
app.get('/transactions', async (c) => {
  const tenantId = c.req.query('tenant_id');
  const referenceType = c.req.query('reference_type');
  const dateFrom = c.req.query('date_from');
  const dateTo = c.req.query('date_to');
  const page = Math.max(0, parseInt(c.req.query('page') ?? '0', 10) || 0);
  const PAGE_SIZE = 50;

  const conditions = [db`1=1`];
  if (tenantId) conditions.push(db`pt.tenant_id = ${tenantId}`);
  if (referenceType) conditions.push(db`pt.reference_type = ${referenceType}`);
  if (dateFrom) conditions.push(db`pt.created_at >= ${dateFrom}::date`);
  if (dateTo) conditions.push(db`pt.created_at < (${dateTo}::date + 1)`);
  const whereClause = conditions.reduce((acc, cond) => db`${acc} AND ${cond}`);

  const transactions = await db`
    SELECT pt.*, t.company_name, t.slug, t.currency,
      CASE pt.reference_type
        WHEN 'order' THEN (SELECT '#' || o.order_number FROM orders o WHERE o.id = pt.reference_id)
        WHEN 'booking' THEN (SELECT s.name FROM bookings b JOIN services s ON s.id = b.service_id WHERE b.id = pt.reference_id)
        ELSE 'AI photo'
      END AS reference_label,
      CASE pt.reference_type
        WHEN 'order' THEN (SELECT o.customer_name FROM orders o WHERE o.id = pt.reference_id)
        WHEN 'booking' THEN (SELECT b.customer_name FROM bookings b WHERE b.id = pt.reference_id)
        ELSE NULL
      END AS customer_name,
      EXISTS (SELECT 1 FROM platform_transactions r WHERE r.refund_of = pt.id) AS refunded
    FROM platform_transactions pt
    JOIN tenants t ON t.id = pt.tenant_id
    WHERE ${whereClause}
    ORDER BY pt.created_at DESC
    LIMIT ${PAGE_SIZE} OFFSET ${page * PAGE_SIZE}
  `;

  const [summary] = await db`
    SELECT
      COUNT(*) FILTER (WHERE pt.gross_amount_cents > 0)::int AS sales_count,
      COUNT(*) FILTER (WHERE pt.gross_amount_cents < 0)::int AS refund_count,
      COALESCE(SUM(pt.gross_amount_cents), 0)::bigint AS gross_cents,
      COALESCE(SUM(pt.platform_fee_cents), 0)::bigint AS platform_fee_cents,
      COALESCE(SUM(pt.stripe_fee_cents), 0)::bigint AS stripe_fee_cents,
      COALESCE(SUM(pt.net_to_tenant_cents), 0)::bigint AS net_to_tenant_cents
    FROM platform_transactions pt
    WHERE ${whereClause}
  `;

  return c.json({ transactions, summary, page, page_size: PAGE_SIZE });
});

// ─── Milestone flyer preview (try a store's flyer without a real sale) ──────

app.get('/milestone-preview/products', async (c) => {
  const tenantId = c.req.query('tenant_id');
  if (!tenantId) return c.json({ error: 'tenant_id is required' }, 400);
  const products = await db`SELECT id, name, 'order' AS type, (image_keys->>0 IS NOT NULL) AS has_image FROM products WHERE tenant_id = ${tenantId} ORDER BY created_at DESC LIMIT 100`;
  const services = await db`SELECT id, name, 'booking' AS type, (image_keys->>0 IS NOT NULL) AS has_image FROM services WHERE tenant_id = ${tenantId} ORDER BY created_at DESC LIMIT 100`;
  return c.json({ items: [...products, ...services] });
});

const milestonePreviewSchema = z.object({
  tenant_id: z.string().uuid(),
  item: z.object({ type: z.enum(['order', 'booking']), id: z.string().uuid() }).nullable().optional(),
  send_email: z.boolean().optional(),
  /** 0 = the look for this kind of business, 1-3 = the other layouts */
  variant: z.number().int().min(0).max(3).optional(),
});

// POST /api/admin/milestone-preview — make the first-sale flyers for any store; optionally email the test to the admin
app.post('/milestone-preview', async (c) => {
  const parsed = milestonePreviewSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  const { tenant_id, item: chosen, send_email, variant } = parsed.data;

  const trows = await db`SELECT id, company_name FROM tenants WHERE id = ${tenant_id} LIMIT 1`;
  const t = trows[0];
  if (!t) return c.json({ error: 'Store not found' }, 404);
  // A chosen product/service, else the newest product with a photo, else the newest service (stores that only take bookings)
  let kind: 'order' | 'booking' = chosen?.type ?? 'order';
  let prows = chosen
    ? await db`SELECT name, image_keys->>0 AS image FROM ${db(chosen.type === 'booking' ? 'services' : 'products')} WHERE id = ${chosen.id} AND tenant_id = ${tenant_id} LIMIT 1`
    : await db`SELECT name, image_keys->>0 AS image FROM products WHERE tenant_id = ${tenant_id} AND image_keys->>0 IS NOT NULL ORDER BY created_at DESC LIMIT 1`;
  if (!chosen && !prows[0]) {
    prows = await db`SELECT name, image_keys->>0 AS image FROM services WHERE tenant_id = ${tenant_id} ORDER BY (image_keys->>0 IS NOT NULL) DESC, created_at DESC LIMIT 1`;
    if (prows[0]) kind = 'booking';
  }
  const item = prows[0] ?? null;

  let keys: Record<string, string>;
  try {
    const store = await loadFlyerStore(tenant_id, kind, (item?.name as string) ?? null, (item?.image as string) ?? null);
    if (!store) return c.json({ error: 'Store not found' }, 404);
    keys = await renderFlyerSet(store, `milestones/${tenant_id}/preview-${Date.now()}`, variant ?? 0);
  } catch (err) {
    return c.json({ error: `Flyer generation failed: ${err instanceof Error ? err.message : String(err)}` }, 502);
  }
  const flyers = await Promise.all(FLYER_FORMATS.filter((f) => keys[f.id]).map(async (f) => ({ format: f.id, label: f.label, url: await getSignedFileUrl(keys[f.id]) })));

  let emailed_to: string | null = null;
  if (send_email) {
    const adminEmail = (c as unknown as { get: (k: string) => unknown }).get('adminEmail') as string;
    const base = getBaseUrl();
    try {
      await sendFirstSaleMilestone({
        toEmail: adminEmail, toName: adminEmail.split('@')[0], companyName: t.company_name as string, itemName: (item?.name as string) ?? null,
        dashboardUrl: `${base}/dashboard`, settingsUrl: `${base}/dashboard/settings`, hasFlyers: true, preview: true, kind,
      });
      emailed_to = adminEmail;
    } catch (err) {
      return c.json({ flyers, item_name: item?.name ?? null, email_error: err instanceof Error ? err.message : String(err) });
    }
  }
  await logAdminAction(c, 'milestone_preview', 'tenant', tenant_id, { emailed_to });
  return c.json({ flyers, item_name: item?.name ?? null, emailed_to });
});

// GET /api/admin/milestone-send/info?tenant_id= — the store's first sale and whether its flyer was already sent
app.get('/milestone-send/info', async (c) => {
  const tenantId = c.req.query('tenant_id');
  if (!tenantId) return c.json({ error: 'tenant_id is required' }, 400);
  const info = await firstSaleInfo(tenantId);
  if (!info) return c.json({ error: 'Store not found' }, 404);
  return c.json(info);
});

// POST /api/admin/milestone-send — make the first-sale flyer and email it to the store's owner now
app.post('/milestone-send', async (c) => {
  const parsed = z.object({ tenant_id: z.string().uuid() }).safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Invalid request body' }, 400);
  const result = await sendFirstSaleToOwner(parsed.data.tenant_id);
  if (!result.ok) return c.json({ error: result.error }, 400);
  await logAdminAction(c, 'milestone_send', 'tenant', parsed.data.tenant_id, { emailed_to: result.emailed_to });
  return c.json(result);
});

const refundSchema = z.object({
  transaction_id: z.string().uuid(),
});

// POST /api/admin/refunds — refund the order/booking associated with a platform transaction
app.post('/refunds', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = refundSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const { transaction_id } = parsed.data;

  const txRows = await db`SELECT * FROM platform_transactions WHERE id = ${transaction_id} LIMIT 1`;
  const tx = txRows[0];
  if (!tx) return c.json({ error: 'Transaction not found' }, 404);
  if ((tx.gross_amount_cents as number) <= 0) {
    return c.json({ error: 'This transaction has already been refunded' }, 400);
  }
  const already = await db`SELECT 1 FROM platform_transactions WHERE refund_of = ${transaction_id} LIMIT 1`;
  if (already[0]) return c.json({ error: 'This transaction has already been refunded' }, 400);

  const referenceType = tx.reference_type as string;
  const table = referenceType === 'order' ? 'orders' : 'bookings';

  const refRows = await db`
    SELECT * FROM ${db(table)} WHERE id = ${tx.reference_id} AND tenant_id = ${tx.tenant_id} LIMIT 1
  `;
  const record = refRows[0];
  if (!record) return c.json({ error: `${referenceType} not found` }, 404);
  if (!record.stripe_payment_intent_id) {
    return c.json({ error: 'No payment intent found for this transaction' }, 400);
  }

  let refund;
  let directCharge = false;
  try {
    const owner = await db`SELECT stripe_account_id FROM tenants WHERE id = ${tx.tenant_id} LIMIT 1`;
    const result = await refundStorePayment(record.stripe_payment_intent_id as string, (owner[0]?.stripe_account_id as string | null) ?? null);
    refund = result.refund;
    directCharge = result.direct;
  } catch (err) {
    return c.json({ error: `Stripe refund failed: ${String(err)}` }, 502);
  }

  if (referenceType === 'order') {
    await db`UPDATE orders SET status = 'refunded', updated_at = NOW() WHERE id = ${tx.reference_id}`;
  } else {
    await db`UPDATE bookings SET status = 'cancelled', updated_at = NOW() WHERE id = ${tx.reference_id}`;
  }

  await db`
    INSERT INTO platform_transactions (
      tenant_id, reference_id, reference_type, gross_amount_cents,
      platform_fee_cents, stripe_fee_cents, net_to_tenant_cents, stripe_transfer_id, refund_of
    ) VALUES (
      ${tx.tenant_id}, ${tx.reference_id}, ${referenceType},
      ${-(tx.gross_amount_cents as number)}, ${-(tx.platform_fee_cents as number)},
      ${directCharge ? 0 : -(tx.stripe_fee_cents as number)},
      ${directCharge ? -((tx.gross_amount_cents as number) - (tx.platform_fee_cents as number)) : -(tx.net_to_tenant_cents as number)}, ${refund.id}, ${transaction_id}
    )
  `;

  // Direct charge: Stripe keeps its processing fee on a refund, so the store is out that amount (net stays -stripe fee)
  await logAdminAction(c, 'refund', referenceType, tx.reference_id as string, {
    transaction_id,
    refund_id: refund.id,
    amount_cents: tx.gross_amount_cents,
  });

  // Notify customer and admin — best-effort
  const tenantRows = await db`SELECT company_name FROM tenants WHERE id = ${tx.tenant_id} LIMIT 1`;
  const companyName = (tenantRows[0]?.company_name as string) ?? 'the business';
  const amountCents = tx.gross_amount_cents as number;

  if (referenceType === 'order') {
    Promise.all([
      sendOrderRefunded({
        toEmail: record.customer_email as string,
        toName: record.customer_name as string,
        orderNumber: record.order_number as string,
        totalCents: amountCents,
        companyName,
      }),
      sendAdminRefund({ companyName, referenceType, referenceId: tx.reference_id as string, amountCents }),
    ]).catch((err) => console.error('Refund email error:', err));
  } else {
    const svcRows = await db`SELECT name FROM services WHERE id = ${record.service_id} LIMIT 1`;
    const serviceName = (svcRows[0]?.name as string) ?? 'your appointment';
    Promise.all([
      sendBookingRefunded({
        toEmail: record.customer_email as string,
        toName: record.customer_name as string,
        serviceName,
        amountCents,
        companyName,
      }),
      sendAdminRefund({ companyName, referenceType, referenceId: tx.reference_id as string, amountCents }),
    ]).catch((err) => console.error('Refund email error:', err));
  }

  return c.json({ refunded: true, refund_id: refund.id });
});

const planConfigSchema = z.object({
  name: z.string().min(1),
  price_cents: z.number().int().min(0),
  product_limit: z.number().int().min(0).nullable(),
  service_limit: z.number().int().min(0).nullable(),
  ai_credits: z.number().int().min(0),
  platform_fee_percent: z.number().min(0).max(1).nullable().optional(),
  platform_fee_fixed_cents: z.number().int().min(0).nullable().optional(),
});

const platformSettingsSchema = z.object({
  plans: z.object({
    starter: planConfigSchema,
    pro: planConfigSchema,
    business: planConfigSchema,
  }),
  ai_photo_cost_cents: z.number().int().min(0),
  platform_fee_percent: z.number().min(0).max(1),
  platform_fee_fixed_cents: z.number().int().min(0),
});

// GET /api/admin/settings
app.get('/settings', async (c) => {
  return c.json({ settings: await getPlatformSettings(), defaults: DEFAULT_PLATFORM_SETTINGS });
});

// PUT /api/admin/settings
app.put('/settings', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = platformSettingsSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }

  // A client that doesn't send the per-plan fee fields (undefined) keeps the current ones; explicit null = "use the platform default"
  const current = await getPlatformSettings();
  const keep = <T,>(sent: T | null | undefined, now: T | null): T | null => (sent === undefined ? now : sent);
  const plans = Object.fromEntries(
    (['starter', 'pro', 'business'] as const).map((id) => [id, {
      ...parsed.data.plans[id],
      platform_fee_percent: keep(parsed.data.plans[id].platform_fee_percent, current.plans[id].platform_fee_percent),
      platform_fee_fixed_cents: keep(parsed.data.plans[id].platform_fee_fixed_cents, current.plans[id].platform_fee_fixed_cents),
    }]),
  ) as PlatformSettings['plans'];
  const next: PlatformSettings = { ...parsed.data, plans };

  await savePlatformSettings(next);
  await logAdminAction(c, 'update_settings', 'platform_settings', null, next as unknown as Record<string, unknown>);

  return c.json({ settings: next });
});

// GET /api/admin/coupons
app.get('/coupons', async (c) => {
  const coupons = await db`SELECT * FROM platform_coupons ORDER BY created_at DESC`;
  return c.json({ coupons });
});

const createCouponSchema = z.object({
  code: z.string().min(1).max(40),
  type: z.enum(['percentage', 'fixed']),
  value: z.number().int().min(1),
  applies_to_plan: z.enum(['starter', 'pro', 'business']).nullable().optional(),
  max_redemptions: z.number().int().min(1).nullable().optional(),
  expires_at: z.string().datetime().nullable().optional(),
});

// POST /api/admin/coupons
app.post('/coupons', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = createCouponSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;

  const code = d.code.trim().toUpperCase();
  const existing = await db`SELECT id FROM platform_coupons WHERE code = ${code} LIMIT 1`;
  if (existing[0]) return c.json({ error: 'A coupon with this code already exists' }, 409);

  const rows = await db`
    INSERT INTO platform_coupons (code, type, value, applies_to_plan, max_redemptions, expires_at)
    VALUES (${code}, ${d.type}, ${d.value}, ${d.applies_to_plan ?? null}, ${d.max_redemptions ?? null}, ${d.expires_at ?? null})
    RETURNING *
  `;

  await logAdminAction(c, 'create_coupon', 'platform_coupon', rows[0].id as string, { code });

  return c.json({ coupon: rows[0] }, 201);
});

const updateCouponSchema = z.object({
  is_active: z.boolean().optional(),
});

// PATCH /api/admin/coupons/:id
app.patch('/coupons/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const parsed = updateCouponSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const updates = parsed.data;
  const keys = Object.keys(updates);
  if (keys.length === 0) return c.json({ error: 'No updates provided' }, 400);

  const rows = await db`
    UPDATE platform_coupons SET ${db(updates as Record<string, unknown>, ...keys)} WHERE id = ${id} RETURNING *
  `;
  if (!rows[0]) return c.json({ error: 'Coupon not found' }, 404);

  await logAdminAction(c, 'update_coupon', 'platform_coupon', id, updates);

  return c.json({ coupon: rows[0] });
});

// DELETE /api/admin/coupons/:id
app.delete('/coupons/:id', async (c) => {
  const id = c.req.param('id');
  const rows = await db`DELETE FROM platform_coupons WHERE id = ${id} RETURNING id`;
  if (!rows[0]) return c.json({ error: 'Coupon not found' }, 404);

  await logAdminAction(c, 'delete_coupon', 'platform_coupon', id);

  return c.json({ deleted: true });
});

// POST /api/admin/tenants/:id/impersonate — generate a short-lived token to act as this tenant
app.post('/tenants/:id/impersonate', async (c) => {
  const id = c.req.param('id');
  const rows = await db`SELECT id, company_name, slug FROM tenants WHERE id = ${id} LIMIT 1`;
  if (!rows[0]) return c.json({ error: 'Tenant not found' }, 404);

  await logAdminAction(c, 'impersonate_start', 'tenant', id, {
    company_name: rows[0].company_name,
  });

  const adminEmail = (c as unknown as { get: (k: string) => unknown }).get('adminEmail') as string;
  const token = generateImpersonationToken(id, adminEmail);

  return c.json({ token, tenant: rows[0] });
});

const createTenantSchema = z.object({
  company_name: z.string().min(1).max(200),
  slug: z.string().min(1).max(80).regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers, and hyphens only'),
  mode: z.enum(['store', 'book', 'both']).default('both'),
  theme_id: z.enum(['editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft','lens','barber','studio','ink','roster']).default('editorial'),
  brand_color: z.string().optional(),
  city: z.string().optional(),
  industry: z.string().optional(),
  plan: z.enum(['starter', 'pro', 'business']).default('starter'),
});

// POST /api/admin/tenants — create an unclaimed tenant on behalf of a client
app.post('/tenants', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = createTenantSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;

  const existing = await db`SELECT id FROM tenants WHERE slug = ${d.slug} LIMIT 1`;
  if (existing[0]) return c.json({ error: 'A tenant with this slug already exists' }, 409);

  const adminEmailAddr = (c as unknown as { get: (k: string) => unknown }).get('adminEmail') as string;

  const rows = await db`
    INSERT INTO tenants (
      slug, company_name, mode, theme_id, brand_color, city, industry, plan,
      created_by_admin, admin_created_by, wizard_completed
    ) VALUES (
      ${d.slug}, ${d.company_name}, ${d.mode}, ${d.theme_id},
      ${d.brand_color ?? '#3D4F7C'}, ${d.city ?? null}, ${d.industry ?? null}, ${d.plan},
      TRUE, ${adminEmailAddr}, TRUE
    )
    RETURNING *
  `;

  await logAdminAction(c, 'create_tenant', 'tenant', rows[0].id as string, {
    company_name: d.company_name, slug: d.slug, mode: d.mode,
  });

  return c.json({ tenant: rows[0] }, 201);
});

const inviteSchema = z.object({
  invite_email: z.string().email(),
});

// POST /api/admin/tenants/:id/invite — generate (or re-send) a client claim invite
app.post('/tenants/:id/invite', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const parsed = inviteSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const { invite_email } = parsed.data;

  const rows = await db`SELECT id, company_name FROM tenants WHERE id = ${id} LIMIT 1`;
  if (!rows[0]) return c.json({ error: 'Tenant not found' }, 404);
  const tenant = rows[0];

  // Expire any existing unclaimed invites for this tenant
  await db`
    UPDATE tenant_invites
    SET expires_at = NOW()
    WHERE tenant_id = ${id} AND claimed_at IS NULL
  `;

  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await db`
    INSERT INTO tenant_invites (tenant_id, invite_email, token, expires_at)
    VALUES (${id}, ${invite_email}, ${token}, ${expiresAt})
  `;

  const baseUrl = getBaseUrl();
  const claimUrl = `${baseUrl}/claim/${token}`;
  const adminEmailAddr = (c as unknown as { get: (k: string) => unknown }).get('adminEmail') as string;

  // Wait for the email: the admin is told "sent" only when it really went out
  try {
    await sendInvite({
      toEmail: invite_email,
      companyName: tenant.company_name as string,
      inviteUrl: claimUrl,
    });
  } catch (err) {
    console.error('Invite email error:', err);
    await logAdminAction(c, 'send_invite_failed', 'tenant', id, { invite_email, admin: adminEmailAddr }).catch(() => undefined);
    // The invite itself exists, so the admin can still share the link by hand
    return c.json({
      error: `The invite email could not be sent to ${invite_email}. You can share this link yourself instead: ${claimUrl}`,
      email_sent: false,
      invite_email,
      claim_url: claimUrl,
      expires_at: expiresAt,
    }, 502);
  }

  await logAdminAction(c, 'send_invite', 'tenant', id, {
    invite_email, admin: adminEmailAddr,
  });

  return c.json({ invite_email, claim_url: claimUrl, expires_at: expiresAt, email_sent: true });
});

// GET /api/admin/tenants/:id/invites — list invites for a tenant
app.get('/tenants/:id/invites', async (c) => {
  const id = c.req.param('id');
  const invites = await db`
    SELECT id, invite_email, expires_at, claimed_at, claimed_by, created_at
    FROM tenant_invites
    WHERE tenant_id = ${id}
    ORDER BY created_at DESC
  `;
  return c.json({ invites });
});

export default app;
