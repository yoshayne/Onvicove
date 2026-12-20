CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id TEXT UNIQUE NOT NULL,
  email TEXT,
  first_name TEXT,
  last_name TEXT,
  avatar_url TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id TEXT UNIQUE NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  company_name TEXT NOT NULL,
  tagline TEXT,
  logo_key TEXT,
  hero_image_key TEXT,
  favicon_key TEXT,
  mode TEXT NOT NULL DEFAULT 'both'
    CHECK (mode IN ('store','book','both')),
  theme_id TEXT NOT NULL DEFAULT 'editorial'
    CHECK (theme_id IN ('editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft')),
  brand_color TEXT DEFAULT '#3D4F7C',
  city TEXT,
  industry TEXT,
  timezone TEXT DEFAULT 'America/New_York',
  stripe_account_id TEXT,
  stripe_onboarded BOOLEAN DEFAULT FALSE,
  plan TEXT DEFAULT 'starter'
    CHECK (plan IN ('starter','pro','business')),
  plan_expires_at TIMESTAMPTZ,
  booking_mode TEXT DEFAULT 'instant'
    CHECK (booking_mode IN ('instant','manual')),
  show_live_calendar BOOLEAN DEFAULT TRUE,
  currency TEXT DEFAULT 'USD',
  custom_domain TEXT,
  custom_domain_verified BOOLEAN DEFAULT FALSE,
  wizard_completed BOOLEAN DEFAULT FALSE,
  wizard_step INTEGER DEFAULT 0,
  wizard_data JSONB DEFAULT '{}',
  is_active BOOLEAN DEFAULT TRUE,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  stripe_subscription_status TEXT DEFAULT 'none',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'physical'
    CHECK (type IN ('physical','digital','subscription')),
  name TEXT NOT NULL,
  description TEXT,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  compare_at_price_cents INTEGER,
  sku TEXT,
  stock_quantity INTEGER,
  track_inventory BOOLEAN DEFAULT FALSE,
  image_keys JSONB DEFAULT '[]',
  category TEXT,
  tags JSONB DEFAULT '[]',
  is_active BOOLEAN DEFAULT TRUE,
  is_featured BOOLEAN DEFAULT FALSE,
  digital_file_key TEXT,
  subscription_interval TEXT
    CHECK (subscription_interval IN ('monthly','yearly',NULL)),
  weight_grams INTEGER,
  requires_shipping BOOLEAN DEFAULT FALSE,
  sort_order INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL,
  name TEXT NOT NULL,
  price_cents INTEGER,
  stock_quantity INTEGER,
  sku TEXT,
  sort_order INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes INTEGER DEFAULT 0,
  max_bookings_per_slot INTEGER DEFAULT 1,
  image_keys JSONB DEFAULT '[]',
  category TEXT,
  is_active BOOLEAN DEFAULT TRUE,
  is_featured BOOLEAN DEFAULT FALSE,
  requires_deposit BOOLEAN DEFAULT FALSE,
  deposit_cents INTEGER,
  sort_order INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  clerk_user_id TEXT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  bio TEXT,
  avatar_key TEXT,
  availability JSONB DEFAULT '{
    "mon": [{"start": "09:00", "end": "17:00"}],
    "tue": [{"start": "09:00", "end": "17:00"}],
    "wed": [{"start": "09:00", "end": "17:00"}],
    "thu": [{"start": "09:00", "end": "17:00"}],
    "fri": [{"start": "09:00", "end": "17:00"}],
    "sat": [],
    "sun": []
  }',
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_services (
  staff_id UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (staff_id, service_id)
);

CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  first_name TEXT,
  last_name TEXT,
  phone TEXT,
  notes TEXT,
  tags JSONB DEFAULT '[]',
  total_spent_cents INTEGER DEFAULT 0,
  order_count INTEGER DEFAULT 0,
  booking_count INTEGER DEFAULT 0,
  stripe_customer_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(tenant_id, email)
);

CREATE TABLE IF NOT EXISTS bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service_id UUID NOT NULL REFERENCES services(id),
  staff_id UUID REFERENCES staff(id),
  customer_id UUID REFERENCES customers(id),
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone TEXT,
  start_time TIMESTAMPTZ NOT NULL,
  end_time TIMESTAMPTZ NOT NULL,
  status TEXT DEFAULT 'pending'
    CHECK (status IN ('pending','awaiting_payment','confirmed','cancelled','completed','no_show')),
  notes TEXT,
  internal_notes TEXT,
  stripe_payment_intent_id TEXT,
  amount_cents INTEGER,
  platform_fee_cents INTEGER,
  deposit_paid_cents INTEGER,
  reminder_sent BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers(id),
  order_number TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone TEXT,
  status TEXT DEFAULT 'pending'
    CHECK (status IN ('pending','paid','fulfilled','refunded','cancelled')),
  fulfillment_status TEXT DEFAULT 'unfulfilled'
    CHECK (fulfillment_status IN ('unfulfilled','fulfilled','partial')),
  subtotal_cents INTEGER NOT NULL,
  shipping_cents INTEGER DEFAULT 0,
  tax_cents INTEGER DEFAULT 0,
  discount_cents INTEGER DEFAULT 0,
  total_cents INTEGER NOT NULL,
  platform_fee_cents INTEGER NOT NULL,
  stripe_payment_intent_id TEXT,
  stripe_charge_id TEXT,
  shipping_address JSONB,
  billing_address JSONB,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id),
  variant_id UUID REFERENCES product_variants(id),
  tenant_id UUID NOT NULL,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  price_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS discount_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('percentage','fixed')),
  value INTEGER NOT NULL CHECK (value > 0),
  minimum_order_cents INTEGER DEFAULT 0,
  usage_limit INTEGER,
  usage_count INTEGER DEFAULT 0,
  expires_at TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(tenant_id, code)
);

CREATE TABLE IF NOT EXISTS page_sections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  page TEXT NOT NULL DEFAULT 'home',
  sections JSONB NOT NULL DEFAULT '[]',
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(tenant_id, page)
);

CREATE TABLE IF NOT EXISTS ai_photo_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id),
  original_image_key TEXT NOT NULL,
  cutout_image_key TEXT,
  status TEXT DEFAULT 'previewing'
    CHECK (status IN ('previewing','unlocked','skipped')),
  is_free BOOLEAN DEFAULT FALSE,
  stripe_charge_id TEXT,
  amount_cents INTEGER DEFAULT 299,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_photo_generations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES ai_photo_sessions(id) ON DELETE CASCADE,
  style TEXT NOT NULL,
  feedback TEXT,
  prompt_used TEXT NOT NULL,
  preview_image_key TEXT,
  full_image_key TEXT,
  is_selected BOOLEAN DEFAULT FALSE,
  status TEXT DEFAULT 'pending'
    CHECK (status IN ('pending','processing','done','failed')),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  reference_id UUID NOT NULL,
  reference_type TEXT NOT NULL CHECK (reference_type IN ('order','booking','ai_photo')),
  gross_amount_cents INTEGER NOT NULL,
  platform_fee_cents INTEGER NOT NULL,
  stripe_fee_cents INTEGER NOT NULL,
  net_to_tenant_cents INTEGER NOT NULL,
  stripe_transfer_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tenants_slug ON tenants(slug);
CREATE INDEX IF NOT EXISTS idx_tenants_clerk ON tenants(clerk_user_id);
CREATE INDEX IF NOT EXISTS idx_products_tenant ON products(tenant_id);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(tenant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_services_tenant ON services(tenant_id);
CREATE INDEX IF NOT EXISTS idx_bookings_tenant ON bookings(tenant_id);
CREATE INDEX IF NOT EXISTS idx_bookings_time ON bookings(tenant_id, start_time);
CREATE INDEX IF NOT EXISTS idx_bookings_staff ON bookings(staff_id, start_time);
CREATE INDEX IF NOT EXISTS idx_orders_tenant ON orders(tenant_id);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(tenant_id, email);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS stripe_payment_method_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_url TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_nudge_sent_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_reminder_sent_at TIMESTAMPTZ;
ALTER TABLE platform_transactions DROP CONSTRAINT IF EXISTS platform_transactions_tenant_id_fkey;
ALTER TABLE platform_transactions ADD CONSTRAINT platform_transactions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE;
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_product_id_fkey;
ALTER TABLE order_items ADD CONSTRAINT order_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE;
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_variant_id_fkey;
ALTER TABLE order_items ADD CONSTRAINT order_items_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL;
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_service_id_fkey;
ALTER TABLE bookings ADD CONSTRAINT bookings_service_id_fkey FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE;
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_staff_id_fkey;
ALTER TABLE bookings ADD CONSTRAINT bookings_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE SET NULL;
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_customer_id_fkey;
ALTER TABLE bookings ADD CONSTRAINT bookings_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_customer_id_fkey;
ALTER TABLE orders ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE ai_photo_sessions DROP CONSTRAINT IF EXISTS ai_photo_sessions_product_id_fkey;
ALTER TABLE ai_photo_sessions ADD CONSTRAINT ai_photo_sessions_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS card_brand TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS card_last4 TEXT;

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_email TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  details JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created ON admin_audit_log(created_at DESC);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT UNIQUE NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('percentage','fixed')),
  value INTEGER NOT NULL CHECK (value > 0),
  applies_to_plan TEXT CHECK (applies_to_plan IN ('starter','pro','business',NULL)),
  max_redemptions INTEGER,
  redemption_count INTEGER DEFAULT 0,
  expires_at TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);


-- Product variant option metadata
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS option_type TEXT DEFAULT 'custom';
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS option_name TEXT;
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS color_hex TEXT;

-- Subscription billing columns for tenant platform plans
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_subscription_status TEXT DEFAULT 'none';

-- Allow awaiting_payment status on bookings
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_status_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_status_check
  CHECK (status IN ('pending','awaiting_payment','confirmed','cancelled','completed','no_show'));

-- Custom domain verification token
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_verify_token TEXT;

-- Railway custom domain provisioning
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_railway_id TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_cname_target TEXT;

-- Domain purchase requests (tenant requests a domain, admin buys it via Railway)
CREATE TABLE IF NOT EXISTS domain_purchase_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  tld TEXT NOT NULL,
  status TEXT DEFAULT 'pending'
    CHECK (status IN ('pending','purchased','rejected','cancelled')),
  notes TEXT,
  price_cents INTEGER,
  stripe_session_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE domain_purchase_requests ADD COLUMN IF NOT EXISTS stripe_session_id TEXT;

-- Expand theme_id CHECK constraint to include 6 premium themes (sanitize first)
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_theme_id_check;
UPDATE tenants
  SET theme_id = 'editorial'
  WHERE theme_id NOT IN ('editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft','lens','barber','studio','ink','roster');
ALTER TABLE tenants ADD CONSTRAINT tenants_theme_id_check
  CHECK (theme_id IN ('editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft','lens','barber','studio','ink','roster'));

-- Email list opt-in
ALTER TABLE customers ADD COLUMN IF NOT EXISTS email_optin BOOLEAN DEFAULT FALSE;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS email_optin_at TIMESTAMPTZ;

-- Custom order requests
CREATE TABLE IF NOT EXISTS custom_order_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','read','responded')),
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Agency admin: allow tenants to be created without a Clerk user (unclaimed)
ALTER TABLE tenants ALTER COLUMN clerk_user_id DROP NOT NULL;
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_clerk_user_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_clerk_user_id ON tenants(clerk_user_id) WHERE clerk_user_id IS NOT NULL;

-- Flag tenants built by the platform admin on behalf of a client
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS created_by_admin BOOLEAN DEFAULT FALSE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS admin_created_by TEXT;

-- Client invite tokens: admin sends a link; client claims the tenant on sign-up
CREATE TABLE IF NOT EXISTS tenant_invites (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invite_email TEXT NOT NULL,
  token       TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  claimed_at  TIMESTAMPTZ,
  claimed_by  TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tenant_invites_token ON tenant_invites(token);
CREATE INDEX IF NOT EXISTS idx_tenant_invites_tenant ON tenant_invites(tenant_id);
ALTER TABLE tenant_invites ADD COLUMN IF NOT EXISTS followup_sent_at TIMESTAMPTZ;
ALTER TABLE tenant_invites ADD COLUMN IF NOT EXISTS expiry_notified_at TIMESTAMPTZ;

-- Page content: key/value text store for about text, contact info, etc.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS page_content JSONB DEFAULT '{}';

-- Allow lens theme; sanitize any rows with invalid theme_id before re-adding constraint
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_theme_id_check;
UPDATE tenants
  SET theme_id = 'editorial'
  WHERE theme_id NOT IN ('editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft','lens','barber','studio','ink','roster');
ALTER TABLE tenants ADD CONSTRAINT tenants_theme_id_check
  CHECK (theme_id IN ('editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft','lens','barber','studio','ink','roster'));

-- Custom domain hardening
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_status TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_records JSONB;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_checked_at TIMESTAMPTZ;
UPDATE tenants SET custom_domain_status = 'provisioning'
  WHERE custom_domain IS NOT NULL AND custom_domain_verified = TRUE AND custom_domain_status IS NULL;

-- A verified domain can belong to only one store (pending claims may overlap)
DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS tenants_custom_domain_verified_uniq
    ON tenants (custom_domain) WHERE custom_domain_verified IS TRUE;
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'Duplicate verified custom domains exist; unique index not created. Resolve duplicates and re-run.';
END $$;
CREATE INDEX IF NOT EXISTS tenants_custom_domain_idx ON tenants (custom_domain);

-- Domain purchases: idempotent webhook, refunds, renewal tracking
ALTER TABLE domain_purchase_requests ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT;
ALTER TABLE domain_purchase_requests ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
ALTER TABLE domain_purchase_requests ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS domain_purchase_requests_session_uniq
  ON domain_purchase_requests (stripe_session_id) WHERE stripe_session_id IS NOT NULL;

-- Repair page_content saved one level too deep ({"page_content": {...}}) by an earlier
-- client/server mismatch; promote the nested keys so the storefront can read them.
UPDATE tenants
SET page_content = (page_content - 'page_content') || (page_content -> 'page_content')
WHERE jsonb_typeof(page_content -> 'page_content') = 'object';

-- Business-wide weekly booking hours (used when a business has no staff, or a staff member sets none)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS business_hours JSONB;

-- Calendar ranges: either "I'm working in <city>" (bookings stay open, customers see the city)
-- or "blocked" (time off: no bookings can be made on those dates).
CREATE TABLE IF NOT EXISTS city_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  date_from DATE NOT NULL,
  date_to DATE NOT NULL,
  city_label TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CHECK (date_to >= date_from)
);
CREATE INDEX IF NOT EXISTS idx_city_schedules_tenant ON city_schedules(tenant_id, date_from, date_to);
ALTER TABLE city_schedules ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'city';
ALTER TABLE city_schedules DROP CONSTRAINT IF EXISTS city_schedules_kind_check;
ALTER TABLE city_schedules ADD CONSTRAINT city_schedules_kind_check CHECK (kind IN ('city', 'blocked'));
ALTER TABLE city_schedules ALTER COLUMN city_label DROP NOT NULL;

-- When we last filled in the connected Stripe account's public business name / statement descriptor
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_profile_synced_at TIMESTAMPTZ;

-- Which Stripe account holds a customer's stripe_customer_id / saved card (NULL = the platform account)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS stripe_account_id TEXT;

-- One ledger row per successful payment (Stripe retries webhooks); refund rows carry their refund id here instead
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_transactions_payment_ref ON platform_transactions(stripe_transfer_id) WHERE stripe_transfer_id IS NOT NULL;

-- Which discount code an order used; its usage_count goes up when the order is PAID, not when checkout starts
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_code_id UUID;

-- Business details collected before Stripe onboarding, used to pre-fill the connected account (no SSN / DOB / EIN)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_details JSONB;

-- A refund ledger row points at the payment row it refunds (so the admin page can show what is already refunded)
ALTER TABLE platform_transactions ADD COLUMN IF NOT EXISTS refund_of UUID REFERENCES platform_transactions(id) ON DELETE SET NULL;
UPDATE platform_transactions r
SET refund_of = (
  SELECT p.id FROM platform_transactions p
  WHERE p.reference_id = r.reference_id AND p.reference_type = r.reference_type
    AND p.gross_amount_cents = -r.gross_amount_cents AND p.created_at <= r.created_at
  ORDER BY p.created_at DESC LIMIT 1
)
WHERE r.gross_amount_cents < 0 AND r.refund_of IS NULL;

-- Set when a store is re-attached to its owner after the Clerk application changed (lets us roll back)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS previous_clerk_user_id TEXT;

-- What kind of business the owner picked in the setup wizard (drives suggested theme, starter services, Stripe category)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS business_type TEXT;

-- Booking workflow: how soon a customer can book, how late they may cancel/reschedule on their own, and the private link they use
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS booking_notice_minutes INTEGER DEFAULT 60;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cancel_window_hours INTEGER DEFAULT 24;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS manage_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_manage_token ON bookings(manage_token) WHERE manage_token IS NOT NULL;

-- Booking-first themes for barbers, salons and tattoo artists
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_theme_id_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_theme_id_check
  CHECK (theme_id IN ('editorial','minimal','bold','warm','classic','bright','obsidian','aurora','magazine','brutalist','neon-tokyo','craft','lens','barber','studio','ink','roster'));

-- The theme the wizard recommended for this store's business type (compare with theme_id to see if it was taken)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS recommended_theme_id TEXT;

-- Repair: tags / image_keys saved as a JSON *string* (double-encoded) instead of a JSON array. Made the Customers page crash
-- and hid service photos. Idempotent: only touches rows that hold a string.
UPDATE customers SET tags = (tags #>> '{}')::jsonb WHERE jsonb_typeof(tags) = 'string' AND (tags #>> '{}') ~ '^\s*\[';
UPDATE customers SET tags = '[]'::jsonb WHERE jsonb_typeof(tags) = 'string';
UPDATE services SET image_keys = (image_keys #>> '{}')::jsonb WHERE jsonb_typeof(image_keys) = 'string' AND (image_keys #>> '{}') ~ '^\s*\[';
UPDATE services SET image_keys = '[]'::jsonb WHERE jsonb_typeof(image_keys) = 'string';

-- Booking edit window: where it happens, reminders on a schedule, payment history
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS location TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS reminder_hours TEXT DEFAULT '24';
CREATE TABLE IF NOT EXISTS booking_reminders (
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  hours_before INTEGER NOT NULL,
  sent_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (booking_id, hours_before)
);
CREATE TABLE IF NOT EXISTS booking_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL,
  note TEXT,
  stripe_ref TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_booking_payments_booking ON booking_payments(booking_id);
INSERT INTO booking_reminders (booking_id, hours_before)
  SELECT id, 24 FROM bookings WHERE reminder_sent = TRUE
  ON CONFLICT DO NOTHING;

-- Milestones (first sale flyer): free for owners, one free redo; owners are opted in to the emails and can opt out
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS milestone_emails BOOLEAN DEFAULT TRUE;
CREATE TABLE IF NOT EXISTS milestones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  item_name TEXT,
  item_image_key TEXT,
  reference_type TEXT,
  reference_id UUID,
  flyer_runs INTEGER NOT NULL DEFAULT 0,
  flyer_keys JSONB NOT NULL DEFAULT '{}',
  generating_since TIMESTAMPTZ,
  emailed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (tenant_id, kind)
);

-- A Pro theme a Starter store picked: remembered, and switched on the moment they upgrade
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS desired_theme_id TEXT;

-- Repeating and part-of-day time off ("Mon-Fri 8am-5pm, ongoing", "every Tuesday 12-2"). Whole-day date ranges still live in city_schedules.
CREATE TABLE IF NOT EXISTS time_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Comma list of weekdays, 0 = Sunday ... 6 = Saturday. NULL = every day.
  weekdays TEXT,
  -- Local time window in the business's timezone. Both NULL = the whole day.
  start_time TEXT,
  end_time TEXT,
  date_from DATE NOT NULL,
  -- NULL = ongoing, no end date
  date_to DATE,
  label TEXT,
  created_via TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CHECK ((start_time IS NULL) = (end_time IS NULL)),
  CHECK (date_to IS NULL OR date_to >= date_from)
);
CREATE INDEX IF NOT EXISTS idx_time_blocks_tenant ON time_blocks(tenant_id, date_from);

-- Changes made by the calendar assistant, with what is needed to undo them
CREATE TABLE IF NOT EXISTS calendar_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  request_text TEXT,
  actions JSONB NOT NULL DEFAULT '[]',
  undo JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  undone_at TIMESTAMPTZ
);

-- Recurring (monthly) services: memberships and recurring appointments, billed with Stripe subscriptions on the store's own account
ALTER TABLE services ADD COLUMN IF NOT EXISTS billing_type TEXT NOT NULL DEFAULT 'one_time';
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_billing_type_check;
ALTER TABLE services ADD CONSTRAINT services_billing_type_check CHECK (billing_type IN ('one_time', 'recurring'));
-- membership = pay monthly for access; appointment = pay monthly and a repeating booking is kept on the calendar
ALTER TABLE services ADD COLUMN IF NOT EXISTS recurring_kind TEXT;
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_recurring_kind_check;
ALTER TABLE services ADD CONSTRAINT services_recurring_kind_check CHECK (recurring_kind IS NULL OR recurring_kind IN ('membership', 'appointment'));
ALTER TABLE services ADD COLUMN IF NOT EXISTS appointment_frequency TEXT;
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_appointment_frequency_check;
ALTER TABLE services ADD CONSTRAINT services_appointment_frequency_check CHECK (appointment_frequency IS NULL OR appointment_frequency IN ('weekly', 'biweekly'));

-- The legal name shown in the customer's recurring-billing authorization (falls back to the store name)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS legal_name TEXT;

CREATE TABLE IF NOT EXISTS recurring_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service_id UUID REFERENCES services(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone TEXT,
  service_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('membership', 'appointment')),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  stripe_account_id TEXT NOT NULL,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'incomplete' CHECK (status IN ('incomplete', 'active', 'past_due', 'canceled')),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  current_period_end TIMESTAMPTZ,
  -- Recurring appointments: first session, how often, who, and how long
  frequency TEXT CHECK (frequency IS NULL OR frequency IN ('weekly', 'biweekly')),
  first_start TIMESTAMPTZ,
  duration_minutes INTEGER,
  staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  manage_token TEXT NOT NULL UNIQUE,
  -- What the customer agreed to, and when
  consent JSONB NOT NULL DEFAULT '{}',
  canceled_at TIMESTAMPTZ,
  ended_reason TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_recurring_tenant ON recurring_subscriptions(tenant_id, status);

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS recurring_id UUID REFERENCES recurring_subscriptions(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_recurring_slot ON bookings(recurring_id, start_time) WHERE recurring_id IS NOT NULL;

ALTER TABLE platform_transactions DROP CONSTRAINT IF EXISTS platform_transactions_reference_type_check;
ALTER TABLE platform_transactions ADD CONSTRAINT platform_transactions_reference_type_check CHECK (reference_type IN ('order','booking','ai_photo','subscription'));
ALTER TABLE recurring_subscriptions ADD COLUMN IF NOT EXISTS skipped JSONB NOT NULL DEFAULT '[]';
ALTER TABLE services ADD COLUMN IF NOT EXISTS stripe_product_id TEXT;
ALTER TABLE services ADD COLUMN IF NOT EXISTS stripe_product_account TEXT;

-- Announcements from the platform to its store owners (email and/or an alert in the dashboard)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS product_updates_emails BOOLEAN DEFAULT TRUE;
CREATE TABLE IF NOT EXISTS announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  cta_label TEXT,
  cta_url TEXT,
  send_email BOOLEAN NOT NULL DEFAULT TRUE,
  send_alert BOOLEAN NOT NULL DEFAULT TRUE,
  -- { plans: ['starter','pro','business'] (empty = all), launched_only: boolean }
  audience JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'paused')),
  scheduled_for TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  recipient_count INTEGER NOT NULL DEFAULT 0,
  emailed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
-- One row per store per announcement: the guard that nobody is sent the same one twice, and what the dashboard bell shows
CREATE TABLE IF NOT EXISTS announcement_deliveries (
  announcement_id UUID NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email_status TEXT CHECK (email_status IN ('sent', 'failed', 'skipped')),
  email_error TEXT,
  alert BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (announcement_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS idx_announcement_deliveries_tenant ON announcement_deliveries(tenant_id, created_at DESC);

-- Nightly database backups sent to storage outside Railway
CREATE TABLE IF NOT EXISTS backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  object_key TEXT,
  size_bytes BIGINT,
  table_count INTEGER,
  row_count BIGINT,
  error TEXT,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  duration_ms INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_created ON backup_runs(created_at DESC);

-- Calendar sync (Google and Outlook): connection state, event ids on bookings, and "block my busy times"
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS google_cal_refresh_token TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS google_cal_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS google_cal_error TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS outlook_cal_refresh_token TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS outlook_cal_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS outlook_cal_error TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS calendar_block_busy BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS google_event_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS outlook_event_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS calendar_synced_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_bookings_calendar_sync ON bookings(start_time) WHERE calendar_synced_at IS NULL;

-- Service options: one service with several choices (e.g. Kids / Adult / Long hair), each with its own price and length
CREATE TABLE IF NOT EXISTS service_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_service_options_service ON service_options(service_id, sort_order);
-- What was booked: the option chosen and the appointment length at that time
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS service_option_id UUID;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS option_name TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS duration_minutes INTEGER;

-- Owners can put their team in the order they want shown on the site
ALTER TABLE staff ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

-- Products with a custom option (e.g. Lash Style) can let the customer pick more than one (e.g. 2 styles)
ALTER TABLE products ADD COLUMN IF NOT EXISTS custom_pick_count INTEGER NOT NULL DEFAULT 1;

-- Card disputes (chargebacks) opened against a store's payments. Recorded from Stripe's charge.dispute.* webhooks.
CREATE TABLE IF NOT EXISTS disputes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
  stripe_dispute_id TEXT UNIQUE NOT NULL,
  stripe_account_id TEXT,
  stripe_charge_id TEXT,
  payment_intent_id TEXT,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  reason TEXT,
  status TEXT NOT NULL,
  evidence_due_by TIMESTAMPTZ,
  opened_at TIMESTAMPTZ DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  tenant_notified_at TIMESTAMPTZ,
  admin_notified_at TIMESTAMPTZ,
  closed_notified_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_disputes_tenant ON disputes(tenant_id, opened_at DESC);

-- When a store drops to Starter, items over the plan limit are hidden after a grace period (and come back on upgrade).
-- plan_hidden marks items WE switched off (is_active = FALSE), so an upgrade restores exactly those.
ALTER TABLE products ADD COLUMN IF NOT EXISTS plan_hidden BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE services ADD COLUMN IF NOT EXISTS plan_hidden BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS downgraded_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS downgrade_notified_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS downgrade_reminded_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS downgrade_enforced_at TIMESTAMPTZ;

-- An admin restricted this store to Starter because its plan payment failed. Stays until the plan is paid (or an admin sets a plan).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS billing_restricted_at TIMESTAMPTZ;
