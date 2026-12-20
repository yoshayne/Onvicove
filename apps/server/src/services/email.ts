import { db } from '../db/client';
import { getBaseUrl } from '../lib/baseUrl';

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

const SENDER = {
  name: process.env.BREVO_SENDER_NAME || 'Shop Suite Direct',
  email: process.env.BREVO_SENDER_EMAIL || 'no-reply@shopsuitedirect.com',
};

/** Everyone on ADMIN_EMAILS gets platform notifications (not just the first address). */
function adminRecipients(): { email: string; name: string }[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)
    .map((email) => ({ email, name: 'Shop Suite Direct Admin' }));
}

function btn(text: string, url: string) {
  return `<p style="margin:24px 0"><a href="${url}" style="display:inline-block;padding:12px 24px;background:#111111;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600">${text}</a></p>`;
}

/** `brand` is the store's name on customer-facing emails; platform emails keep Shop Suite Direct. */
function wrap(title: string, body: string, brand?: string) {
  const name = (brand ?? '').trim() || 'Shop Suite Direct';
  const footer = brand?.trim()
    ? `${escapeHtml(name)} · Sent through Shop Suite Direct.`
    : `Shop Suite Direct · You're receiving this because you have an account with us.`;
  return `<!DOCTYPE html><html><body style="font-family:sans-serif;color:#1e293b;max-width:600px;margin:0 auto;padding:32px 16px">
    <p style="font-weight:700;font-size:18px;margin-bottom:24px">${escapeHtml(name)}</p>
    <h2 style="font-size:22px;margin-bottom:16px">${title}</h2>
    ${body}
    <hr style="margin-top:40px;border:none;border-top:1px solid #e2e8f0"/>
    <p style="font-size:12px;color:#94a3b8;margin-top:16px">${footer}</p>
  </body></html>`;
}

function escapeHtml(t: string) {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A display name that is safe in an email From header. */
function safeFromName(name?: string | null): string | null {
  const cleaned = (name ?? '').replace(/[<>"\\\r\n]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return cleaned || null;
}

/**
 * Where a customer's reply should go: the store's contact email, else its owner. (The sending address is ours, so
 * without this a reply would go to a mailbox nobody reads.) Found by tenant id, or by name when only one store has it.
 */
async function storeReplyTo(data: { tenantId?: string; companyName?: string }): Promise<{ email: string } | undefined> {
  try {
    const rows = data.tenantId
      ? await db`SELECT t.page_content->>'contact.email' AS contact, u.email AS owner FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id WHERE t.id = ${data.tenantId} LIMIT 2`
      : data.companyName
        ? await db`SELECT t.page_content->>'contact.email' AS contact, u.email AS owner FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id WHERE t.company_name = ${data.companyName} LIMIT 2`
        : [];
    if (rows.length !== 1) return undefined;
    const email = ((rows[0].contact as string | null)?.trim() || (rows[0].owner as string | null)) ?? '';
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email } : undefined;
  } catch {
    return undefined;
  }
}

interface EmailMeta {
  tenantId?: string;
  type?: string;
  referenceType?: string;
  referenceId?: string;
}

export async function sendTransacEmail(payload: {
  to: { email: string; name: string }[];
  subject: string;
  htmlContent: string;
  replyTo?: { email: string };
  /** Display name shown as the sender (the sending address stays ours). Customer emails use the store's name. */
  fromName?: string;
}, meta?: EmailMeta): Promise<void> {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error('BREVO_API_KEY environment variable is required');

  let sendError: string | null = null;

  const response = await fetch(BREVO_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'api-key': apiKey,
    },
    body: JSON.stringify({ sender: { name: safeFromName(payload.fromName) ?? SENDER.name, email: SENDER.email }, ...(({ fromName: _f, ...rest }) => rest)(payload) }),
  });

  if (!response.ok) {
    const text = await response.text();
    sendError = `Brevo API error (${response.status}): ${text}`;
  }

  if (meta?.tenantId && meta.type) {
    const recipient = payload.to[0];
    db`
      INSERT INTO email_log (tenant_id, type, to_email, to_name, subject, html_content, status, error_message, reference_type, reference_id)
      VALUES (
        ${meta.tenantId}, ${meta.type}, ${recipient.email}, ${recipient.name ?? null},
        ${payload.subject}, ${payload.htmlContent},
        ${sendError ? 'failed' : 'sent'}, ${sendError ?? null},
        ${meta.referenceType ?? null}, ${meta.referenceId ? meta.referenceId : null}
      )
    `.catch((err: unknown) => console.error('email_log insert error:', err));
  }

  if (sendError) throw new Error(sendError);
}

// ─── Tenant lifecycle ────────────────────────────────────────────────────────

export async function sendTenantWelcome(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Welcome to Shop Suite Direct, ${data.toName.split(' ')[0]}!`,
    htmlContent: wrap('Your account is ready 🎉', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Welcome to Shop Suite Direct! Your business <strong>${data.companyName}</strong> is set up and ready to go.</p>
      <p>Here's what to do next:</p>
      <ol style="line-height:2">
        <li>Connect your Stripe account so you can accept payments</li>
        <li>Add your products or services</li>
        <li>Share your storefront link with customers</li>
      </ol>
      ${btn('Go to Dashboard', data.dashboardUrl)}
    `),
  });
}

export async function sendSiteLive(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  storefrontUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your ${data.companyName} storefront is live!`,
    htmlContent: wrap('Your site is live', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Your <strong>${data.companyName}</strong> storefront is now live and accepting visitors.</p>
      ${btn('View your storefront', data.storefrontUrl)}
      <p style="font-size:13px;color:#64748b">Share this link with your customers to start getting orders and bookings.</p>
    `),
  });
}

export async function sendPlanUpgraded(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  newPlan: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `You're now on the ${data.newPlan} plan`,
    htmlContent: wrap(`Upgraded to ${data.newPlan}`, `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Your <strong>${data.companyName}</strong> account has been upgraded to the <strong>${data.newPlan}</strong> plan.</p>
      <p>Your new limits and features are active immediately.</p>
      ${btn('View your dashboard', data.dashboardUrl)}
    `),
  });
}

export async function sendPlanDowngraded(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  newPlan: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your plan has changed — ${data.companyName}`,
    htmlContent: wrap('Plan change notice', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Your <strong>${data.companyName}</strong> account has been moved to the <strong>${data.newPlan}</strong> plan.</p>
      <p>Some features or item limits may have changed. Log in to review your account.</p>
      ${btn('Go to dashboard', data.dashboardUrl)}
      <p style="font-size:13px;color:#64748b">Questions? Reply to this email and we'll help.</p>
    `),
  });
}

export async function sendAccountSuspended(data: {
  toEmail: string;
  toName: string;
  companyName: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your Shop Suite Direct account has been paused`,
    htmlContent: wrap('Account paused', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Your <strong>${data.companyName}</strong> account has been temporarily paused by our team.</p>
      <p>Your storefront is not currently visible to customers.</p>
      <p>Please reply to this email if you have questions or believe this is an error.</p>
    `),
  });
}

// ─── Stripe nudges ───────────────────────────────────────────────────────────

export async function sendAccountReactivated(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your ${data.companyName} account has been reactivated`,
    htmlContent: wrap('Your account is active again', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Your <strong>${data.companyName}</strong> account has been reactivated. Your storefront is live and accepting customers again.</p>
      ${btn('Go to dashboard', data.dashboardUrl)}
      <p style="font-size:13px;color:#64748b">Questions? Reply to this email and we'll help.</p>
    `),
  });
}

function missingList(missing?: string[]): string {
  if (!missing || missing.length === 0) return '';
  return `<p>Stripe still needs:</p><ul style="line-height:1.9">${missing.map((m) => `<li>${m}</li>`).join('')}</ul>`;
}

export async function sendStripeNudge(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  connectUrl: string;
  /** Set when they already started with Stripe: the plain-language items still missing */
  missing?: string[];
  started?: boolean;
}): Promise<void> {
  const first = data.toName.split(' ')[0];
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: data.started
      ? `Almost there: finish your payment setup — ${data.companyName}`
      : `Connect Stripe to start accepting payments — ${data.companyName}`,
    htmlContent: wrap(data.started ? 'You\'re almost ready to get paid' : 'One step left: set up payments', `
      <p>Hi ${first},</p>
      ${data.started
        ? `<p>You started setting up payments for <strong>${data.companyName}</strong>, but Stripe needs a little more before customers can pay you.</p>${missingList(data.missing)}<p>Stripe saved what you already entered, so it only takes a couple of minutes.</p>`
        : `<p>Your <strong>${data.companyName}</strong> storefront is live, but payments aren't set up yet, so customers can't pay you.</p><p>It takes about 5 minutes. Have your ID and bank account handy.</p>`}
      ${btn(data.started ? 'Finish setup' : 'Set up payments', data.connectUrl)}
      <p style="font-size:13px;color:#64748b">Stripe is free to connect. Shop Suite Direct takes a small platform fee per transaction. See your dashboard for details. Questions? Just reply to this email.</p>
    `),
  });
}

export async function sendStripeReminder(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  connectUrl: string;
  missing?: string[];
  started?: boolean;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Reminder: you still can't get paid — ${data.companyName}`,
    htmlContent: wrap('Still waiting on payment setup', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      ${data.started
        ? `<p>It's been a few days and <strong>${data.companyName}</strong> still can't take payments because Stripe is missing some details.</p>${missingList(data.missing)}`
        : `<p>It's been a few days and <strong>${data.companyName}</strong> still doesn't have payments set up.</p><p>Without it, customers can browse your storefront but can't complete purchases or bookings.</p>`}
      ${btn(data.started ? 'Finish setup' : 'Set up payments', data.connectUrl)}
      <p style="font-size:13px;color:#64748b">Need help? Reply to this email and we'll walk you through it.</p>
    `),
  });
}

export async function sendStripeConnected(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Stripe connected — you're ready to accept payments`,
    htmlContent: wrap('You\'re ready to get paid!', `
      <p>Hi ${data.toName.split(' ')[0]},</p>
      <p>Your Stripe account is connected to <strong>${data.companyName}</strong>. Payments from customers will be deposited directly to your bank account.</p>
      ${btn('Go to dashboard', data.dashboardUrl)}
    `),
  });
}

// ─── Customer transactional ──────────────────────────────────────────────────

interface BookingEmailData {
  toEmail: string;
  toName: string;
  serviceName: string;
  startTime: string;
  endTime: string;
  companyName: string;
  tenantId?: string;
  bookingId?: string;
  /** Private link to reschedule or cancel */
  manageUrl?: string;
  cancelWindowHours?: number;
  /** Where the appointment takes place */
  location?: string | null;
  /** For reminders: "in about 2 hours", "tomorrow"… */
  whenLabel?: string;
}

function locationLine(data: BookingEmailData): string {
  return data.location ? `<p><strong>Where:</strong> ${data.location.replace(/</g, '&lt;')}</p>` : '';
}

function manageBlock(data: BookingEmailData): string {
  if (!data.manageUrl) return '';
  return `<p style="font-size:14px;color:#475569">Need to change plans? You can reschedule or cancel${data.cancelWindowHours ? ` up to ${data.cancelWindowHours} hours before your appointment` : ''}.</p>${btn('Reschedule or cancel', data.manageUrl)}`;
}

interface OrderEmailData {
  toEmail: string;
  toName: string;
  orderNumber: string;
  totalCents: number;
  companyName: string;
  tenantId?: string;
  orderId?: string;
}

export async function sendBookingConfirmation(data: BookingEmailData): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Booking confirmed — ${data.companyName}`,
    htmlContent: wrap('Your booking is confirmed!', `
      <p>Hi ${data.toName},</p>
      <p>Your appointment for <strong>${data.serviceName}</strong> with <strong>${data.companyName}</strong> is confirmed.</p>
      <p><strong>Start:</strong> ${data.startTime}</p>
      <p><strong>End:</strong> ${data.endTime}</p>
      ${locationLine(data)}
      <p>Thank you — we look forward to seeing you!</p>
      ${manageBlock(data)}
    `, data.companyName),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'booking_confirmation', referenceType: 'booking', referenceId: data.bookingId } : undefined);
}

export async function sendBookingReminder(data: BookingEmailData): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Reminder: your appointment ${data.whenLabel ?? 'is coming up'} — ${data.companyName}`,
    htmlContent: wrap('Appointment reminder', `
      <p>Hi ${data.toName},</p>
      <p>This is a reminder for your upcoming appointment for <strong>${data.serviceName}</strong> with <strong>${data.companyName}</strong>.</p>
      <p><strong>Start:</strong> ${data.startTime}</p>
      <p><strong>End:</strong> ${data.endTime}</p>
      ${locationLine(data)}
      <p>See you soon!</p>
      ${manageBlock(data)}
    `, data.companyName),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'booking_reminder', referenceType: 'booking', referenceId: data.bookingId } : undefined);
}

export async function sendBookingCancelled(data: BookingEmailData): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Appointment cancelled — ${data.companyName}`,
    htmlContent: wrap('Your appointment has been cancelled', `
      <p>Hi ${data.toName},</p>
      <p>Your appointment for <strong>${data.serviceName}</strong> with <strong>${data.companyName}</strong> has been cancelled.</p>
      <p>If you'd like to rebook or have questions, please contact ${data.companyName} directly.</p>
    `, data.companyName),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'booking_cancelled', referenceType: 'booking', referenceId: data.bookingId } : undefined);
}

export async function sendOrderConfirmation(data: OrderEmailData): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Order confirmed — ${data.orderNumber}`,
    htmlContent: wrap('Thank you for your order!', `
      <p>Hi ${data.toName},</p>
      <p>Your order <strong>${data.orderNumber}</strong> with <strong>${data.companyName}</strong> has been received.</p>
      <p><strong>Total:</strong> $${(data.totalCents / 100).toFixed(2)}</p>
      <p>We'll send you a shipping confirmation with tracking info once your order is on its way.</p>
    `, data.companyName),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'order_confirmation', referenceType: 'order', referenceId: data.orderId } : undefined);
}

export async function sendOrderShipped(data: {
  toEmail: string;
  toName: string;
  orderNumber: string;
  companyName: string;
  trackingNumber: string;
  trackingUrl: string | null;
}): Promise<void> {
  const trackingBlock = data.trackingUrl
    ? `${btn('Track your shipment', data.trackingUrl)}<p style="font-size:13px;color:#64748b">Or use tracking number: <strong>${data.trackingNumber}</strong></p>`
    : `<p><strong>Tracking number:</strong> ${data.trackingNumber}</p>`;

  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your order has shipped — ${data.orderNumber}`,
    htmlContent: wrap('Your order is on its way!', `
      <p>Hi ${data.toName},</p>
      <p>Good news! Your order <strong>${data.orderNumber}</strong> from <strong>${data.companyName}</strong> has shipped.</p>
      ${trackingBlock}
    `, data.companyName),
  });
}

export async function sendOrderRefunded(data: {
  toEmail: string;
  toName: string;
  orderNumber: string;
  totalCents: number;
  companyName: string;
}): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Refund processed — ${data.orderNumber}`,
    htmlContent: wrap('Your refund has been processed', `
      <p>Hi ${data.toName},</p>
      <p>Your refund of <strong>$${(data.totalCents / 100).toFixed(2)}</strong> for order <strong>${data.orderNumber}</strong> with <strong>${data.companyName}</strong> has been processed.</p>
      <p>Funds typically appear in your account within 5–10 business days depending on your bank.</p>
    `, data.companyName),
  });
}

export async function sendBookingRefunded(data: {
  toEmail: string;
  toName: string;
  serviceName: string;
  amountCents: number;
  companyName: string;
  tenantId?: string;
  bookingId?: string;
}): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Refund processed — ${data.companyName}`,
    htmlContent: wrap('Your refund has been processed', `
      <p>Hi ${data.toName},</p>
      <p>Your payment of <strong>$${(data.amountCents / 100).toFixed(2)}</strong> for <strong>${data.serviceName}</strong> with <strong>${data.companyName}</strong> has been refunded.</p>
      <p>Funds typically appear in your account within 5–10 business days depending on your bank.</p>
    `, data.companyName),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'booking_refunded', referenceType: 'booking', referenceId: data.bookingId } : undefined);
}

interface PaymentLinkEmailData {
  toEmail: string;
  toName: string;
  serviceName: string;
  amountCents: number;
  companyName: string;
  bookingId: string;
  tenantId?: string;
  baseUrl?: string;
}

export async function sendPaymentLinkEmail(data: PaymentLinkEmailData): Promise<void> {
  const baseUrl = data.baseUrl ?? getBaseUrl();
  const payUrl = `${baseUrl}/pay/booking/${data.bookingId}`;
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Payment requested — ${data.companyName}`,
    htmlContent: wrap('Remaining balance due', `
      <p>Hi ${data.toName},</p>
      <p>Thanks for visiting <strong>${data.companyName}</strong>! Your <strong>${data.serviceName}</strong> appointment has a remaining balance of <strong>$${(data.amountCents / 100).toFixed(2)}</strong>.</p>
      ${btn('Pay now', payUrl)}
      <p style="font-size:13px;color:#64748b">Or copy this link: ${payUrl}</p>
    `, data.companyName),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'payment_link', referenceType: 'booking', referenceId: data.bookingId } : undefined);
}

export async function sendFirstSaleMilestone(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  itemName: string | null;
  dashboardUrl: string;
  settingsUrl: string;
  hasFlyers: boolean;
  /** The flyer shown in the email itself */
  flyerUrl?: string;
  kind?: 'order' | 'booking';
  /** An admin's test send */
  preview?: boolean;
  tenantId?: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `${data.preview ? '[TEST] ' : ''}🎉 Congratulations on your first ${data.kind === 'booking' ? 'booking' : 'sale'}, ${data.companyName}!`,
    htmlContent: wrap(data.kind === 'booking' ? 'You got your first booking!' : 'You made your first sale!', `
      <p>Hi ${escapeHtml(data.toName.split(' ')[0])},</p>
      <p>Congratulations! <strong>${escapeHtml(data.companyName)}</strong> ${data.kind === 'booking' ? 'got its first booking' : 'made its first sale'}${data.itemName ? ` — <strong>${escapeHtml(data.itemName)}</strong>` : ''}. That is a real milestone, and it started with you putting yourself out there.</p>
      <p>${data.hasFlyers ? 'We made two ready-to-post flyers for you, free: one for your feed and one for Stories.' : 'We have a ready-to-post flyer waiting for you, free: one tap in your dashboard creates it.'} Share it, tell people where to buy, and keep the momentum going.</p>
      ${data.flyerUrl ? `<p style="text-align:center"><img src="${data.flyerUrl}" alt="Your flyer" width="320" style="max-width:100%;border-radius:12px;border:1px solid #e2e8f0"/></p>` : ''}
      ${btn(data.hasFlyers ? 'Download my flyers' : 'Create my flyer', data.dashboardUrl)}
      <p style="font-size:13px;color:#64748b">Want a different look? You can try another layout once, free, from the same page.</p>
      <p style="font-size:12px;color:#94a3b8">We send a note like this for big moments in your business. Prefer not to get them? <a href="${data.settingsUrl}" style="color:#94a3b8">Turn them off in Settings</a> — your flyers will still be waiting in your dashboard.</p>
    `),
  }, data.tenantId ? { tenantId: data.tenantId, type: 'milestone_first_sale' } : undefined);
}

// ─── Recurring plans (memberships and recurring appointments) ────────────────

interface RecurringEmailBase {
  toEmail: string;
  toName: string;
  serviceName: string;
  amountCents: number;
  companyName: string;
  manageUrl: string;
  tenantId: string;
  referenceId: string;
}
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

export async function sendRecurringStarted(data: RecurringEmailBase & { appointmentLine?: string }): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your plan is active, ${data.companyName}`,
    htmlContent: wrap('Your monthly plan is active', `
      <p>Hi ${escapeHtml(data.toName)},</p>
      <p>Thanks for joining <strong>${escapeHtml(data.serviceName)}</strong> with <strong>${escapeHtml(data.companyName)}</strong>. You were charged <strong>${money(data.amountCents)}</strong> today, and it renews automatically every month until you cancel.</p>
      ${data.appointmentLine ? `<p>${escapeHtml(data.appointmentLine)}</p>` : ''}
      ${btn('Manage or cancel my plan', data.manageUrl)}
      <p style="font-size:13px;color:#64748b">If you cancel, you keep your plan until the end of the period you already paid for. Payments already made are not refunded automatically.</p>
    `, data.companyName),
  }, { tenantId: data.tenantId, type: 'recurring_started', referenceType: 'subscription', referenceId: data.referenceId });
}

export async function sendRecurringRenewed(data: RecurringEmailBase): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Payment received, ${data.companyName}`,
    htmlContent: wrap('Your monthly payment went through', `
      <p>Hi ${escapeHtml(data.toName)},</p>
      <p>We received your <strong>${money(data.amountCents)}</strong> payment for <strong>${escapeHtml(data.serviceName)}</strong>. Thank you!</p>
      ${btn('Manage or cancel my plan', data.manageUrl)}
    `, data.companyName),
  }, { tenantId: data.tenantId, type: 'recurring_renewed', referenceType: 'subscription', referenceId: data.referenceId });
}

export async function sendRecurringPaymentFailed(data: RecurringEmailBase & { attempt: number; maxAttempts: number; payUrl?: string | null }): Promise<void> {
  const left = Math.max(data.maxAttempts - data.attempt, 0);
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your payment didn't go through, ${data.companyName}`,
    htmlContent: wrap('We couldn\'t process your payment', `
      <p>Hi ${escapeHtml(data.toName)},</p>
      <p>The <strong>${money(data.amountCents)}</strong> payment for <strong>${escapeHtml(data.serviceName)}</strong> didn't go through.</p>
      <p>We'll try again automatically${left > 0 ? ` (${left} more ${left === 1 ? 'try' : 'tries'})` : ''}. If it still can't be charged, your plan will end.</p>
      ${btn('Update my card', data.manageUrl)}
      ${data.payUrl ? `<p style="font-size:13px;color:#64748b">Or <a href="${data.payUrl}" style="color:#64748b">pay this invoice directly</a>.</p>` : ''}
    `, data.companyName),
  }, { tenantId: data.tenantId, type: 'recurring_payment_failed', referenceType: 'subscription', referenceId: data.referenceId });
}

export async function sendRecurringEnded(data: RecurringEmailBase & { reason: 'payment_failed' | 'canceled'; endsOn?: string | null }): Promise<void> {
  const body = data.reason === 'payment_failed'
    ? `<p>We couldn't collect your monthly payment after several tries, so your plan for <strong>${escapeHtml(data.serviceName)}</strong> has ended.</p><p>You're welcome to sign up again anytime.</p>`
    : `<p>Your plan for <strong>${escapeHtml(data.serviceName)}</strong> has been cancelled${data.endsOn ? `. You keep it until <strong>${escapeHtml(data.endsOn)}</strong>` : ''}. You won't be charged again.</p>`;
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your plan has ${data.reason === 'payment_failed' ? 'ended' : 'been cancelled'}, ${data.companyName}`,
    htmlContent: wrap(data.reason === 'payment_failed' ? 'Your plan has ended' : 'Your plan is cancelled', `<p>Hi ${escapeHtml(data.toName)},</p>${body}`, data.companyName),
  }, { tenantId: data.tenantId, type: 'recurring_ended', referenceType: 'subscription', referenceId: data.referenceId });
}

/** A short note to the store owner about something on a customer's plan */
export async function sendTenantRecurringNotice(data: { tenantEmail: string; companyName: string; subject: string; lines: string[] }): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.tenantEmail }],
    subject: data.subject,
    htmlContent: wrap(data.subject, data.lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(''), undefined),
  });
}

// ─── Platform announcements (what's new) ─────────────────────────────────────

export async function sendAnnouncementEmail(data: {
  toEmail: string;
  toName: string;
  title: string;
  bodyHtml: string;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  unsubscribeUrl: string;
  tenantId?: string;
  announcementId?: string;
  preview?: boolean;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `${data.preview ? '[TEST] ' : ''}${data.title}`,
    htmlContent: wrap(escapeHtml(data.title), `
      ${data.bodyHtml}
      ${data.ctaLabel && data.ctaUrl ? btn(escapeHtml(data.ctaLabel), data.ctaUrl) : ''}
      <p style="font-size:12px;color:#94a3b8;margin-top:28px">You're getting this because you have a Shop Suite Direct account. <a href="${data.unsubscribeUrl}" style="color:#94a3b8">Unsubscribe from product updates</a>. You'll still get booking, payment and account emails.</p>
    `),
  }, data.tenantId && !data.preview ? { tenantId: data.tenantId, type: 'announcement', referenceType: 'announcement', referenceId: data.announcementId } : undefined);
}

// ─── Admin notifications ─────────────────────────────────────────────────────

export async function sendAdminNewSignup(data: {
  companyName: string;
  ownerEmail: string;
  plan: string;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `New signup: ${data.companyName}`,
    htmlContent: wrap('New tenant signed up', `
      <p><strong>Company:</strong> ${data.companyName}</p>
      <p><strong>Owner email:</strong> ${data.ownerEmail}</p>
      <p><strong>Plan:</strong> ${data.plan}</p>
    `),
  });
}

/** Someone created an account (before they have set up a store). */
export async function sendAdminNewUser(data: { email: string; name: string | null }): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `New signup: ${data.name || data.email}`,
    htmlContent: wrap('Someone new signed up', `
      <p><strong>Name:</strong> ${data.name || '-'}</p>
      <p><strong>Email:</strong> ${data.email}</p>
      <p>They haven't set up a store yet. You'll get another email when they do.</p>
      ${btn('View tenants', `${getBaseUrl()}/admin/tenants`)}
    `),
  });
}

export async function sendAdminStripeConnected(data: {
  companyName: string;
  ownerEmail: string;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `Stripe connected: ${data.companyName}`,
    htmlContent: wrap('Tenant connected Stripe', `
      <p><strong>Company:</strong> ${data.companyName}</p>
      <p><strong>Owner email:</strong> ${data.ownerEmail}</p>
    `),
  });
}

export async function sendAdminRefund(data: {
  companyName: string;
  referenceType: string;
  referenceId: string;
  amountCents: number;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `Refund processed: $${(data.amountCents / 100).toFixed(2)} — ${data.companyName}`,
    htmlContent: wrap('Refund processed', `
      <p><strong>Tenant:</strong> ${data.companyName}</p>
      <p><strong>Type:</strong> ${data.referenceType}</p>
      <p><strong>Reference ID:</strong> ${data.referenceId}</p>
      <p><strong>Amount:</strong> $${(data.amountCents / 100).toFixed(2)}</p>
    `),
  });
}

export async function sendAdminDomainPurchaseRequest(data: {
  companyName: string;
  ownerEmail: string;
  domain: string;
  requestId: string;
  adminUrl: string;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `Domain purchase request: ${data.domain} — ${data.companyName}`,
    htmlContent: wrap('New domain purchase request', `
      <p><strong>Domain requested:</strong> ${data.domain}</p>
      <p><strong>Tenant:</strong> ${data.companyName}</p>
      <p><strong>Owner email:</strong> ${data.ownerEmail}</p>
      <p>Purchase this domain at <a href="https://railway.com/domains">railway.com/domains</a>, attach it to the production service, then mark this request as purchased from the admin panel.</p>
      ${btn('View request in admin', data.adminUrl)}
    `),
  });
}

export async function sendTenantDomainRequestReceived(data: {
  toEmail: string;
  toName: string;
  domain: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Domain request received — ${data.domain}`,
    htmlContent: wrap('We received your domain request', `
      <p>Hi ${data.toName},</p>
      <p>We've received your request for <strong>${data.domain}</strong>.</p>
      <p>Our team will purchase and configure it for you — usually within 1 business day. We'll email you once it's live.</p>
      <p>Questions? Just reply to this email.</p>
    `),
  });
}

export async function sendTenantDomainPurchased(data: {
  toEmail: string;
  toName: string;
  domain: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Your domain is live — ${data.domain}`,
    htmlContent: wrap('Your domain is ready', `
      <p>Hi ${data.toName},</p>
      <p>Your domain <strong>${data.domain}</strong> has been purchased and connected to your store. It's live now!</p>
      ${btn('Visit your store', `https://${data.domain}`)}
      <p>SSL is included and renews automatically. No action needed on your end.</p>
    `),
  });
}

// ─── Subscriber notifications ────────────────────────────────────────────────

export async function sendSubscriberWelcome(data: {
  toEmail: string;
  toName: string;
  companyName: string;
}): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName || data.toEmail }],
    subject: `Thanks for subscribing to ${data.companyName}!`,
    htmlContent: wrap(`You're on the list!`, `
      <p>Hi${data.toName ? ` ${data.toName.split(' ')[0]}` : ''},</p>
      <p>Thanks for subscribing to <strong>${data.companyName}</strong>. You'll be the first to hear about new products, offers, and updates.</p>
      <p style="font-size:13px;color:#64748b">If you didn't subscribe, you can safely ignore this email.</p>
    `, data.companyName),
  });
}

export async function sendTenantNewSubscriber(data: {
  tenantEmail: string;
  companyName: string;
  subscriberEmail: string;
  subscriberName: string | null;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.companyName }],
    subject: `New subscriber — ${data.companyName}`,
    htmlContent: wrap('Someone joined your list', `
      <p>A new customer subscribed to your email list on <strong>${data.companyName}</strong>.</p>
      <p><strong>Email:</strong> ${data.subscriberEmail}</p>
      ${data.subscriberName ? `<p><strong>Name:</strong> ${data.subscriberName}</p>` : ''}
    `),
  });
}

// ─── Tenant order / booking notifications ────────────────────────────────────

export async function sendTenantNewOrder(data: {
  tenantEmail: string;
  companyName: string;
  orderNumber: string;
  customerName: string;
  customerEmail: string;
  totalCents: number;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.companyName }],
    subject: `New order — ${data.orderNumber}`,
    htmlContent: wrap('You got an order!', `
      <p>A new order was placed on <strong>${data.companyName}</strong>.</p>
      <p><strong>Order #:</strong> ${data.orderNumber}</p>
      <p><strong>Customer:</strong> ${data.customerName} (${data.customerEmail})</p>
      <p><strong>Total:</strong> $${(data.totalCents / 100).toFixed(2)}</p>
      ${btn('View order', data.dashboardUrl)}
    `),
  });
}

export async function sendTenantNewBooking(data: {
  tenantEmail: string;
  companyName: string;
  serviceName: string;
  customerName: string;
  customerEmail: string;
  startTime: string;
  endTime: string;
  dashboardUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.companyName }],
    subject: `New booking — ${data.serviceName}`,
    htmlContent: wrap('New appointment booked', `
      <p>A new booking was made on <strong>${data.companyName}</strong>.</p>
      <p><strong>Service:</strong> ${data.serviceName}</p>
      <p><strong>Customer:</strong> ${data.customerName} (${data.customerEmail})</p>
      <p><strong>Start:</strong> ${data.startTime}</p>
      <p><strong>End:</strong> ${data.endTime}</p>
      ${btn('View booking', data.dashboardUrl)}
    `),
  });
}

export async function sendTenantBookingRescheduled(data: {
  tenantEmail: string;
  companyName: string;
  serviceName: string;
  customerName: string;
  customerEmail: string;
  oldStartTime: string;
  newStartTime: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.companyName }],
    subject: `Booking moved — ${data.serviceName}`,
    htmlContent: wrap('A customer rescheduled', `
      <p>A customer moved their appointment on <strong>${data.companyName}</strong>.</p>
      <p><strong>Service:</strong> ${data.serviceName}</p>
      <p><strong>Customer:</strong> ${data.customerName} (${data.customerEmail})</p>
      <p><strong>Was:</strong> ${data.oldStartTime}</p>
      <p><strong>Now:</strong> ${data.newStartTime}</p>
    `),
  });
}

export async function sendTenantBookingCancelled(data: {
  tenantEmail: string;
  companyName: string;
  serviceName: string;
  customerName: string;
  customerEmail: string;
  startTime: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.companyName }],
    subject: `Booking cancelled — ${data.serviceName}`,
    htmlContent: wrap('A booking was cancelled', `
      <p>A booking was cancelled on <strong>${data.companyName}</strong>.</p>
      <p><strong>Service:</strong> ${data.serviceName}</p>
      <p><strong>Customer:</strong> ${data.customerName} (${data.customerEmail})</p>
      <p><strong>Was scheduled for:</strong> ${data.startTime}</p>
    `),
  });
}

// ─── Payment failure ─────────────────────────────────────────────────────────

export async function sendPaymentFailed(data: {
  toEmail: string;
  toName: string;
  companyName: string;
  amountCents: number;
  retryUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Payment failed — ${data.companyName}`,
    htmlContent: wrap('Your payment could not be processed', `
      <p>Hi ${data.toName},</p>
      <p>Unfortunately we couldn't process your payment of <strong>$${(data.amountCents / 100).toFixed(2)}</strong> for <strong>${data.companyName}</strong>.</p>
      <p>This can happen if your card was declined, expired, or has insufficient funds. Please try again with a different payment method.</p>
      ${btn('Try again', data.retryUrl)}
      <p style="font-size:13px;color:#64748b">If you continue to have trouble, contact ${data.companyName} directly.</p>
    `, data.companyName),
  });
}

// ─── Booking awaiting payment ────────────────────────────────────────────────

export async function sendBookingAwaitingPayment(data: {
  toEmail: string;
  toName: string;
  serviceName: string;
  amountCents: number;
  companyName: string;
  bookingId: string;
  startTime: string;
  baseUrl?: string;
}): Promise<void> {
  const baseUrl = data.baseUrl ?? getBaseUrl();
  const payUrl = `${baseUrl}/pay/booking/${data.bookingId}`;
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.toEmail, name: data.toName }],
    subject: `Complete your booking — ${data.companyName}`,
    htmlContent: wrap('One step left to confirm your booking', `
      <p>Hi ${data.toName},</p>
      <p>Your appointment for <strong>${data.serviceName}</strong> with <strong>${data.companyName}</strong> on <strong>${data.startTime}</strong> is reserved but not yet confirmed.</p>
      <p>Please complete your payment of <strong>$${(data.amountCents / 100).toFixed(2)}</strong> to lock in your spot.</p>
      ${btn('Pay now to confirm', payUrl)}
      <p style="font-size:13px;color:#64748b">Your spot is not guaranteed until payment is received.</p>
    `, data.companyName),
  });
}

// ─── Custom order requests ───────────────────────────────────────────────────

export async function sendCustomOrderNotification(data: {
  tenantEmail: string;
  tenantName: string;
  companyName: string;
  customerName: string;
  customerEmail: string;
  message: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.tenantEmail, name: data.companyName }],
    subject: `New custom order request from ${data.customerName}`,
    htmlContent: wrap('New custom order request', `
      <p>Hi,</p>
      <p>Someone has submitted a custom order request through your <strong>${data.companyName}</strong> storefront.</p>
      <p><strong>Name:</strong> ${data.customerName}</p>
      <p><strong>Email:</strong> ${data.customerEmail}</p>
      <p><strong>Message:</strong></p>
      <p style="background:#f8fafc;border-left:4px solid #e2e8f0;padding:12px 16px;border-radius:4px">${data.message}</p>
      <p style="font-size:13px;color:#64748b">Reply directly to the customer at ${data.customerEmail} to follow up.</p>
    `),
    replyTo: { email: data.customerEmail },
  });
}

export async function sendCustomOrderConfirmation(data: {
  customerEmail: string;
  customerName: string;
  companyName: string;
}): Promise<void> {
  await sendTransacEmail({
    fromName: data.companyName,
    replyTo: await storeReplyTo(data),
    to: [{ email: data.customerEmail, name: data.customerName }],
    subject: `We received your custom order request — ${data.companyName}`,
    htmlContent: wrap('We got your request!', `
      <p>Hi ${data.customerName},</p>
      <p>Thank you for reaching out to <strong>${data.companyName}</strong>! We've received your custom order request and will be in touch with you soon.</p>
      <p style="font-size:13px;color:#64748b">If you have any additional details to share, just reply to this email.</p>
    `, data.companyName),
  });
}

export async function sendInviteFollowUp(data: {
  toEmail: string;
  companyName: string;
  inviteUrl: string;
}): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toEmail }],
    subject: `Reminder: your ${data.companyName} site is waiting for you`,
    htmlContent: wrap('Your site is still waiting', `
      <p>Hi there,</p>
      <p>Just a reminder — your <strong>${data.companyName}</strong> online store has been built and is ready for you to claim. You haven't set up your account yet.</p>
      <p>Your invite link expires in a few days. Click below to create your account and take ownership of your site.</p>
      <p style="text-align:center;margin:32px 0">
        <a href="${data.inviteUrl}" style="display:inline-block;background:#6366f1;color:#fff;text-decoration:none;padding:14px 28px;border-radius:8px;font-weight:600;font-size:15px">Set Up My Account</a>
      </p>
      <p style="font-size:13px;color:#64748b">If you weren't expecting this or need help, just reply to this email.</p>
    `),
  });
}

export async function sendAdminInviteExpired(data: {
  companyName: string;
  inviteEmail: string;
  adminUrl: string;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `Invite expired unclaimed — ${data.companyName}`,
    htmlContent: wrap('An invite expired without being claimed', `
      <p>The invite sent to <strong>${data.inviteEmail}</strong> for <strong>${data.companyName}</strong> has expired and was never claimed.</p>
      <p>You may want to follow up with the client and send a fresh invite.</p>
      ${btn('View tenant & resend invite', data.adminUrl)}
    `),
  });
}

export async function sendAdminInviteClaimed(data: {
  companyName: string;
  claimedByEmail: string;
  dashboardUrl: string;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  await sendTransacEmail({
    to: admins,
    subject: `Invite claimed: ${data.companyName}`,
    htmlContent: wrap('A client claimed their site', `
      <p><strong>Company:</strong> ${data.companyName}</p>
      <p><strong>Claimed by:</strong> ${data.claimedByEmail}</p>
      ${btn('View tenant', data.dashboardUrl)}
    `),
  });
}

export async function sendInvite(data: {
  toEmail: string;
  companyName: string;
  inviteUrl: string;
  agencyName?: string;
}): Promise<void> {
  const from = data.agencyName || 'Shop Suite Direct';
  const heroHtml = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">

        <!-- Hero banner -->
        <tr><td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 60%,#0f172a 100%);border-radius:16px 16px 0 0;padding:48px 40px 40px;text-align:center;">
          <p style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:0.12em;text-transform:uppercase;color:#94a3b8;">${from}</p>
          <h1 style="margin:0 0 12px;font-size:32px;font-weight:800;color:#ffffff;line-height:1.2;">Your site is ready.</h1>
          <p style="margin:0;font-size:17px;color:#94a3b8;font-weight:400;">
            <span style="color:#ffffff;font-weight:600;">${data.companyName}</span> is live and waiting for you.
          </p>
          <!-- Decorative dots -->
          <div style="margin-top:28px;">
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#6366f1;margin:0 3px;"></span>
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#8b5cf6;margin:0 3px;"></span>
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#a78bfa;margin:0 3px;"></span>
          </div>
        </td></tr>

        <!-- Body -->
        <tr><td style="background:#ffffff;padding:40px;border-radius:0 0 16px 16px;border:1px solid #e2e8f0;border-top:none;">
          <p style="margin:0 0 16px;font-size:16px;color:#334155;">Hi there,</p>
          <p style="margin:0 0 28px;font-size:15px;color:#475569;line-height:1.6;">
            <strong style="color:#0f172a;">${from}</strong> has built your online store. Create your free account below to take full ownership of your site — manage products, bookings, orders, and more from your own dashboard.
          </p>

          <!-- CTA button -->
          <table cellpadding="0" cellspacing="0" style="margin:0 auto 28px;">
            <tr><td align="center" style="background:#0f172a;border-radius:10px;">
              <a href="${data.inviteUrl}" style="display:inline-block;padding:16px 36px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;letter-spacing:0.02em;">
                Set Up My Account &rarr;
              </a>
            </td></tr>
          </table>

          <!-- What you get -->
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:10px;padding:20px;margin-bottom:28px;">
            <tr>
              <td style="padding:6px 12px;font-size:13px;color:#475569;">✦ &nbsp;Your own storefront URL</td>
              <td style="padding:6px 12px;font-size:13px;color:#475569;">✦ &nbsp;Order &amp; booking management</td>
            </tr>
            <tr>
              <td style="padding:6px 12px;font-size:13px;color:#475569;">✦ &nbsp;Customer email notifications</td>
              <td style="padding:6px 12px;font-size:13px;color:#475569;">✦ &nbsp;Analytics &amp; reporting</td>
            </tr>
          </table>

          <p style="margin:0;font-size:12px;color:#94a3b8;text-align:center;">
            This invite link expires in 7 days. If you weren't expecting this, you can safely ignore it.
          </p>
        </td></tr>

        <!-- Footer -->
        <tr><td style="padding:24px 0;text-align:center;">
          <p style="margin:0;font-size:12px;color:#94a3b8;">${from} &middot; Powered by Shop Suite Direct</p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.toEmail }],
    subject: `Your ${data.companyName} site is ready — set up your account`,
    htmlContent: heroHtml,
  });
}

// ─── Disputes (chargebacks) ──────────────────────────────────────────────────

function disputeMoney(cents: number, currency: string): string {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100); }
  catch { return `$${(cents / 100).toFixed(2)}`; }
}

function disputeDeadline(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) : 'the date shown in Stripe';
}

export async function sendTenantDisputeOpened(data: {
  toEmail: string; companyName: string; amountCents: number; currency: string; reasonText: string; dueBy: string | null; dashboardUrl: string;
}): Promise<void> {
  const amount = disputeMoney(data.amountCents, data.currency);
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.companyName }],
    subject: `Action needed: a customer disputed a ${amount} payment — ${data.companyName}`,
    htmlContent: wrap('A customer disputed a payment', `
      <p>A customer asked their bank to reverse a <strong>${escapeHtml(amount)}</strong> payment to <strong>${escapeHtml(data.companyName)}</strong>.</p>
      <p><strong>What they said:</strong> ${escapeHtml(data.reasonText)}</p>
      <p>Stripe has taken that amount out of your balance while the bank reviews it, and usually charges a dispute fee as well.</p>
      <p style="background:#fef3c7;border-radius:8px;padding:12px 14px"><strong>Respond by ${escapeHtml(disputeDeadline(data.dueBy))}.</strong> If you don't respond in time, you lose the dispute automatically.</p>
      <p><strong>What to do</strong></p>
      <ol>
        <li>Open your Stripe dashboard from the Payouts page and find the dispute.</li>
        <li>Upload your evidence: the receipt or order, proof you delivered the product or did the service, messages with the customer, and your refund policy.</li>
        <li>Submit it before the deadline. If you win, the money returns to your balance.</li>
      </ol>
      <p>If you already refunded this customer or can settle it with them, tell them to contact their bank and withdraw the dispute.</p>
      ${btn('Open Payouts', data.dashboardUrl)}
    `),
  });
}

export async function sendTenantDisputeClosed(data: {
  toEmail: string; companyName: string; amountCents: number; currency: string; reasonText: string; outcome: 'won' | 'lost' | 'closed'; dashboardUrl: string;
}): Promise<void> {
  const amount = disputeMoney(data.amountCents, data.currency);
  const line = data.outcome === 'won'
    ? `Good news: you won the dispute. The ${escapeHtml(amount)} returns to your Stripe balance.`
    : data.outcome === 'lost'
      ? `The bank decided in the customer's favor. The ${escapeHtml(amount)} stays with the customer and is not returned to you.`
      : `The dispute for ${escapeHtml(amount)} was closed without a charge against you.`;
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.companyName }],
    subject: `Dispute ${data.outcome === 'won' ? 'won' : data.outcome === 'lost' ? 'lost' : 'closed'} — ${amount} — ${data.companyName}`,
    htmlContent: wrap(data.outcome === 'won' ? 'You won the dispute' : 'Your dispute has been decided', `
      <p>${line}</p>
      <p><strong>What the customer said:</strong> ${escapeHtml(data.reasonText)}</p>
      ${btn('Open Payouts', data.dashboardUrl)}
    `),
  });
}

export async function sendAdminDispute(data: {
  companyName: string; amountCents: number; currency: string; reasonText: string; stage: 'opened' | 'won' | 'lost' | 'closed';
  stripeAccountId: string | null; stripeDisputeId: string; dueBy: string | null; adminUrl: string;
}): Promise<void> {
  const admins = adminRecipients();
  if (admins.length === 0) return;
  const amount = disputeMoney(data.amountCents, data.currency);
  await sendTransacEmail({
    to: admins,
    subject: `Dispute ${data.stage}: ${amount} — ${data.companyName}`,
    htmlContent: wrap(`Dispute ${data.stage}`, `
      <p><strong>Store:</strong> ${escapeHtml(data.companyName)}</p>
      <p><strong>Amount:</strong> ${escapeHtml(amount)}</p>
      <p><strong>Reason:</strong> ${escapeHtml(data.reasonText)}</p>
      ${data.dueBy ? `<p><strong>Evidence due:</strong> ${escapeHtml(disputeDeadline(data.dueBy))}</p>` : ''}
      <p><strong>Stripe account:</strong> ${escapeHtml(data.stripeAccountId ?? 'platform')}<br/><strong>Dispute:</strong> ${escapeHtml(data.stripeDisputeId)}</p>
      <p style="font-size:13px;color:#64748b">If the platform is liable for this store's negative balance, Stripe may reserve funds from your balance until it is repaid or the dispute is won.</p>
      ${btn('View disputes', data.adminUrl)}
    `),
  });
}

/** A short personal note from us to a store owner, with one button. */
export async function sendTenantNote(data: { toEmail: string; companyName: string; subject: string; note: string; buttonText: string; buttonUrl: string }): Promise<void> {
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.companyName }],
    subject: data.subject,
    htmlContent: wrap(escapeHtml(data.subject), `
      ${data.note.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`).join('')}
      ${btn(data.buttonText, data.buttonUrl)}
    `),
  });
}

// ─── Plan ended: items over the Starter limits ───────────────────────────────

export async function sendPlanLimitNotice(data: {
  toEmail: string; companyName: string; stage: 'start' | 'reminder' | 'hidden';
  over: { products: number; services: number }; productLimit: number | null; serviceLimit: number | null;
  enforceDate: string; upgradeUrl: string; dashboardUrl: string;
}): Promise<void> {
  const date = new Date(data.enforceDate).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const parts: string[] = [];
  if (data.over.products > 0) parts.push(`${data.over.products} product${data.over.products === 1 ? '' : 's'}`);
  if (data.over.services > 0) parts.push(`${data.over.services} service${data.over.services === 1 ? '' : 's'}`);
  const what = parts.join(' and ');
  const limits = `Starter includes ${data.productLimit ?? 'unlimited'} products and ${data.serviceLimit ?? 'unlimited'} services`;
  let subject: string;
  let title: string;
  let body: string;
  if (data.stage === 'hidden') {
    subject = `${what} hidden from your site — ${data.companyName}`;
    title = 'Some items are now hidden';
    body = `<p>Your paid plan has ended, and ${escapeHtml(limits)}. We've hidden <strong>${escapeHtml(what)}</strong> from <strong>${escapeHtml(data.companyName)}</strong>.</p>
      <p>Nothing was deleted. Your hidden items are saved and come back the moment you upgrade. To choose which ones stay live, drag your list into order or switch items off in Products and Services.</p>`;
  } else {
    subject = data.stage === 'reminder'
      ? `${what} will be hidden in 3 days — ${data.companyName}`
      : `Your plan ended: keep ${what} live by upgrading — ${data.companyName}`;
    title = data.stage === 'reminder' ? 'Your items will be hidden soon' : 'Your paid plan has ended';
    body = `<p>${escapeHtml(limits)}, and <strong>${escapeHtml(data.companyName)}</strong> has ${escapeHtml(what)} more than that.</p>
      <p>Everything stays live until <strong>${escapeHtml(date)}</strong>. After that, the extras are hidden from your site. Nothing is deleted, and they return when you upgrade.</p>
      <p>To keep them all live, upgrade your plan. Or choose what stays: featured items and the top of your list stay live first, so drag your list into order or switch items off in Products and Services.</p>`;
  }
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.companyName }],
    subject,
    htmlContent: wrap(title, `${body}${btn(data.stage === 'hidden' ? 'Upgrade to bring them back' : 'Keep everything live', data.upgradeUrl)}`),
  });
}

export async function sendPaymentRestriction(data: {
  toEmail: string; companyName: string; previousPlan: string; hidden: { products: number; services: number };
  payUrl: string | null; billingUrl: string;
}): Promise<void> {
  const plan = data.previousPlan.charAt(0).toUpperCase() + data.previousPlan.slice(1);
  const hiddenParts: string[] = [];
  if (data.hidden.products > 0) hiddenParts.push(`${data.hidden.products} product${data.hidden.products === 1 ? '' : 's'}`);
  if (data.hidden.services > 0) hiddenParts.push(`${data.hidden.services} service${data.hidden.services === 1 ? '' : 's'}`);
  const hiddenLine = hiddenParts.length
    ? `<p>Because Starter has smaller limits, <strong>${escapeHtml(hiddenParts.join(' and '))}</strong> ${hiddenParts.length === 1 && hiddenParts[0].startsWith('1 ') ? 'is' : 'are'} hidden from your site for now. Nothing was deleted.</p>`
    : '';
  await sendTransacEmail({
    to: [{ email: data.toEmail, name: data.companyName }],
    subject: `Payment needed to restore your ${plan} plan — ${data.companyName}`,
    htmlContent: wrap('We couldn\'t collect your plan payment', `
      <p>Your ${escapeHtml(plan)} plan payment for <strong>${escapeHtml(data.companyName)}</strong> didn't go through, so your account has been moved to the <strong>Starter</strong> plan.</p>
      <p>That means your store keeps working, but ${escapeHtml(plan)}-only features are off: your own branding and design sections, premium extras, and anything above Starter's limits.</p>
      ${hiddenLine}
      <p><strong>To get your ${escapeHtml(plan)} plan back, your payment is needed first.</strong> Pay what's outstanding${data.payUrl ? ' using the button below' : ' from the Billing page'}. As soon as it goes through, your plan and your hidden items return automatically.</p>
      ${data.payUrl ? btn('Pay now', data.payUrl) : ''}
      <p style="margin-top:16px">If your card changed or expired, you can update it in <a href="${escapeHtml(data.billingUrl)}">Billing</a>. Questions? Just reply to this email.</p>
    `),
  });
}
