import { db } from '../db/client';
import { getPlanLimits } from './settings';

/** Days a store keeps everything live after its paid plan ends, before items over the Starter limits are hidden. */
export const GRACE_DAYS = 14;

/** A paid plan just ended: start the grace period (kept if one is already running). */
export async function markDowngraded(tenantId: string): Promise<void> {
  await db`UPDATE tenants SET downgraded_at = COALESCE(downgraded_at, NOW()), updated_at = NOW() WHERE id = ${tenantId}`;
}

/** The store is on a paid plan again: end any grace period and bring back everything we hid. */
export async function clearDowngrade(tenantId: string): Promise<void> {
  await db`
    UPDATE tenants SET downgraded_at = NULL, downgrade_notified_at = NULL, downgrade_reminded_at = NULL, downgrade_enforced_at = NULL, billing_restricted_at = NULL
    WHERE id = ${tenantId} AND (downgraded_at IS NOT NULL OR billing_restricted_at IS NOT NULL)
  `;
  await db`UPDATE products SET is_active = TRUE, plan_hidden = FALSE, updated_at = NOW() WHERE tenant_id = ${tenantId} AND plan_hidden`;
  await db`UPDATE services SET is_active = TRUE, plan_hidden = FALSE, updated_at = NOW() WHERE tenant_id = ${tenantId} AND plan_hidden`;
}

export interface LimitStatus {
  active: boolean; // the banner should show
  restricted: boolean; // an admin restricted the store because its plan payment failed
  graceEndsAt: string | null;
  hidingStarted: boolean;
  products: { live: number; limit: number | null; hidden: number };
  services: { live: number; limit: number | null; hidden: number };
  overBy: { products: number; services: number };
}

export async function limitStatus(tenant: { id: string; plan: string }): Promise<LimitStatus> {
  const [t] = await db`SELECT downgraded_at, downgrade_enforced_at, billing_restricted_at FROM tenants WHERE id = ${tenant.id} LIMIT 1`;
  const limits = await getPlanLimits(tenant.plan);
  const [p] = await db`SELECT COUNT(*) FILTER (WHERE is_active) AS live, COUNT(*) FILTER (WHERE plan_hidden) AS hidden FROM products WHERE tenant_id = ${tenant.id}`;
  const [s] = await db`SELECT COUNT(*) FILTER (WHERE is_active) AS live, COUNT(*) FILTER (WHERE plan_hidden) AS hidden FROM services WHERE tenant_id = ${tenant.id}`;
  const products = { live: Number(p.live), limit: limits.product, hidden: Number(p.hidden) };
  const services = { live: Number(s.live), limit: limits.service, hidden: Number(s.hidden) };
  const over = (x: { live: number; limit: number | null }) => (x.limit == null ? 0 : Math.max(0, x.live - x.limit));
  const overBy = { products: over(products), services: over(services) };
  const downgradedAt = t?.downgraded_at ? new Date(t.downgraded_at as string) : null;
  const graceEnds = downgradedAt ? new Date(downgradedAt.getTime() + GRACE_DAYS * 86_400_000) : null;
  const restricted = tenant.plan === 'starter' && !!t?.billing_restricted_at;
  const active = restricted || tenant.plan === 'starter' && !!downgradedAt && (overBy.products > 0 || overBy.services > 0 || products.hidden > 0 || services.hidden > 0);
  return { active, restricted, graceEndsAt: graceEnds ? graceEnds.toISOString() : null, hidingStarted: !!graceEnds && graceEnds.getTime() <= Date.now(), products, services, overBy };
}

/**
 * Switches off the items beyond the plan limit. Which ones stay live follows the order the owner already controls:
 * featured first, then their drag-to-reorder list, then oldest. (Items they switched off themselves don't count.)
 */
export async function hideExcess(tenantId: string, plan: string): Promise<{ products: number; services: number }> {
  const limits = await getPlanLimits(plan);
  let products = 0;
  let services = 0;
  if (limits.product != null) {
    const r = await db`
      UPDATE products SET is_active = FALSE, plan_hidden = TRUE, updated_at = NOW()
      WHERE tenant_id = ${tenantId} AND is_active AND id NOT IN (
        SELECT id FROM products WHERE tenant_id = ${tenantId} AND is_active
        ORDER BY is_featured DESC, sort_order ASC, created_at ASC LIMIT ${limits.product}
      ) RETURNING id`;
    products = r.length;
  }
  if (limits.service != null) {
    const r = await db`
      UPDATE services SET is_active = FALSE, plan_hidden = TRUE, updated_at = NOW()
      WHERE tenant_id = ${tenantId} AND is_active AND id NOT IN (
        SELECT id FROM services WHERE tenant_id = ${tenantId} AND is_active
        ORDER BY is_featured DESC, sort_order ASC, created_at ASC LIMIT ${limits.service}
      ) RETURNING id`;
    services = r.length;
  }
  return { products, services };
}

/** Can the owner switch another item back on? Not once the plan's live limit is reached. */
export async function canGoLive(tenant: { id: string; plan: string }, kind: 'product' | 'service'): Promise<{ ok: true } | { ok: false; limit: number }> {
  const limit = (await getPlanLimits(tenant.plan))[kind];
  if (limit == null) return { ok: true };
  const [row] = kind === 'product'
    ? await db`SELECT COUNT(*) AS n FROM products WHERE tenant_id = ${tenant.id} AND is_active`
    : await db`SELECT COUNT(*) AS n FROM services WHERE tenant_id = ${tenant.id} AND is_active`;
  const [t] = await db`SELECT downgrade_enforced_at FROM tenants WHERE id = ${tenant.id} LIMIT 1`;
  // Only strict after hiding has started; before that, the grace period lets everything stay live
  if (!t?.downgrade_enforced_at) return { ok: true };
  return Number(row.n) + 1 > limit ? { ok: false, limit } : { ok: true };
}

/**
 * An admin restricts a store whose plan payment failed: Starter right now (no grace period), items over the Starter limits
 * hidden at once. The Stripe subscription is left alone, so paying the outstanding invoice restores the plan and the items.
 */
export async function restrictForNonPayment(tenantId: string): Promise<{ products: number; services: number }> {
  await db`
    UPDATE tenants SET plan = 'starter', billing_restricted_at = NOW(),
      downgraded_at = LEAST(COALESCE(downgraded_at, NOW()), NOW() - make_interval(days => ${GRACE_DAYS})),
      downgrade_notified_at = NOW(), downgrade_reminded_at = NOW(), downgrade_enforced_at = NOW(), updated_at = NOW()
    WHERE id = ${tenantId}
  `;
  return hideExcess(tenantId, 'starter');
}
