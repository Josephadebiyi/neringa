import cron from 'node-cron';
import { runMonitoredJob } from '../services/operationalJobs.js';
import { reportIncident } from '../services/operationalIncidents.js';
import { query } from '../lib/postgres/db.js';
import { expireCredits, onShipmentCompleted, releaseDueReferralCash, onReferralActivity } from '../services/rewardsEngine.js';
import { expireStalePresence } from '../services/geoService.js';
import { checkSilentDeliveries } from '../services/liveTracking.js';
import { sendPushNotification } from '../services/pushNotificationService.js';
import { isProcessorPaid, releaseExpiredFundings } from '../services/checkoutFunding.js';
import Stripe from 'stripe';
import { isFeatureEnabled } from '../services/featureFlags.js';

// Shipments can become 'completed' through several paths (sender confirmation,
// handover PIN, admin action, auto-release). The direct hooks cover the first
// two; this sweep makes sure none are missed. Every reward is idempotent, so
// processing a shipment twice never pays twice.
export async function sweepCompletedShipments() {
  const rows = await query(
    `SELECT id FROM public.shipment_requests
     WHERE status = 'completed' AND updated_at > now() - interval '3 days'
     ORDER BY updated_at LIMIT 500`,
  );
  let processed = 0;
  for (const r of rows.rows) {
    await onShipmentCompleted(r.id).then(() => { processed += 1; })
      .catch(() => reportIncident({ source: 'rewards', code: 'completion_reward_failed', entityId: r.id, summary: 'A completed shipment reward could not be processed.', action: 'Check the reward ledger and campaign budget; reconcile this shipment without granting a duplicate reward.' }));
  }
  return processed;
}

export async function sweepReferralActivity() {
  const people = await query(`SELECT DISTINCT p.id FROM public.profiles p
    JOIN public.shipment_requests sr ON sr.sender_id = p.id OR sr.traveler_id = p.id
    WHERE p.referred_by IS NOT NULL AND p.kyc_status = 'approved'
      AND sr.updated_at > now() - interval '3 days'
      AND sr.payment_status IN ('paid','paid_escrow','captured','released') LIMIT 500`);
  for (const person of people.rows) await onReferralActivity(person.id);
  return people.rows.length;
}

const run = runMonitoredJob;

export function startBago2Jobs() {
  // Rewards jobs only do work once rewards_v2 is on somewhere.
  cron.schedule('*/15 * * * *', async () => {
    const anyRewards = (await query(`SELECT 1 FROM public.feature_flags WHERE key = 'rewards_v2' AND enabled LIMIT 1`)
      .catch(() => ({ rows: [] }))).rows[0];
    if (!anyRewards) return;
    await run('completed shipments swept', sweepCompletedShipments);
    await run('referral app activity checked', sweepReferralActivity);
    await run('referral cash released', () => releaseDueReferralCash());
  });
  cron.schedule('20 3 * * *', () => run('credits expired', expireCredits));
  // Live tracking: flag couriers whose phone stopped reporting.
  cron.schedule('* * * * *', async () => {
    const any = (await query(`SELECT 1 FROM public.feature_flags WHERE key = 'live_tracking' AND enabled LIMIT 1`)
      .catch(() => ({ rows: [] }))).rows[0];
    if (!any) return;
    await run('deliveries with lost signal', async () => {
      const opened = await checkSilentDeliveries();
      for (const requestId of opened) {
        const r = (await query('SELECT sender_id FROM public.shipment_requests WHERE id = $1', [requestId])).rows[0];
        if (r) sendPushNotification(r.sender_id, 'We lost your courier’s location',
          'Open live tracking to see their last position, or report a problem.', { type: 'delivery_alert', requestId, kind: 'signal_lost' }).catch(() => {});
      }
      return opened.length;
    });
  });
  // Return credits/wallet money held by checkouts that were never paid.
  cron.schedule('*/10 * * * *', () => run('unpaid checkout holds released', () => {
    const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY.trim()) : null;
    return releaseExpiredFundings({ isProcessorPaid: (f) => isProcessorPaid(f, { stripe }) });
  }));
  cron.schedule('*/5 * * * *', async () => {
    if (!(await isFeatureEnabled('go_online'))) {
      const any = (await query(`SELECT 1 FROM public.feature_flags WHERE key = 'go_online' AND enabled LIMIT 1`)
        .catch(() => ({ rows: [] }))).rows[0];
      if (!any) return;
    }
    await run('stale partners taken offline', expireStalePresence);
  });
}
