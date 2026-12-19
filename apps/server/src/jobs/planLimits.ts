import cron from 'node-cron';
import { getBaseUrl } from '../lib/baseUrl';
import { db } from '../db/client';
import { GRACE_DAYS, hideExcess, limitStatus } from '../services/planLimits';
import { sendPlanLimitNotice } from '../services/email';

/** Hourly: warn stores whose paid plan ended, remind them 3 days out, then hide what is over the Starter limits. */
async function runPlanLimits() {
  const rows = await db`
    SELECT t.id, t.plan, t.company_name, t.downgraded_at, t.downgrade_notified_at, t.downgrade_reminded_at, t.downgrade_enforced_at, u.email AS owner_email
    FROM tenants t LEFT JOIN users u ON u.clerk_user_id = t.clerk_user_id
    WHERE t.plan = 'starter' AND t.downgraded_at IS NOT NULL AND t.is_active
  `;
  const base = getBaseUrl();
  for (const t of rows) {
    try {
      const status = await limitStatus({ id: t.id as string, plan: t.plan as string });
      const enforceAt = new Date(new Date(t.downgraded_at as string).getTime() + GRACE_DAYS * 86_400_000);
      const info = {
        toEmail: t.owner_email as string | null, companyName: t.company_name as string,
        productLimit: status.products.limit, serviceLimit: status.services.limit,
        enforceDate: enforceAt.toISOString(), upgradeUrl: `${base}/dashboard/billing`, dashboardUrl: `${base}/dashboard`,
      };

      if (enforceAt.getTime() <= Date.now()) {
        const hidden = await hideExcess(t.id as string, t.plan as string);
        if (!t.downgrade_enforced_at) {
          await db`UPDATE tenants SET downgrade_enforced_at = NOW() WHERE id = ${t.id}`;
          if (info.toEmail && (hidden.products > 0 || hidden.services > 0)) {
            await sendPlanLimitNotice({ ...info, toEmail: info.toEmail, stage: 'hidden', over: { products: hidden.products, services: hidden.services } });
          }
        }
        continue;
      }

      const over = status.overBy;
      if (over.products === 0 && over.services === 0) continue;
      if (!t.downgrade_notified_at) {
        if (info.toEmail) await sendPlanLimitNotice({ ...info, toEmail: info.toEmail, stage: 'start', over });
        await db`UPDATE tenants SET downgrade_notified_at = NOW() WHERE id = ${t.id}`;
      } else if (!t.downgrade_reminded_at && enforceAt.getTime() - Date.now() <= 3 * 86_400_000) {
        if (info.toEmail) await sendPlanLimitNotice({ ...info, toEmail: info.toEmail, stage: 'reminder', over });
        await db`UPDATE tenants SET downgrade_reminded_at = NOW() WHERE id = ${t.id}`;
      }
    } catch (err) {
      console.error(`Plan limit job failed for tenant ${t.id}:`, err);
    }
  }
}

export function startPlanLimitJob() {
  cron.schedule('40 * * * *', () => {
    runPlanLimits().catch((err) => console.error('Plan limit job error:', err));
  });
  console.log('Plan limit cron job scheduled (hourly)');
}

export { runPlanLimits };
