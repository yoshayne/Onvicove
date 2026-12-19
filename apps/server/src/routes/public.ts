import { Hono } from 'hono';
import { getBaseUrl } from '../lib/baseUrl';
import { z } from 'zod';
import { db } from '../db/client';
import { rateLimitPublic } from '../middleware/ratelimit';
import { enrichWithUrls, getSignedFileUrl, refreshGalleryUrls } from '../services/storage';
import { generateOrderNumber } from '../lib/orderNumber';
import { getCustomerBaseUrl } from '../lib/baseUrl';
import { addDays, format, parse } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { attachOptions, resolveBookable } from '../services/serviceOptions';
import { applyPlanRules, resolveBlockImages } from '../services/sectionDesign';
import { slotsForService, holdsTime, pickStaffForSlot } from '../services/slots';
import { newManageToken, manageUrlFor } from '../services/bookingManage';
import { verifyUnsubscribeToken } from '../lib/announcementText';
import { queueCalendarSync } from '../services/calendarSync';
import { applyNewCard, cancelRecurring, confirmRecurringPayment, createCardSetup, getPlanCard, RecurringError, startRecurringCheckout } from '../services/recurring';
import { formatBookingTime } from '../lib/time';
import { CHARGE_MODEL } from '../services/chargeModel';
import { computePlatformFee, createBookingPaymentIntent, usableStripeIds } from '../services/stripe';
import {
  sendCustomOrderNotification, sendCustomOrderConfirmation,
  sendSubscriberWelcome, sendTenantNewSubscriber,
  sendOrderConfirmation, sendTenantNewOrder,
  sendBookingConfirmation, sendBookingAwaitingPayment, sendTenantNewBooking,
  sendBookingCancelled, sendTenantBookingCancelled, sendTenantBookingRescheduled,
} from '../services/email';

const app = new Hono();

app.use('*', rateLimitPublic);

// GET /api/public/config — public runtime config (Stripe publishable key etc.)
app.get('/config', async (c) => {
  return c.json({
    stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? process.env.VITE_STRIPE_PUBLISHABLE_KEY ?? null,
    // 'direct': store payments live on the store's own Stripe account, so the browser must load Stripe for that account
    chargeModel: CHARGE_MODEL,
  });
});

// GET /api/public/:slug
app.get('/:slug', async (c) => {
  const slug = c.req.param('slug');
  const rows = await db`
    SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1
  `;
  if (!rows[0]) return c.json({ error: 'Store not found' }, 404);
  return c.json({ tenant: await enrichWithUrls(rows[0]) });
});

// GET /api/public/:slug/og-image — stable share-image URL that redirects to a freshly signed hero image
app.get('/:slug/og-image', async (c) => {
  const slug = c.req.param('slug');
  const rows = await db`
    SELECT hero_image_key FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1
  `;
  const key = rows[0]?.hero_image_key as string | undefined;
  if (!key) return c.json({ error: 'No image' }, 404);
  c.header('Cache-Control', 'public, max-age=3600');
  return c.redirect(await getSignedFileUrl(key), 302);
});

// GET /api/public/:slug/page-sections/:page
app.get('/:slug/page-sections/:page', async (c) => {
  const slug = c.req.param('slug');
  const page = c.req.param('page');
  const tenants = await db`SELECT id, plan FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const rows = await db`
    SELECT sections FROM page_sections
    WHERE tenant_id = ${tenants[0].id} AND page = ${page}
    LIMIT 1
  `;

  const sections = rows[0]?.sections ?? [];
  await refreshGalleryUrls(sections);

  // Per-section design choices only apply on Pro and Business
  const allowed = Array.isArray(sections) ? applyPlanRules(sections, tenants[0].plan as string, tenants[0].id as string) : sections;
  await resolveBlockImages(allowed);
  return c.json({ sections: allowed });
});

// GET /api/public/:slug/products
app.get('/:slug/products', async (c) => {
  const slug = c.req.param('slug');
  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const products = await db`
    SELECT * FROM products WHERE tenant_id = ${tenants[0].id} AND is_active = TRUE ORDER BY sort_order ASC
  `;
  const enriched = await Promise.all(products.map(enrichWithUrls));

  if (enriched.length > 0) {
    const productIds = enriched.map((p) => p.id as string);
    const variants = await db`
      SELECT * FROM product_variants WHERE product_id = ANY(${productIds}) ORDER BY sort_order ASC
    `;
    const byProduct = new Map<string, (typeof variants)[number][]>();
    for (const v of variants) {
      const pid = v.product_id as string;
      if (!byProduct.has(pid)) byProduct.set(pid, []);
      byProduct.get(pid)!.push(v);
    }
    return c.json({ products: enriched.map((p) => ({ ...p, variants: byProduct.get(p.id as string) ?? [] })) });
  }

  return c.json({ products: enriched });
});

// GET /api/public/:slug/products/:id
app.get('/:slug/products/:id', async (c) => {
  const slug = c.req.param('slug');
  const id = c.req.param('id');
  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const rows = await db`
    SELECT * FROM products WHERE id = ${id} AND tenant_id = ${tenants[0].id} AND is_active = TRUE LIMIT 1
  `;
  if (!rows[0]) return c.json({ error: 'Product not found' }, 404);
  return c.json({ product: await enrichWithUrls(rows[0]) });
});

// GET /api/public/:slug/services
app.get('/:slug/services', async (c) => {
  const slug = c.req.param('slug');
  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const services = await db`
    SELECT * FROM services WHERE tenant_id = ${tenants[0].id} AND is_active = TRUE ORDER BY sort_order ASC
  `;
  return c.json({ services: await attachOptions(await Promise.all(services.map(enrichWithUrls))) });
});

// GET /api/public/:slug/staff
app.get('/:slug/staff', async (c) => {
  const slug = c.req.param('slug');
  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const staff = await db`
    SELECT s.*,
      COALESCE((SELECT json_agg(ss.service_id) FROM staff_services ss WHERE ss.staff_id = s.id), '[]'::json) AS service_ids
    FROM staff s WHERE s.tenant_id = ${tenants[0].id} AND s.is_active = TRUE ORDER BY s.sort_order ASC, s.created_at ASC
  `;
  return c.json({ staff: await Promise.all(staff.map(enrichWithUrls)) });
});

// GET /api/public/:slug/services/:id
app.get('/:slug/services/:id', async (c) => {
  const slug = c.req.param('slug');
  const id = c.req.param('id');
  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const rows = await db`
    SELECT * FROM services WHERE id = ${id} AND tenant_id = ${tenants[0].id} AND is_active = TRUE LIMIT 1
  `;
  if (!rows[0]) return c.json({ error: 'Service not found' }, 404);
  return c.json({ service: await enrichWithUrls(rows[0]) });
});

// GET /api/public/:slug/closed-dates — blocked (time off) ranges from today on, so booking calendars can grey them out.
// Notes the owner wrote ("Dentist", "Vacation") are private and never returned.
app.get('/:slug/closed-dates', async (c) => {
  const slug = c.req.param('slug');
  const tenants = await db`SELECT id, timezone FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  const tenant = tenants[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);

  const tz = (tenant.timezone as string) || 'America/New_York';
  const rows = await db`
    SELECT date_from::text AS date_from, date_to::text AS date_to
    FROM city_schedules
    WHERE tenant_id = ${tenant.id} AND kind = 'blocked'
      AND date_to >= (NOW() AT TIME ZONE ${tz})::date
    ORDER BY date_from
  `;
  c.header('Cache-Control', 'public, max-age=60');
  return c.json({ closed: rows });
});

// GET /api/public/:slug/next-available?service_id=&staff_id= — the first open time in the next three weeks
app.get('/:slug/next-available', async (c) => {
  const slug = c.req.param('slug');
  const serviceId = c.req.query('service_id');
  const staffId = c.req.query('staff_id');
  if (!serviceId) return c.json({ error: 'service_id is required' }, 400);

  const tenants = await db`SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  const tenant = tenants[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);
  const services = await db`SELECT * FROM services WHERE id = ${serviceId} AND tenant_id = ${tenant.id} LIMIT 1`;
  const baseService = services[0];
  if (!baseService) return c.json({ error: 'Service not found' }, 404);
  const resolvedNext = await resolveBookable(baseService as never as { id: string; name: string; price_cents: number; duration_minutes: number }, c.req.query('option_id'));
  if (!resolvedNext.ok) return c.json({ error: resolvedNext.error }, 400);
  const service = resolvedNext.service;

  const tz = (tenant.timezone as string) || 'America/New_York';
  const today = formatInTimeZone(new Date(), tz, 'yyyy-MM-dd');
  for (let i = 0; i < 21; i++) {
    const date = format(addDays(parse(today, 'yyyy-MM-dd', new Date()), i), 'yyyy-MM-dd');
    const r = await slotsForService({ tenant: tenant as never, service: service as never, date, staffId });
    if (r.reason === 'blocked') continue;
    if (r.slots.length > 0) {
      c.header('Cache-Control', 'public, max-age=30');
      return c.json({ next: { date, start: r.slots[0].start, end: r.slots[0].end }, timezone: tz });
    }
  }
  return c.json({ next: null, timezone: tz });
});

// GET /api/public/:slug/availability?service_id=&date=YYYY-MM-DD&staff_id=
app.get('/:slug/availability', async (c) => {
  const slug = c.req.param('slug');
  const serviceId = c.req.query('service_id');
  const date = c.req.query('date');
  const staffId = c.req.query('staff_id');

  if (!serviceId || !date) {
    return c.json({ error: 'service_id and date query parameters are required' }, 400);
  }

  const tenants = await db`SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  const tenant = tenants[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);

  const services = await db`
    SELECT * FROM services WHERE id = ${serviceId} AND tenant_id = ${tenant.id} LIMIT 1
  `;
  const baseService = services[0];
  if (!baseService) return c.json({ error: 'Service not found' }, 404);
  const resolvedAvail = await resolveBookable(baseService as never as { id: string; name: string; price_cents: number; duration_minutes: number }, c.req.query('option_id'));
  if (!resolvedAvail.ok) return c.json({ error: resolvedAvail.error }, 400);
  const service = resolvedAvail.service;

  // A customer moving their own booking: its current time must not count as taken
  const manageToken = c.req.query('manage_token');
  let excludeBookingId: string | null = null;
  if (manageToken) {
    const own = await db`SELECT id FROM bookings WHERE manage_token = ${manageToken} AND tenant_id = ${tenant.id} LIMIT 1`;
    excludeBookingId = (own[0]?.id as string | undefined) ?? null;
  }

  const result = await slotsForService({
    tenant: tenant as never,
    service: service as never,
    date,
    staffId,
    excludeBookingId,
  });

  return c.json({ slots: result.slots, staff_id: result.staffId, reason: result.reason, city_label: result.cityLabel });
});

const orderItemSchema = z.object({
  product_id: z.string().uuid(),
  variant_id: z.string().uuid().nullable().optional(),
  /** A product that lets the customer pick several values of its custom option sends them all here */
  variant_ids: z.array(z.string().uuid()).max(6).optional(),
  quantity: z.number().int().min(1),
});

const createOrderSchema = z.object({
  customer_name: z.string().min(1),
  customer_email: z.string().email(),
  customer_phone: z.string().nullable().optional(),
  items: z.array(orderItemSchema).min(1),
  shipping_address: z.record(z.unknown()).nullable().optional(),
  billing_address: z.record(z.unknown()).nullable().optional(),
  discount_code: z.string().nullable().optional(),
  shipping_cents: z.number().int().min(0).optional(),
  notes: z.string().nullable().optional(),
});

// POST /api/public/:slug/orders
app.post('/:slug/orders', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req.json().catch(() => ({}));
  const parsed = createOrderSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;

  const tenants = await db`SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  const tenant = tenants[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);

  let subtotal = 0;
  let hasPhysical = false;
  const itemRows: { product_id: string; variant_id: string | null; name: string; quantity: number; price_cents: number; total_cents: number }[] = [];

  for (const item of d.items) {
    const products = await db`SELECT * FROM products WHERE id = ${item.product_id} AND tenant_id = ${tenant.id} AND is_active = TRUE LIMIT 1`;
    const product = products[0];
    if (!product) return c.json({ error: `Product ${item.product_id} not found` }, 404);

    if (product.type === 'physical') hasPhysical = true;
    let priceCents = product.price_cents as number;
    // What the customer chose (size, color, custom option, or several custom values) is written into the line's
    // name, so the owner's order list, receipts and emails all say "Mink Lash Combo (Pinky Minks + Glam Minks)"
    let choiceLabel = '';
    let variantId: string | null = item.variant_id ?? null;
    const pick = Number(product.custom_pick_count ?? 1);
    if (item.variant_ids?.length) {
      const ids = [...new Set(item.variant_ids)];
      const rows = await db`SELECT * FROM product_variants WHERE product_id = ${item.product_id} AND id IN ${db(ids)}`;
      const byId = new Map(rows.map((r) => [r.id as string, r]));
      if (rows.length !== ids.length || rows.some((r) => r.option_type !== 'custom')) return c.json({ error: `Those options are not available for ${product.name as string}. Please choose again.` }, 400);
      if (ids.length !== pick) return c.json({ error: `Please choose ${pick} option${pick === 1 ? '' : 's'} for ${product.name as string}.` }, 400);
      choiceLabel = ids.map((id) => byId.get(id)!.name as string).join(' + ');
      variantId = ids[0];
    } else if (item.variant_id) {
      const variants = await db`SELECT * FROM product_variants WHERE id = ${item.variant_id} AND product_id = ${item.product_id} LIMIT 1`;
      const v = variants[0];
      if (v) {
        if (pick > 1 && v.option_type === 'custom') return c.json({ error: `Please choose ${pick} options for ${product.name as string}.` }, 400);
        if (v.price_cents != null) priceCents = v.price_cents as number;
        choiceLabel = v.name as string;
      }
    } else if (pick > 1) {
      return c.json({ error: `Please choose ${pick} options for ${product.name as string}.` }, 400);
    }

    const totalCents = priceCents * item.quantity;
    subtotal += totalCents;
    itemRows.push({
      product_id: item.product_id,
      variant_id: variantId,
      name: choiceLabel ? `${product.name as string} (${choiceLabel})` : (product.name as string),
      quantity: item.quantity,
      price_cents: priceCents,
      total_cents: totalCents,
    });
  }

  if (hasPhysical) {
    const a = (d.shipping_address ?? {}) as Record<string, unknown>;
    if (!['line1', 'city', 'postal_code'].every((k) => typeof a[k] === 'string' && (a[k] as string).trim())) {
      return c.json({ error: 'Please enter a shipping address for the physical items in your order.' }, 400);
    }
  }

  let discountCents = 0;
  let discountCodeId: string | null = null;
  if (d.discount_code) {
    const codes = await db`
      SELECT * FROM discount_codes
      WHERE tenant_id = ${tenant.id} AND code = ${d.discount_code} AND is_active = TRUE LIMIT 1
    `;
    const code = codes[0];
    if (code && (!code.expires_at || new Date(code.expires_at as string) > new Date())
      && (!code.usage_limit || (code.usage_count as number) < (code.usage_limit as number))
      && subtotal >= (code.minimum_order_cents as number)) {
      discountCents = code.type === 'percentage'
        ? Math.round(subtotal * (code.value as number) / 100)
        : (code.value as number);
      discountCodeId = code.id as string;
    }
  }

  const shippingCents = d.shipping_cents ?? 0;
  const totalCents = Math.max(subtotal + shippingCents - discountCents, 0);
  const platformFee = await computePlatformFee(totalCents, tenant.id as string);
  const orderNumber = await generateOrderNumber(tenant.id as string);

  // Upsert customer
  const customers = await db`
    INSERT INTO customers (tenant_id, email, first_name, last_name, phone)
    VALUES (${tenant.id}, ${d.customer_email}, ${d.customer_name.split(' ')[0]}, ${d.customer_name.split(' ').slice(1).join(' ') || null}, ${d.customer_phone ?? null})
    ON CONFLICT (tenant_id, email) DO UPDATE SET phone = COALESCE(${d.customer_phone ?? null}, customers.phone)
    RETURNING *
  `;
  const customer = customers[0];

  const orderRows = await db`
    INSERT INTO orders (
      tenant_id, customer_id, order_number, customer_name, customer_email, customer_phone,
      subtotal_cents, shipping_cents, discount_cents, total_cents, platform_fee_cents,
      shipping_address, billing_address, notes, discount_code_id
    ) VALUES (
      ${tenant.id}, ${customer.id}, ${orderNumber}, ${d.customer_name}, ${d.customer_email}, ${d.customer_phone ?? null},
      ${subtotal}, ${shippingCents}, ${discountCents}, ${totalCents}, ${platformFee},
      ${d.shipping_address ? db.json(JSON.parse(JSON.stringify(d.shipping_address))) : null}, ${d.billing_address ? db.json(JSON.parse(JSON.stringify(d.billing_address))) : null}, ${d.notes ?? null}, ${discountCodeId}
    )
    RETURNING *
  `;
  const order = orderRows[0];

  for (const item of itemRows) {
    await db`
      INSERT INTO order_items (order_id, product_id, variant_id, tenant_id, name, quantity, price_cents, total_cents)
      VALUES (${order.id}, ${item.product_id}, ${item.variant_id}, ${tenant.id}, ${item.name}, ${item.quantity}, ${item.price_cents}, ${item.total_cents})
    `;
  }

  // Nothing to pay: the order is complete now. Otherwise it stays 'pending' until Stripe confirms the payment
  // (the webhook marks it paid and sends the confirmation + new-order emails, so abandoned checkouts send none).
  if (totalCents === 0) {
    await db`UPDATE orders SET status = 'paid', updated_at = NOW() WHERE id = ${order.id}`;
    order.status = 'paid';
    if (discountCodeId) await db`UPDATE discount_codes SET usage_count = usage_count + 1 WHERE id = ${discountCodeId}`;
  }

  // Notify customer and tenant
  const baseUrl = getBaseUrl();
  if (totalCents === 0) sendOrderConfirmation({
    toEmail: d.customer_email,
    toName: d.customer_name,
    orderNumber,
    totalCents,
    companyName: tenant.company_name as string,
    tenantId: tenant.id as string,
    orderId: order.id as string,
  }).catch((err) => console.error('Order confirmation email error:', err));
  if (totalCents === 0 && tenant.clerk_user_id) {
    const ownerRows = await db`SELECT email FROM users WHERE clerk_user_id = ${tenant.clerk_user_id} LIMIT 1`;
    const tenantEmail = ownerRows[0]?.email as string | null;
    if (tenantEmail) {
      sendTenantNewOrder({
        tenantEmail,
        companyName: tenant.company_name as string,
        orderNumber,
        customerName: d.customer_name,
        customerEmail: d.customer_email,
        totalCents,
        dashboardUrl: `${baseUrl}/dashboard/orders`,
      }).catch((err) => console.error('Tenant new order email error:', err));
    }
  }

  return c.json({ order }, 201);
});

const createBookingSchema = z.object({
  service_id: z.string().uuid(),
  option_id: z.string().uuid().nullable().optional(),
  staff_id: z.string().uuid().nullable().optional(),
  customer_name: z.string().min(1),
  customer_email: z.string().email(),
  customer_phone: z.string().nullable().optional(),
  start_time: z.string().datetime(),
  end_time: z.string().datetime(),
  notes: z.string().nullable().optional(),
});

// POST /api/public/:slug/bookings
app.post('/:slug/bookings', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req.json().catch(() => ({}));
  const parsed = createBookingSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;

  const tenants = await db`SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  const tenant = tenants[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);

  const services = await db`SELECT * FROM services WHERE id = ${d.service_id} AND tenant_id = ${tenant.id} AND is_active = TRUE LIMIT 1`;
  const baseService = services[0];
  if (!baseService) return c.json({ error: 'Service not found' }, 404);
  if (baseService.billing_type === 'recurring') return c.json({ error: 'This is a monthly plan. Please use the plan checkout.' }, 400);
  // A service with options books one of them: its price, length and name come from the option
  const resolved = await resolveBookable(baseService as never as { id: string; name: string; price_cents: number; duration_minutes: number }, d.option_id);
  if (!resolved.ok) return c.json({ error: resolved.error }, 400);
  const service = resolved.service;
  const option = resolved.option;
  const bookedName = option ? `${baseService.name as string} (${option.name})` : (baseService.name as string);

  if (new Date(d.start_time) >= new Date(d.end_time)) {
    return c.json({ error: 'start_time must be before end_time' }, 400);
  }

  // Time off: refuse a booking that starts on a blocked date (tenant-local), whatever the browser sent
  const blocked = await db`
    SELECT 1 FROM city_schedules
    WHERE tenant_id = ${tenant.id} AND kind = 'blocked'
      AND date_from <= (${d.start_time}::timestamptz AT TIME ZONE ${(tenant.timezone as string) || 'America/New_York'})::date
      AND date_to   >= (${d.start_time}::timestamptz AT TIME ZONE ${(tenant.timezone as string) || 'America/New_York'})::date
    LIMIT 1
  `;
  if (blocked[0]) return c.json({ error: 'Sorry, that date is not available for bookings.' }, 409);

  // The same customer retrying the same slot (closed the payment window, hit back...) continues their unpaid attempt
  const retry = await db`
    SELECT * FROM bookings
    WHERE tenant_id = ${tenant.id} AND service_id = ${d.service_id} AND status = 'awaiting_payment'
      AND lower(customer_email) = lower(${d.customer_email}) AND start_time = ${d.start_time}::timestamptz
    ORDER BY created_at DESC LIMIT 1
  `;
  if (retry[0]) {
    await db`UPDATE bookings SET created_at = NOW(), updated_at = NOW() WHERE id = ${retry[0].id}`;
    return c.json({ booking: retry[0] }, 201);
  }

  // The time must really be on offer (inside the chosen person's hours, not in the past, still free). "Any available"
  // is resolved to a real person now, so two customers can't both get the same barber.
  const pick = await pickStaffForSlot({
    tenant: tenant as never,
    service: service as never,
    startISO: d.start_time,
    staffId: d.staff_id ?? null,
  });
  if (!pick) return c.json({ error: 'This time slot is no longer available' }, 409);
  // The length of the appointment is the service's, whatever the browser sent
  d.end_time = new Date(new Date(d.start_time).getTime() + (service.duration_minutes as number) * 60_000).toISOString();

  const customers = await db`
    INSERT INTO customers (tenant_id, email, first_name, last_name, phone)
    VALUES (${tenant.id}, ${d.customer_email}, ${d.customer_name.split(' ')[0]}, ${d.customer_name.split(' ').slice(1).join(' ') || null}, ${d.customer_phone ?? null})
    ON CONFLICT (tenant_id, email) DO UPDATE SET phone = COALESCE(${d.customer_phone ?? null}, customers.phone)
    RETURNING *
  `;
  const customer = customers[0];

  const amountCents = service.price_cents as number;
  const platformFee = await computePlatformFee(amountCents, tenant.id as string);
  const status = tenant.booking_mode === 'manual'
    ? 'pending'
    : amountCents > 0
      ? 'awaiting_payment'
      : 'confirmed';

  const rows = await db`
    INSERT INTO bookings (
      tenant_id, service_id, staff_id, customer_id, customer_name, customer_email,
      customer_phone, start_time, end_time, notes, status, amount_cents, platform_fee_cents, manage_token,
      service_option_id, option_name, duration_minutes
    ) VALUES (
      ${tenant.id}, ${d.service_id}, ${pick.staffId}, ${customer.id},
      ${d.customer_name}, ${d.customer_email}, ${d.customer_phone ?? null},
      ${d.start_time}, ${d.end_time}, ${d.notes ?? null}, ${status}, ${amountCents}, ${platformFee}, ${newManageToken()},
      ${option?.id ?? null}, ${option?.name ?? null}, ${service.duration_minutes as number}
    )
    RETURNING *
  `;

  const booking = rows[0];
  const startFmt = formatBookingTime(d.start_time, tenant.timezone as string);
  const endFmt = formatBookingTime(d.end_time, tenant.timezone as string);
  const manageUrl = await manageUrlFor(tenant, booking.id as string);
  const baseUrl = getBaseUrl();

  // Fire-and-forget post-booking emails
  Promise.all([
    // Customer: confirmed immediately (free or manual-mode bookings)
    status === 'confirmed'
      ? sendBookingConfirmation({
          toEmail: d.customer_email,
          toName: d.customer_name,
          serviceName: bookedName,
          startTime: startFmt,
          endTime: endFmt,
          companyName: tenant.company_name as string,
          manageUrl,
          cancelWindowHours: (tenant.cancel_window_hours as number | null) ?? 24,
        }).catch(() => {})
      : Promise.resolve(),
    // Customer: awaiting payment — prompt them to pay
    status === 'awaiting_payment'
      ? sendBookingAwaitingPayment({
          toEmail: d.customer_email,
          toName: d.customer_name,
          serviceName: bookedName,
          amountCents: amountCents,
          companyName: tenant.company_name as string,
          bookingId: booking.id as string,
          startTime: startFmt,
          baseUrl: getCustomerBaseUrl(tenant),
        }).catch(() => {})
      : Promise.resolve(),
    // Tenant: notify about new booking (unpaid attempts stay quiet: the payment webhook announces them once paid)
    (async () => {
      if (status === 'awaiting_payment') return;
      const users = await db`SELECT email FROM users WHERE clerk_user_id = ${tenant.clerk_user_id} LIMIT 1`;
      const tenantEmail = users[0]?.email as string | null;
      if (tenantEmail) {
        await sendTenantNewBooking({
          tenantEmail,
          companyName: tenant.company_name as string,
          serviceName: bookedName,
          customerName: d.customer_name,
          customerEmail: d.customer_email,
          startTime: startFmt,
          endTime: endFmt,
          dashboardUrl: `${baseUrl}/dashboard/bookings`,
        }).catch(() => {});
      }
    })(),
  ]).catch(() => {});

  return c.json({ booking }, 201);
});

const validateDiscountSchema = z.object({
  code: z.string().min(1),
  subtotal_cents: z.number().int().min(0),
});

// POST /api/public/:slug/discounts/validate
app.post('/:slug/discounts/validate', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req.json().catch(() => ({}));
  const parsed = validateDiscountSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const { code, subtotal_cents } = parsed.data;

  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const codes = await db`
    SELECT * FROM discount_codes WHERE tenant_id = ${tenants[0].id} AND code = ${code} AND is_active = TRUE LIMIT 1
  `;
  const discount = codes[0];

  if (!discount) return c.json({ valid: false, reason: 'Code not found' });
  if (discount.expires_at && new Date(discount.expires_at as string) < new Date()) {
    return c.json({ valid: false, reason: 'Code expired' });
  }
  if (discount.usage_limit && (discount.usage_count as number) >= (discount.usage_limit as number)) {
    return c.json({ valid: false, reason: 'Code usage limit reached' });
  }
  if (subtotal_cents < (discount.minimum_order_cents as number)) {
    return c.json({ valid: false, reason: `Minimum order of $${((discount.minimum_order_cents as number) / 100).toFixed(2)} required` });
  }

  const discountCents = discount.type === 'percentage'
    ? Math.round(subtotal_cents * (discount.value as number) / 100)
    : (discount.value as number);

  return c.json({ valid: true, discount_cents: discountCents, type: discount.type, value: discount.value });
});

// GET /api/public/bookings/:id/balance — info needed to render the pay-balance page
app.get('/bookings/:id/balance', async (c) => {
  const id = c.req.param('id');
  const rows = await db`
    SELECT b.*, s.name || COALESCE(' (' || b.option_name || ')', '') AS service_name, t.company_name, t.currency, t.stripe_account_id, t.slug
    FROM bookings b
    JOIN services s ON s.id = b.service_id
    JOIN tenants t ON t.id = b.tenant_id
    WHERE b.id = ${id} LIMIT 1
  `;
  const booking = rows[0];
  if (!booking) return c.json({ error: 'Booking not found' }, 404);

  const remainingCents = Math.max((booking.amount_cents as number ?? 0) - (booking.deposit_paid_cents as number ?? 0), 0);

  return c.json({
    customer_name: booking.customer_name,
    service_name: booking.service_name,
    company_name: booking.company_name,
    currency: booking.currency,
    remaining_cents: remainingCents,
    stripe_account_id: booking.stripe_account_id,
    slug: booking.slug,
  });
});

// POST /api/public/bookings/:id/balance-intent — create PaymentIntent for remaining balance
app.post('/bookings/:id/balance-intent', async (c) => {
  const id = c.req.param('id');
  const rows = await db`
    SELECT b.*, t.currency, t.stripe_account_id,
      cu.stripe_customer_id, cu.stripe_account_id AS customer_stripe_account_id
    FROM bookings b
    JOIN tenants t ON t.id = b.tenant_id
    LEFT JOIN customers cu ON cu.id = b.customer_id
    WHERE b.id = ${id} LIMIT 1
  `;
  const booking = rows[0];
  if (!booking) return c.json({ error: 'Booking not found' }, 404);
  if (!booking.stripe_account_id) return c.json({ error: 'This business has not connected Stripe yet' }, 400);

  const remainingCents = Math.max((booking.amount_cents as number ?? 0) - (booking.deposit_paid_cents as number ?? 0), 0);
  if (remainingCents <= 0) return c.json({ error: 'No remaining balance' }, 400);

  const paymentIntent = await createBookingPaymentIntent({
    amountCents: remainingCents,
    currency: (booking.currency as string) || 'usd',
    stripeAccountId: booking.stripe_account_id as string,
    tenantId: booking.tenant_id as string,
    bookingId: id,
    referenceType: 'booking_balance',
    stripeCustomerId: usableStripeIds({ stripe_customer_id: booking.stripe_customer_id as string | null, stripe_account_id: booking.customer_stripe_account_id as string | null }, booking.stripe_account_id as string).customerId,
  });

  return c.json({
    client_secret: paymentIntent.client_secret,
    amount: remainingCents,
    stripe_account_id: booking.stripe_account_id,
    currency: booking.currency,
  });
});

const subscribeSchema = z.object({
  email: z.string().email(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
});

// POST /api/public/:slug/subscribe
app.post('/:slug/subscribe', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req.json().catch(() => ({}));
  const parsed = subscribeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;

  const tenants = await db`SELECT id FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  if (!tenants[0]) return c.json({ error: 'Store not found' }, 404);

  const tenantRows = await db`SELECT * FROM tenants WHERE id = ${tenants[0].id} LIMIT 1`;
  const tenant = tenantRows[0];

  await db`
    INSERT INTO customers (tenant_id, email, first_name, last_name, email_optin, email_optin_at)
    VALUES (${tenants[0].id}, ${d.email}, ${d.firstName ?? null}, ${d.lastName ?? null}, TRUE, NOW())
    ON CONFLICT (tenant_id, email) DO UPDATE SET
      email_optin = TRUE,
      email_optin_at = NOW(),
      first_name = COALESCE(customers.first_name, EXCLUDED.first_name),
      last_name = COALESCE(customers.last_name, EXCLUDED.last_name),
      updated_at = NOW()
  `;

  const subscriberName = [d.firstName, d.lastName].filter(Boolean).join(' ') || '';
  const companyName = (tenant?.company_name as string) ?? '';

  // Email the subscriber a welcome and notify the tenant
  Promise.all([
    sendSubscriberWelcome({ toEmail: d.email, toName: subscriberName, companyName }).catch(() => {}),
    (async () => {
      if (!tenant) return;
      const users = await db`SELECT email FROM users WHERE clerk_user_id = ${tenant.clerk_user_id} LIMIT 1`;
      const tenantEmail = users[0]?.email as string | null;
      if (tenantEmail) {
        await sendTenantNewSubscriber({
          tenantEmail,
          companyName,
          subscriberEmail: d.email,
          subscriberName: subscriberName || null,
        }).catch(() => {});
      }
    })(),
  ]).catch(() => {});

  return c.json({ success: true });
});

const customOrderSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  message: z.string().min(10),
});

// POST /api/public/:slug/custom-order
app.post('/:slug/custom-order', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req.json().catch(() => ({}));
  const parsed = customOrderSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', details: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;

  const tenants = await db`SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`;
  const tenant = tenants[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);

  await db`
    INSERT INTO custom_order_requests (tenant_id, customer_name, customer_email, message)
    VALUES (${tenant.id}, ${d.name}, ${d.email}, ${d.message})
  `;

  const users = await db`SELECT email FROM users WHERE clerk_user_id = ${tenant.clerk_user_id} LIMIT 1`;
  const tenantEmail = users[0]?.email as string | null;

  if (tenantEmail) {
    await sendCustomOrderNotification({
      tenantEmail,
      tenantName: tenant.company_name as string,
      companyName: tenant.company_name as string,
      customerName: d.name,
      customerEmail: d.email,
      message: d.message,
    }).catch(() => {});
  }

  await sendCustomOrderConfirmation({
    customerEmail: d.email,
    customerName: d.name,
    companyName: tenant.company_name as string,
  }).catch(() => {});

  return c.json({ success: true });
});

// ── Customer self-service: reschedule or cancel from the link in their email ─────────────────────────────

async function manageContext(token: string) {
  const rows = await db`
    SELECT b.*, s.name || COALESCE(' (' || b.option_name || ')', '') AS service_name, COALESCE(b.duration_minutes, s.duration_minutes) AS duration_minutes, s.buffer_minutes, st.name AS staff_name,
           t.company_name, t.slug, t.timezone, t.currency, t.cancel_window_hours, t.booking_notice_minutes,
           t.id AS tenant_row_id, t.clerk_user_id AS tenant_owner
    FROM bookings b
    JOIN services s ON s.id = b.service_id
    JOIN tenants t ON t.id = b.tenant_id
    LEFT JOIN staff st ON st.id = b.staff_id
    WHERE b.manage_token = ${token} LIMIT 1
  `;
  const b = rows[0];
  if (!b) return null;
  const windowHours = (b.cancel_window_hours as number | null) ?? 24;
  const msUntil = new Date(b.start_time as string).getTime() - Date.now();
  const live = ['confirmed', 'pending', 'awaiting_payment'].includes(b.status as string);
  return {
    b,
    windowHours,
    canChange: live && msUntil >= windowHours * 3600_000,
    changeDeadline: new Date(new Date(b.start_time as string).getTime() - windowHours * 3600_000).toISOString(),
    live,
  };
}

const recurringSchema = z.object({
  service_id: z.string().uuid(),
  customer_name: z.string().trim().min(1).max(160),
  customer_email: z.string().email(),
  customer_phone: z.string().nullable().optional(),
  start_time: z.string().datetime().nullable().optional(),
  staff_id: z.string().uuid().nullable().optional(),
  authorized: z.literal(true),
  authorization_text: z.string().min(20).max(1000),
});

// POST /api/public/:slug/recurring — start a monthly plan (membership or recurring appointment)
app.post('/:slug/recurring', async (c) => {
  const slug = c.req.param('slug');
  const parsed = recurringSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Please fill in your details and tick the authorization box.' }, 400);
  const d = parsed.data;
  const tenant = (await db`SELECT * FROM tenants WHERE slug = ${slug} AND is_active = TRUE LIMIT 1`)[0];
  if (!tenant) return c.json({ error: 'Store not found' }, 404);
  const service = (await db`SELECT * FROM services WHERE id = ${d.service_id} AND tenant_id = ${tenant.id} AND is_active = TRUE LIMIT 1`)[0];
  if (!service) return c.json({ error: 'Service not found' }, 404);
  try {
    const r = await startRecurringCheckout(tenant, service, {
      customerName: d.customer_name, customerEmail: d.customer_email, customerPhone: d.customer_phone ?? null,
      startTime: d.start_time ?? null, staffId: d.staff_id ?? null, authorizationText: d.authorization_text,
      ip: c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null, userAgent: c.req.header('user-agent') ?? null,
    });
    return c.json({ recurring_id: r.recurringId, client_secret: r.clientSecret, amount: r.amountCents, stripe_account_id: r.stripeAccountId }, 201);
  } catch (err) {
    if (err instanceof RecurringError) return c.json({ error: err.message }, err.status as 400);
    throw err;
  }
});

// GET/POST /api/public/updates/unsubscribe/:token — the unsubscribe link in "what's new" emails
app.get('/updates/unsubscribe/:token', async (c) => {
  const tenantId = verifyUnsubscribeToken(c.req.param('token'));
  if (!tenantId) return c.json({ error: 'This link is not valid' }, 404);
  const t = (await db`SELECT company_name, product_updates_emails FROM tenants WHERE id = ${tenantId}`)[0];
  if (!t) return c.json({ error: 'This link is not valid' }, 404);
  return c.json({ company: t.company_name, subscribed: t.product_updates_emails !== false });
});
app.post('/updates/unsubscribe/:token', async (c) => {
  const tenantId = verifyUnsubscribeToken(c.req.param('token'));
  if (!tenantId) return c.json({ error: 'This link is not valid' }, 404);
  await db`UPDATE tenants SET product_updates_emails = FALSE WHERE id = ${tenantId}`;
  return c.json({ ok: true });
});

// POST /api/public/plans/confirm — the customer just paid: check with Stripe right away (a safety net alongside the webhook)
app.post('/plans/confirm', async (c) => {
  const parsed = z.object({ recurring_id: z.string().uuid() }).safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  return c.json({ status: await confirmRecurringPayment(parsed.data.recurring_id) });
});

async function planByToken(token: string) {
  const rows = await db`
    SELECT r.*, t.company_name, t.slug, t.timezone, t.legal_name FROM recurring_subscriptions r JOIN tenants t ON t.id = r.tenant_id
    WHERE r.manage_token = ${token} LIMIT 1`;
  return rows[0] ?? null;
}

// GET /api/public/plans/manage/:token
app.get('/plans/manage/:token', async (c) => {
  const p = await planByToken(c.req.param('token'));
  if (!p) return c.json({ error: 'This link is not valid' }, 404);
  return c.json({
    plan: {
      service_name: p.service_name, kind: p.kind, amount_cents: p.amount_cents, currency: p.currency, status: p.status,
      cancel_at_period_end: p.cancel_at_period_end, current_period_end: p.current_period_end, frequency: p.frequency,
      customer_name: p.customer_name, canceled_at: p.canceled_at,
    },
    business: { name: p.legal_name || p.company_name, slug: p.slug, timezone: p.timezone },
    card: p.status === 'canceled' ? null : await getPlanCard(p.id as string),
  });
});

// POST /api/public/plans/manage/:token/card-setup — begin saving a new card
app.post('/plans/manage/:token/card-setup', async (c) => {
  const p = await planByToken(c.req.param('token'));
  if (!p) return c.json({ error: 'This link is not valid' }, 404);
  try {
    const r = await createCardSetup(p.id as string);
    return c.json({ client_secret: r.clientSecret, stripe_account_id: r.stripeAccountId });
  } catch (err) {
    if (err instanceof RecurringError) return c.json({ error: err.message }, err.status as 409);
    console.error('card-setup failed:', err);
    return c.json({ error: 'We could not start the card update. Please try again.' }, 502);
  }
});

// POST /api/public/plans/manage/:token/card-confirm — the new card was saved: use it for this plan
app.post('/plans/manage/:token/card-confirm', async (c) => {
  const p = await planByToken(c.req.param('token'));
  if (!p) return c.json({ error: 'This link is not valid' }, 404);
  const parsed = z.object({ setup_intent_id: z.string().min(5).max(120) }).safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  try {
    return c.json(await applyNewCard(p.id as string, parsed.data.setup_intent_id));
  } catch (err) {
    if (err instanceof RecurringError) return c.json({ error: err.message }, err.status as 400);
    console.error('card-confirm failed:', err);
    return c.json({ error: 'We could not update the card. Please try again.' }, 502);
  }
});

// POST /api/public/plans/manage/:token/cancel — stops future charges; the plan runs to the end of the period already paid
app.post('/plans/manage/:token/cancel', async (c) => {
  const p = await planByToken(c.req.param('token'));
  if (!p) return c.json({ error: 'This link is not valid' }, 404);
  if (p.status === 'canceled' || p.cancel_at_period_end) return c.json({ error: 'This plan is already cancelled.' }, 409);
  try {
    const r = await cancelRecurring(p.id as string, { immediately: false, by: 'customer' });
    return c.json({ ok: true, ends_on: r.endsOn });
  } catch (err) {
    if (err instanceof RecurringError) return c.json({ error: err.message }, err.status as 409);
    throw err;
  }
});

// GET /api/public/bookings/manage/:token
app.get('/bookings/manage/:token', async (c) => {
  const ctx = await manageContext(c.req.param('token'));
  if (!ctx) return c.json({ error: 'This link is not valid' }, 404);
  const { b } = ctx;
  return c.json({
    booking: {
      id: b.id,
      status: b.status,
      service_id: b.service_id,
      service_option_id: b.service_option_id ?? null,
      service_name: b.service_name,
      staff_id: b.staff_id,
      staff_name: b.staff_name,
      start_time: b.start_time,
      end_time: b.end_time,
      customer_name: b.customer_name,
      deposit_paid_cents: b.deposit_paid_cents ?? 0,
      amount_cents: b.amount_cents ?? 0,
    },
    business: { name: b.company_name, slug: b.slug, timezone: b.timezone, currency: b.currency },
    can_change: ctx.canChange,
    cancel_window_hours: ctx.windowHours,
    change_deadline: ctx.changeDeadline,
  });
});

async function ownerEmail(clerkUserId: unknown): Promise<string | null> {
  if (!clerkUserId) return null;
  const rows = await db`SELECT email FROM users WHERE clerk_user_id = ${clerkUserId as string} LIMIT 1`;
  return (rows[0]?.email as string | undefined) ?? null;
}

// POST /api/public/bookings/manage/:token/cancel
app.post('/bookings/manage/:token/cancel', async (c) => {
  const ctx = await manageContext(c.req.param('token'));
  if (!ctx) return c.json({ error: 'This link is not valid' }, 404);
  const { b } = ctx;
  if (!ctx.live) return c.json({ error: 'This appointment is already cancelled or finished.' }, 409);
  if (!ctx.canChange) {
    return c.json({ error: `Appointments can be cancelled up to ${ctx.windowHours} hours before. Please contact ${b.company_name} directly.` }, 403);
  }
  await db`UPDATE bookings SET status = 'cancelled', internal_notes = COALESCE(internal_notes || E'\n', '') || 'Cancelled by the customer', updated_at = NOW() WHERE id = ${b.id}`;
  queueCalendarSync(b.id as string);

  const when = formatBookingTime(b.start_time as string, b.timezone as string);
  sendBookingCancelled({
    toEmail: b.customer_email as string,
    toName: b.customer_name as string,
    serviceName: b.service_name as string,
    startTime: when,
    endTime: formatBookingTime(b.end_time as string, b.timezone as string),
    companyName: b.company_name as string,
  }).catch(() => {});
  const owner = await ownerEmail(b.tenant_owner);
  if (owner) {
    sendTenantBookingCancelled({
      tenantEmail: owner,
      companyName: b.company_name as string,
      serviceName: b.service_name as string,
      customerName: b.customer_name as string,
      customerEmail: b.customer_email as string,
      startTime: when,
    }).catch(() => {});
  }
  // Deposits are not refunded automatically: that is the business's call
  return c.json({ cancelled: true, deposit_paid_cents: b.deposit_paid_cents ?? 0 });
});

const rescheduleSchema = z.object({ start_time: z.string().datetime() });

// POST /api/public/bookings/manage/:token/reschedule
app.post('/bookings/manage/:token/reschedule', async (c) => {
  const ctx = await manageContext(c.req.param('token'));
  if (!ctx) return c.json({ error: 'This link is not valid' }, 404);
  const { b } = ctx;
  const parsed = rescheduleSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: 'Pick a new time' }, 400);
  if (!ctx.live) return c.json({ error: 'This appointment is already cancelled or finished.' }, 409);
  if (!ctx.canChange) {
    return c.json({ error: `Appointments can be changed up to ${ctx.windowHours} hours before. Please contact ${b.company_name} directly.` }, 403);
  }

  const tenantRows = await db`SELECT * FROM tenants WHERE id = ${b.tenant_id} LIMIT 1`;
  const pick = await pickStaffForSlot({
    tenant: tenantRows[0] as never,
    service: { id: b.service_id as string, duration_minutes: b.duration_minutes as number, buffer_minutes: b.buffer_minutes as number | null },
    startISO: parsed.data.start_time,
    staffId: (b.staff_id as string | null) ?? null,
    excludeBookingId: b.id as string,
  });
  if (!pick) return c.json({ error: 'That time is no longer available. Please pick another.' }, 409);

  const newEnd = new Date(new Date(parsed.data.start_time).getTime() + (b.duration_minutes as number) * 60_000).toISOString();
  await db`
    UPDATE bookings
    SET start_time = ${parsed.data.start_time}, end_time = ${newEnd}, staff_id = ${pick.staffId}, reminder_sent = FALSE, updated_at = NOW()
    WHERE id = ${b.id}
  `;
  queueCalendarSync(b.id as string);

  const oldWhen = formatBookingTime(b.start_time as string, b.timezone as string);
  const newWhen = formatBookingTime(parsed.data.start_time, b.timezone as string);
  const manageUrl = await manageUrlFor(tenantRows[0], b.id as string);
  sendBookingConfirmation({
    toEmail: b.customer_email as string,
    toName: b.customer_name as string,
    serviceName: b.service_name as string,
    startTime: newWhen,
    endTime: formatBookingTime(newEnd, b.timezone as string),
    companyName: b.company_name as string,
    manageUrl,
    cancelWindowHours: ctx.windowHours,
  }).catch(() => {});
  const owner = await ownerEmail(b.tenant_owner);
  if (owner) {
    sendTenantBookingRescheduled({
      tenantEmail: owner,
      companyName: b.company_name as string,
      serviceName: b.service_name as string,
      customerName: b.customer_name as string,
      customerEmail: b.customer_email as string,
      oldStartTime: oldWhen,
      newStartTime: newWhen,
    }).catch(() => {});
  }
  return c.json({ rescheduled: true, start_time: parsed.data.start_time, end_time: newEnd });
});

export default app;
