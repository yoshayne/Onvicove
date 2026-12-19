import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { requireAuth } from '../middleware/clerk';
import { requireTenant } from '../middleware/tenant';
import { orderSchema, reorderRows, nextSortOrder } from '../services/ordering';

import { enrichWithUrls } from '../services/storage';
import { checkItemLimit } from '../services/settings';
import { canGoLive } from '../services/planLimits';
import { ensureStorefrontSection } from '../services/storefrontSections';
import { attachOptions, saveOptions, optionsBlockedForPlan } from '../services/serviceOptions';

const app = new Hono();

const serviceSchema = z.object({
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  price_cents: z.number().int().min(0),
  duration_minutes: z.number().int().min(1),
  buffer_minutes: z.number().int().min(0).optional(),
  max_bookings_per_slot: z.number().int().min(1).optional(),
  image_keys: z.array(z.string()).optional(),
  category: z.string().nullable().optional(),
  is_active: z.boolean().optional(),
  is_featured: z.boolean().optional(),
  requires_deposit: z.boolean().optional(),
  deposit_cents: z.number().int().nullable().optional(),
  sort_order: z.number().int().optional(),
  /** 'recurring' = billed monthly until cancelled */
  billing_type: z.enum(['one_time', 'recurring']).optional(),
  recurring_kind: z.enum(['membership', 'appointment']).nullable().optional(),
  appointment_frequency: z.enum(['weekly', 'biweekly']).nullable().optional(),
  /** Choices under this service (e.g. Kids / Adult), each with its own price and length. Replaces the saved list. */
  options: z.array(z.object({
    id: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(80),
    price_cents: z.number().int().min(0),
    duration_minutes: z.number().int().min(1).max(1440),
  })).max(12).optional(),
});

/** Make the recurring settings consistent: a one-time service has none; an appointment plan needs a frequency */
function normalizeRecurring<T extends { billing_type?: string; recurring_kind?: string | null; appointment_frequency?: string | null }>(d: T): T {
  if (d.billing_type === 'one_time') return { ...d, recurring_kind: null, appointment_frequency: null };
  if (d.billing_type === 'recurring') {
    const kind = d.recurring_kind ?? 'membership';
    return { ...d, recurring_kind: kind, appointment_frequency: kind === 'appointment' ? (d.appointment_frequency ?? 'weekly') : null };
  }
  return d;
}

const updateServiceSchema = serviceSchema.partial();

app.use('*', requireAuth, requireTenant);

// PUT /api/services/order — save the owner's order of the list
app.put('/order', async (c) => {
  const tenant = c.get('tenant') as { id: string };
  const parsed = orderSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Invalid request body' }, 400);
  await reorderRows('services', tenant.id, parsed.data.ids);
  return c.json({ success: true });
});

// GET /api/services
app.get('/', async (c) => {
  const tenant = c.get('tenant') as { id: string };
  const rows = await db`
    SELECT * FROM services
    WHERE tenant_id = ${tenant.id}
    ORDER BY sort_order ASC, created_at DESC
  `;
  const enriched = await attachOptions(await Promise.all(rows.map((r) => enrichWithUrls(r))));
  return c.json({ services: enriched });
});

// GET /api/services/:id
app.get('/:id', async (c) => {
  const tenant = c.get('tenant') as { id: string };
  const id = c.req.param('id');
  const rows = await db`
    SELECT * FROM services WHERE id = ${id} AND tenant_id = ${tenant.id} LIMIT 1
  `;
  if (!rows[0]) return c.json({ error: 'Service not found' }, 404);
  return c.json({ service: (await attachOptions([await enrichWithUrls(rows[0])]))[0] });
});

// POST /api/services
app.post('/', async (c) => {
  const tenant = c.get('tenant') as { id: string; plan: string };
  const body = await c.req.json().catch(() => ({}));
  const parsed = serviceSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = normalizeRecurring(parsed.data);

  const limit = await checkItemLimit(tenant, 'service');
  if (!limit.ok) {
    return c.json({ error: `Your plan allows up to ${limit.limit} services. Upgrade your plan to add more.` }, 402);
  }

  if (d.billing_type === 'recurring') {
    const rl = await checkItemLimit(tenant, 'recurring');
    if (!rl.ok) return c.json({ error: `Your plan allows ${rl.limit} recurring service${rl.limit === 1 ? '' : 's'}. Upgrade to offer more.` }, 402);
  }

  const { options: newOptions, ...serviceFields } = d;
  if (optionsBlockedForPlan(tenant.plan, newOptions?.length ?? 0, 0)) return c.json({ error: 'Service options are on the Pro and Business plans. Upgrade to offer choices like Kids / Adult.' }, 402);
  const rows = await db`
    INSERT INTO services (
      tenant_id, name, description, price_cents, duration_minutes, buffer_minutes,
      max_bookings_per_slot, image_keys, category, is_active, is_featured,
      requires_deposit, deposit_cents, sort_order, billing_type, recurring_kind, appointment_frequency
    ) VALUES (
      ${tenant.id}, ${d.name}, ${d.description ?? null}, ${d.price_cents}, ${d.duration_minutes},
      ${d.buffer_minutes ?? 0}, ${d.max_bookings_per_slot ?? 1}, ${db.json((d.image_keys ?? []) as never)},
      ${d.category ?? null}, ${d.is_active ?? true}, ${d.is_featured ?? false},
      ${d.requires_deposit ?? false}, ${d.deposit_cents ?? null}, ${d.sort_order ?? nextSortOrder('services', tenant.id)},
      ${d.billing_type ?? 'one_time'}, ${d.recurring_kind ?? null}, ${d.appointment_frequency ?? null}
    )
    RETURNING *
  `;

  if (newOptions?.length && d.billing_type !== 'recurring') await saveOptions(tenant.id, rows[0].id as string, newOptions);
  await ensureStorefrontSection(tenant.id, 'services').catch((err) => console.error('ensureStorefrontSection:', err));

  return c.json({ service: (await attachOptions([await enrichWithUrls(rows[0])]))[0] }, 201);
});

// PATCH /api/services/:id
app.patch('/:id', async (c) => {
  const tenant = c.get('tenant') as { id: string; plan: string };
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const parsed = updateServiceSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }

  const d = normalizeRecurring(parsed.data);
  if (d.billing_type === 'recurring') {
    // Turning an existing service into a recurring one counts against the plan's limit (a service already recurring does not)
    const cur = await db`SELECT billing_type FROM services WHERE id = ${id} AND tenant_id = ${tenant.id} LIMIT 1`;
    if (cur[0] && cur[0].billing_type !== 'recurring') {
      const rl = await checkItemLimit(tenant as { id: string; plan: string }, 'recurring');
      if (!rl.ok) return c.json({ error: `Your plan allows ${rl.limit} recurring service${rl.limit === 1 ? '' : 's'}. Upgrade to offer more.` }, 402);
    }
  }
  const { options: patchOptions, ...patchFields } = d;
  if (patchOptions) {
    const [{ count }] = await db`SELECT COUNT(*)::int AS count FROM service_options WHERE service_id = ${id} AND tenant_id = ${tenant.id}`;
    if (optionsBlockedForPlan(tenant.plan, patchOptions.length, count as number)) return c.json({ error: 'Service options are on the Pro and Business plans. Upgrade to add more choices.' }, 402);
  }
  const updates: Record<string, unknown> = { ...patchFields };
  if (d.image_keys !== undefined) updates.image_keys = db.json(d.image_keys as never);
  if (d.is_active === true) {
    // Switching a service on: respect the live limit once hiding has started, and it's no longer "hidden by plan"
    const cur = await db`SELECT is_active FROM services WHERE id = ${id} AND tenant_id = ${tenant.id} LIMIT 1`;
    if (cur[0] && !cur[0].is_active) {
      const live = await canGoLive(tenant, 'service');
      if (!live.ok) return c.json({ error: `Your plan allows ${live.limit} live services. Switch another one off first, or upgrade.` }, 402);
    }
    updates.plan_hidden = false;
  }

  const keys = Object.keys(updates);
  if (keys.length === 0) {
    const existing = await db`SELECT * FROM services WHERE id = ${id} AND tenant_id = ${tenant.id} LIMIT 1`;
    if (!existing[0]) return c.json({ error: 'Service not found' }, 404);
    if (patchOptions) await saveOptions(tenant.id, id, patchOptions);
    return c.json({ service: (await attachOptions([await enrichWithUrls(existing[0])]))[0] });
  }

  const rows = await db`
    UPDATE services
    SET ${db(updates, ...keys)}, updated_at = NOW()
    WHERE id = ${id} AND tenant_id = ${tenant.id}
    RETURNING *
  `;

  if (!rows[0]) return c.json({ error: 'Service not found' }, 404);
  if (patchOptions) await saveOptions(tenant.id, id, rows[0].billing_type === 'recurring' ? [] : patchOptions);
  return c.json({ service: (await attachOptions([await enrichWithUrls(rows[0])]))[0] });
});

// DELETE /api/services/:id
app.delete('/:id', async (c) => {
  const tenant = c.get('tenant') as { id: string };
  const id = c.req.param('id');
  const live = await db`SELECT 1 FROM recurring_subscriptions WHERE service_id = ${id} AND tenant_id = ${tenant.id} AND status IN ('active', 'past_due', 'incomplete') LIMIT 1`;
  if (live[0]) return c.json({ error: 'People are still subscribed to this service. Cancel their plans first, or turn the service off instead.' }, 409);
  const rows = await db`
    DELETE FROM services WHERE id = ${id} AND tenant_id = ${tenant.id} RETURNING id
  `;
  if (!rows[0]) return c.json({ error: 'Service not found' }, 404);
  return c.json({ success: true });
});

export default app;
