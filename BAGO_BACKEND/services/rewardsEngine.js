import { findReferralActivity } from './referralActivity.js';
// Bago Rewards (Bago 2.0).
//
// Two balances, never mixed:
//   * Shipping credits  -> public.reward_credit_entries. Not withdrawable, not
//                          transferable, spendable only on Bago's service fee.
//   * Referral cash     -> public.referral_milestone_rewards, paid into the
//                          normal cash wallet only after a holding period.
//
// Rules that keep this safe:
//   * Nothing is paid at registration. Welcome credit waits for KYC approval;
//     referral cash follows verified-friend and real-payment milestones.
//   * Every promise reserves campaign budget first, inside the same
//     transaction, with the campaign row locked. If the budget cannot cover
//     it, the promise is not made. Promises already made are always honoured.
//   * Every grant has a unique idempotency key, so retries, duplicate webhooks
//     and races can never pay twice.
//   * Campaigns are per market and per currency. Credits are only spendable in
//     the campaign currency, which rules out cross-currency arbitrage.
//   * Escrow funds and partner earnings are never touched.

import { enqueueWelcomeCreditEmail, enqueueBonusPausedEmail } from './rewardEmailOutbox.js';
import { referralMilestoneEligible, isRealSpendFunding } from './referralEligibility.js';
import { query, queryOne, withTransaction } from '../lib/postgres/db.js';
import { isFeatureEnabled } from './featureFlags.js';
import { toCountryCode } from './countryCodes.js';
import { convertCurrency } from './currencyConverter.js';

const COMPLETED = 'completed';
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

export class RewardError extends Error {
  constructor(message, code, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Campaigns and budget
// ---------------------------------------------------------------------------

export async function getActiveCampaign(db, countryCode, { lock = false } = {}) {
  if (!countryCode) return null;
  // The market's own campaign wins; otherwise one that also covers this
  // market (extra_countries), or every market ('*').
  const result = await db.query(
    `SELECT * FROM public.reward_campaigns
     WHERE status = 'active'
       AND (country_code = $1 OR $1 = ANY(extra_countries) OR '*' = ANY(extra_countries))
       AND (starts_at IS NULL OR starts_at <= now())
       AND (ends_at IS NULL OR ends_at > now())
     ORDER BY (country_code = $1) DESC, ('*' = ANY(extra_countries)) ASC, created_at
     LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [countryCode],
  );
  return result.rows[0] || null;
}

/** The currency a user pays and is rewarded in: residence currency, then wallet. */
export async function userRewardCurrency(db, userId, fallback) {
  const r = await db.query(
    `SELECT p.preferred_currency, w.currency AS wallet_currency
     FROM public.profiles p LEFT JOIN public.wallet_accounts w ON w.user_id = p.id
     WHERE p.id = $1`,
    [userId],
  ).catch(() => ({ rows: [] }));
  const row = r.rows[0] || {};
  return String(row.preferred_currency || row.wallet_currency || fallback || 'USD').toUpperCase();
}

/** Rate to turn campaign-currency amounts into the user's currency. */
async function rateBetween(from, to) {
  if (from === to) return 1;
  const converted = Number(await convertCurrency(1000, from, to));
  if (!(converted > 0)) throw new RewardError(`No exchange rate for ${from} to ${to}.`, 'NO_RATE', 503);
  return converted / 1000;
}

export async function getCampaignBudget(db, campaignId) {
  const result = await db.query(
    `SELECT
       c.budget_total,c.welcome_budget_total,c.referral_budget_total,c.welcome_max_users,
       COALESCE(SUM(r.amount) FILTER (WHERE r.kind='welcome_credit' AND r.status IN ('reserved','spent')),0) AS welcome_committed,
       COALESCE(SUM(r.amount) FILTER (WHERE r.kind='referral_cash' AND r.status IN ('reserved','spent')),0) AS referral_committed,
       COUNT(DISTINCT r.user_id) FILTER (WHERE r.kind='welcome_credit')::int AS welcome_users,
       COALESCE(SUM(r.amount) FILTER (WHERE r.status = 'reserved'), 0) AS reserved,
       COALESCE(SUM(r.spent)  FILTER (WHERE r.status IN ('reserved','spent')), 0) AS spent,
       COALESCE(SUM(r.amount) FILTER (WHERE r.status IN ('reserved','spent')), 0) AS committed
     FROM public.reward_campaigns c
     LEFT JOIN public.campaign_reservations r ON r.campaign_id = c.id
     WHERE c.id = $1
     GROUP BY c.id`,
    [campaignId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const total = Number(row.budget_total);
  const committed = Number(row.committed);
  return {
    welcome: { limit: row.welcome_budget_total == null ? null : Number(row.welcome_budget_total), committed: Number(row.welcome_committed), available: row.welcome_budget_total == null ? null : round2(Math.max(0,Number(row.welcome_budget_total)-Number(row.welcome_committed))), recipients: row.welcome_users, maxRecipients: row.welcome_max_users },
    referral: { limit: row.referral_budget_total == null ? null : Number(row.referral_budget_total), committed: Number(row.referral_committed), available: row.referral_budget_total == null ? null : round2(Math.max(0,Number(row.referral_budget_total)-Number(row.referral_committed))) },
    total,
    committed,
    reserved: Number(row.reserved),
    spent: Number(row.spent),
    available: round2(Math.max(0, total - committed)),
  };
}

/**
 * Reserves budget for one promise. Must run inside a transaction that has
 * locked the campaign row (getActiveCampaign with lock: true). Returns the
 * reservation, or null when the budget cannot cover it. Re-running with the
 * same key returns the existing reservation.
 */
async function reserveBudget(client, campaign, { userId, kind, amount, key }) {
  const existing = await client.query(
    'SELECT * FROM public.campaign_reservations WHERE idempotency_key = $1',
    [key],
  );
  if (existing.rows[0]) return { reservation: existing.rows[0], alreadyExisted: true };

  const budget = await getCampaignBudget(client, campaign.id);
  if (!budget || amount > budget.available + 1e-9) return { reservation: null, alreadyExisted: false };

  const bucket = kind === 'welcome_credit' ? 'welcome_credit' : kind === 'referral_cash' ? 'referral_cash' : null;
  const cap = bucket === 'welcome_credit' ? campaign.welcome_budget_total : bucket === 'referral_cash' ? campaign.referral_budget_total : null;
  if (bucket && (cap != null || (bucket === 'welcome_credit' && campaign.welcome_max_users != null))) {
    const usage = (await client.query(`SELECT COALESCE(SUM(amount) FILTER (WHERE status IN ('reserved','spent')),0) AS committed,
      COUNT(DISTINCT user_id)::int AS users FROM public.campaign_reservations WHERE campaign_id=$1 AND kind=$2`, [campaign.id,bucket])).rows[0];
    if ((cap != null && Number(usage.committed)+amount > Number(cap)+1e-9) ||
        (bucket === 'welcome_credit' && campaign.welcome_max_users != null && usage.users >= campaign.welcome_max_users)) return {reservation:null,alreadyExisted:false};
  }

  const inserted = await client.query(
    `INSERT INTO public.campaign_reservations (campaign_id, user_id, kind, amount, idempotency_key)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [campaign.id, userId, kind, round2(amount), key],
  );
  if (inserted.rows[0]) return { reservation: inserted.rows[0], alreadyExisted: false };
  const raced = await client.query('SELECT * FROM public.campaign_reservations WHERE idempotency_key = $1', [key]);
  return { reservation: raced.rows[0] || null, alreadyExisted: true };
}

async function markReservationSpent(client, reservationId, amount) {
  // Positive when credit is used, negative when a use is reversed.
  await client.query(
    `UPDATE public.campaign_reservations
     SET spent = GREATEST(0, LEAST(amount, spent + $2)),
         status = CASE WHEN GREATEST(0, LEAST(amount, spent + $2)) >= amount THEN 'spent' ELSE 'reserved' END,
         updated_at = now()
     WHERE id = $1 AND status IN ('reserved','spent')`,
    [reservationId, round2(amount)],
  );
}

async function releaseReservation(client, reservationId) {
  await client.query(
    `UPDATE public.campaign_reservations
     SET status = CASE WHEN spent > 0 THEN 'spent' ELSE 'released' END,
         amount = spent,
         updated_at = now()
     WHERE id = $1 AND status = 'reserved'`,
    [reservationId],
  );
}

async function userCountryCode(db, userId) {
  const r = await db.query('SELECT country FROM public.profiles WHERE id = $1', [userId]);
  return toCountryCode(r.rows[0]?.country);
}

// ---------------------------------------------------------------------------
// Shipping credits
// ---------------------------------------------------------------------------

async function grantCredit(client, campaign, { userId, kind, amount, key, requestId = null, metadata = {} }) {
  if (!(amount > 0)) return null;
  // Budget is reserved in the campaign currency; the credit is given in the
  // user's own currency at today's rate.
  const userCurrency = await userRewardCurrency(client, userId, campaign.currency);
  const rate = await rateBetween(campaign.currency, userCurrency);
  const { reservation } = await reserveBudget(client, campaign, { userId, kind, amount, key });
  if (!reservation) {
    if(kind==='welcome_credit')await enqueueBonusPausedEmail(client,campaign,userId,kind);
    return {granted:false,reason:'budget_exhausted'};
  }

  const expiresAt = campaign.credit_expiry_days > 0
    ? new Date(Date.now() + campaign.credit_expiry_days * 86_400_000)
    : null;
  const inserted = await client.query(
    `INSERT INTO public.reward_credit_entries
       (user_id, campaign_id, reservation_id, kind, amount, remaining, currency, status, request_id, expires_at, idempotency_key, metadata, campaign_rate)
     VALUES ($1, $2, $3, $4, $5, $5, $6, 'available', $7, $8, $9, $10, $11)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [userId, campaign.id, reservation.id, kind, round2(Number(amount) * rate), userCurrency, requestId, expiresAt, key,
      { ...metadata, campaignAmount: round2(amount), campaignCurrency: campaign.currency }, rate],
  );
  if (inserted.rows[0] && kind === 'welcome_credit') await enqueueWelcomeCreditEmail(client, inserted.rows[0], campaign, userId);
  return inserted.rows[0] ? { granted: true, entry: inserted.rows[0] } : { granted: false, reason: 'already_granted' };
}

export async function getCreditBalance(db, userId, currency = null) {
  const result = await db.query(
    `SELECT currency, COALESCE(SUM(remaining), 0) AS available
     FROM public.reward_credit_entries
     WHERE user_id = $1 AND status = 'available' AND amount > 0
       AND (expires_at IS NULL OR expires_at > now())
       ${currency ? 'AND currency = $2' : ''}
     GROUP BY currency`,
    currency ? [userId, String(currency).toUpperCase()] : [userId],
  );
  if (currency) return round2(result.rows[0]?.available || 0);
  return Object.fromEntries(result.rows.map((r) => [r.currency, round2(r.available)]));
}

/**
 * How much credit a sender may apply to one booking: never more than the
 * campaign's share (default 50%) of Bago's service fee, never more than their
 * balance in that currency, and never across currencies.
 */
export async function quoteCreditRedemption({ userId, serviceFee, currency }) {
  const country = await userCountryCode({ query }, userId);
  if (!(await isFeatureEnabled('rewards_v2', { country }))) return { amount: 0, reason: 'disabled' };
  const campaign = await getActiveCampaign({ query }, country);
  const cur = String(currency || '').toUpperCase();
  const balance = await getCreditBalance({ query }, userId, cur);
  const share = campaign ? Number(campaign.max_redemption_fee_share) : 0.5;
  const cap = round2(Math.max(0, Number(serviceFee || 0)) * share);
  return { amount: round2(Math.min(balance, cap)), balance, cap, currency: cur };
}

const redemptionKey = ({ checkoutRef, requestId }) => `redeem:${checkoutRef || requestId}`;

/**
 * Spends credits soonest-expiring first, inside the caller's transaction.
 * Keyed by the checkout (or booking), so retries never spend twice.
 */
export async function redeemCredits(client, { userId, requestId = null, checkoutRef = null, amount, currency, serviceFee, maxShare = 0.5 }) {
  const want = round2(amount);
  if (!(want > 0)) return 0;
  if (!checkoutRef && !requestId) throw new RewardError('A checkout or booking reference is required.', 'NO_REFERENCE');
  const cap = round2(Number(serviceFee || 0) * maxShare);
  if (want > cap + 1e-9) throw new RewardError('Credit exceeds the allowed share of the service fee.', 'REDEMPTION_CAP');

  const key = redemptionKey({ checkoutRef, requestId });
  const done = await client.query('SELECT amount FROM public.reward_credit_entries WHERE idempotency_key = $1', [key]);
  if (done.rows[0]) return Math.abs(Number(done.rows[0].amount));

  const grants = await client.query(
    `SELECT id, remaining, reservation_id, campaign_rate FROM public.reward_credit_entries
     WHERE user_id = $1 AND currency = $2 AND status = 'available' AND remaining > 0
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY expires_at NULLS LAST, created_at
     FOR UPDATE`,
    [userId, String(currency).toUpperCase()],
  );
  let left = want;
  const used = [];
  for (const g of grants.rows) {
    if (left <= 0) break;
    const take = round2(Math.min(Number(g.remaining), left));
    await client.query(
      `UPDATE public.reward_credit_entries
       SET remaining = remaining - $2, status = CASE WHEN remaining - $2 <= 0 THEN 'used' ELSE status END
       WHERE id = $1`,
      [g.id, take],
    );
    // Budget is charged in the campaign currency.
    const rate = Number(g.campaign_rate) || 1;
    if (g.reservation_id) await markReservationSpent(client, g.reservation_id, take / rate);
    used.push({ id: g.id, amount: take, reservationId: g.reservation_id || null, rate });
    left = round2(left - take);
  }
  if (left > 0) throw new RewardError('Not enough shipping credit.', 'INSUFFICIENT_CREDIT');

  await client.query(
    `INSERT INTO public.reward_credit_entries (user_id, kind, amount, remaining, currency, status, request_id, idempotency_key, metadata)
     VALUES ($1, 'redemption', $2, 0, $3, 'used', $4, $5, $6)`,
    [userId, -want, String(currency).toUpperCase(), requestId, key, { consumed: used, checkoutRef }],
  );
  return want;
}

/** Links a checkout's redemption to the booking it paid for. */
export async function linkRedemptionToRequest(client, { checkoutRef, requestId }) {
  await client.query(
    `UPDATE public.reward_credit_entries SET request_id = $2 WHERE idempotency_key = $1 AND request_id IS NULL`,
    [redemptionKey({ checkoutRef }), requestId],
  );
}

/**
 * Gives credits back when a checkout is abandoned or a booking that used them
 * is cancelled or refunded. Credit that has expired meanwhile is not revived.
 */
export async function reverseRedemption(client, { requestId = null, checkoutRef = null }) {
  const key = redemptionKey({ checkoutRef, requestId });
  const r = await client.query('SELECT * FROM public.reward_credit_entries WHERE idempotency_key = $1', [key]);
  const redemption = r.rows[0];
  if (!redemption) return 0;
  const inserted = await client.query(
    `INSERT INTO public.reward_credit_entries (user_id, kind, amount, remaining, currency, status, request_id, idempotency_key)
     VALUES ($1, 'redemption_reversal', $2, 0, $3, 'used', $4, $5)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [redemption.user_id, Math.abs(Number(redemption.amount)), redemption.currency, redemption.request_id || requestId, `${key}:reversal`],
  );
  if (!inserted.rows[0]) return 0;
  let returned = 0;
  for (const part of redemption.metadata?.consumed || []) {
    const back = await client.query(
      `UPDATE public.reward_credit_entries SET remaining = remaining + $2, status = 'available'
       WHERE id = $1 AND (expires_at IS NULL OR expires_at > now()) RETURNING id`,
      [part.id, part.amount],
    );
    if (back.rows[0]) {
      returned = round2(returned + Number(part.amount));
      if (part.reservationId) {
        await markReservationSpent(client, part.reservationId, -Number(part.amount) / (Number(part.rate) || 1));
      }
    }
  }
  return returned;
}

/** Cron: marks expired credit and frees its unspent budget. */
export async function expireCredits() {
  return withTransaction(async (client) => {
    const due = await client.query(
      `SELECT * FROM public.reward_credit_entries
       WHERE status = 'available' AND amount > 0 AND remaining > 0
         AND expires_at IS NOT NULL AND expires_at <= now()
       FOR UPDATE SKIP LOCKED`,
    );
    for (const e of due.rows) {
      await client.query(`UPDATE public.reward_credit_entries SET status = 'expired' WHERE id = $1`, [e.id]);
      await client.query(
        `INSERT INTO public.reward_credit_entries (user_id, campaign_id, kind, amount, remaining, currency, status, idempotency_key)
         VALUES ($1, $2, 'expiry', $3, 0, $4, 'expired', $5) ON CONFLICT (idempotency_key) DO NOTHING`,
        [e.user_id, e.campaign_id, -Number(e.remaining), e.currency, `expire:${e.id}`],
      );
      if (e.reservation_id) {
        const usedAmount = round2((Number(e.amount) - Number(e.remaining)) / (Number(e.campaign_rate) || 1));
        await client.query(
          `UPDATE public.campaign_reservations SET amount = $2, spent = $2, status = 'spent', updated_at = now() WHERE id = $1`,
          [e.reservation_id, usedAmount],
        );
      }
    }
    return due.rows.length;
  });
}

// ---------------------------------------------------------------------------
// Event hooks
// ---------------------------------------------------------------------------

/** Called once KYC is approved. Grants the welcome shipping credit. */
export function kycWithinCampaign(campaign, profile) {
  if (!campaign.eligible_kyc_from) return true;
  const first = profile?.first_kyc_approved_at && new Date(profile.first_kyc_approved_at).getTime();
  return Number.isFinite(first) && first >= new Date(campaign.eligible_kyc_from).getTime();
}

export async function onKycApproved(userId) {
  const country = await userCountryCode({ query }, userId);
  if (!(await isFeatureEnabled('rewards_v2', { country }))) return { skipped: 'disabled' };

  return withTransaction(async (client) => {
    const campaign = await getActiveCampaign(client, country, { lock: true });
    if (!campaign) return { skipped: 'no_campaign' };
    const profile = await client.query('SELECT kyc_status, first_kyc_approved_at FROM public.profiles WHERE id = $1', [userId]);
    if (profile.rows[0]?.kyc_status !== 'approved') return { skipped: 'not_approved' };
    if (!kycWithinCampaign(campaign, profile.rows[0])) return {skipped:'kyc_before_campaign_cutoff'};
    const welcome = await grantCredit(client, campaign, {
      userId,
      kind: 'welcome_credit',
      amount: Number(campaign.welcome_credit),
      key: `welcome:${campaign.country_code}:${userId}`,
    });
    const referral = await grantReferralMilestones(client, campaign, userId);
    return { ...welcome, referral };
  });
}

async function completedPartnerCharges(client, senderId, excludeTravelerId, currency) {
  const rows = await client.query(
    `SELECT traveler_payout, currency FROM public.shipment_requests
     WHERE sender_id = $1 AND status = $2 AND COALESCE(traveler_payout, 0) > 0
       AND ($3::uuid IS NULL OR traveler_id IS DISTINCT FROM $3::uuid)`,
    [senderId, COMPLETED, excludeTravelerId],
  );
  let total = 0;
  for (const r of rows.rows) {
    const from = String(r.currency || currency).toUpperCase();
    total += from === currency ? Number(r.traveler_payout) : Number(await convertCurrency(Number(r.traveler_payout), from, currency));
  }
  return { total: round2(total), count: rows.rows.length };
}

async function grantReferralMilestones(client, campaign, referredId, requestId = null) {
  const profile = (await client.query('SELECT referred_by, kyc_status, first_kyc_approved_at FROM public.profiles WHERE id = $1', [referredId])).rows[0];
  const referrerId = profile?.referred_by;
  if (!referrerId || referrerId === referredId || !kycWithinCampaign(campaign,profile)) return [];
  const referrer = await client.query('SELECT kyc_status FROM public.profiles WHERE id = $1', [referrerId]);
  const charges = await completedPartnerCharges(client, referredId, referrerId, campaign.currency);
  // A consumed funding is linked only after payment verification. Refunds,
  // disputes, self-delivery and credit-only checkouts cannot unlock cash.
  const real = await client.query(`SELECT sr.id, f.status AS funding_status, f.wallet_amount, f.charge_amount FROM public.shipment_requests sr
    JOIN public.checkout_fundings f ON f.request_id = sr.id AND f.status = 'consumed'
    WHERE sr.sender_id = $1 AND sr.traveler_id IS DISTINCT FROM $2::uuid
      AND sr.status = 'completed' AND sr.payment_status IN ('paid','paid_escrow','captured','released')
      AND (sr.dispute IS NULL OR sr.dispute->>'status' = 'resolved')
      AND coalesce(f.wallet_amount,0) + coalesce(f.charge_amount,0) > 0
    ORDER BY sr.updated_at LIMIT 1`, [referredId, referrerId]);
  const activityId = await findReferralActivity(client, referredId, referrerId);
  const out = [];
  for (const m of Array.isArray(campaign.referral_milestones) ? campaign.referral_milestones : []) {
    const cash = Number(m.cash || 0);
    if (!(cash > 0) || !referralMilestoneEligible(m, { kycApproved: profile.kyc_status === 'approved', appActivity: Boolean(activityId), completedCount: charges.count, completedCharges: charges.total, realSpend: isRealSpendFunding(real.rows[0] && {...real.rows[0], status: real.rows[0].funding_status}) })) continue;
    const activityMilestone = ['kyc_verified', 'verified_active_friend'].includes(m.key);
    const triggerRequestId = activityMilestone ? activityId : m.key === 'first_real_spend' ? real.rows[0]?.id : requestId;
    if (!triggerRequestId) continue;
        const exists = await client.query(
          `SELECT 1 FROM public.referral_milestone_rewards WHERE referred_id = $1 AND (milestone_key = $2 OR ($2 = 'verified_active_friend' AND milestone_key = 'kyc_verified'))`,
          [referredId, m.key],
        );
        if (exists.rows[0]) continue;
        const { reservation } = await reserveBudget(client, campaign, {
          userId: referrerId, kind: 'referral_cash', amount: cash, key: `referral:${referredId}:${m.key}`,
        });
        if (!reservation) { await enqueueBonusPausedEmail(client,campaign,referrerId,'referral_cash'); out.push({ key: m.key, granted: false, reason: 'budget_exhausted' }); continue; }
        const held = referrer.rows[0]?.kyc_status !== 'approved';
        const inserted = await client.query(
          `INSERT INTO public.referral_milestone_rewards
             (campaign_id, reservation_id, referrer_id, referred_id, milestone_key, amount, currency, status, available_at, trigger_request_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(days => $9), $10)
           ON CONFLICT (referred_id, milestone_key) DO NOTHING
           RETURNING id`,
          [campaign.id, reservation.id, referrerId, referredId, m.key, cash, campaign.currency,
            held ? 'held_for_review' : 'pending', Number(campaign.referral_cash_hold_days || 0), triggerRequestId],
        );
        out.push({ key: m.key, granted: Boolean(inserted.rows[0]), held });
  }
  return out;
}

/**
 * Called when a shipment is completed (sender confirmed receipt or handover
 * PIN redeemed). Grants first-shipment credit or cashback to the sender and
 * queues any referral cash milestones for the referrer.
 */
export async function onReferralActivity(userId) {
  const country = await userCountryCode({ query }, userId);
  if (!(await isFeatureEnabled('rewards_v2', {country}))) return {skipped:'disabled'};
  return withTransaction(async (client) => {
    const campaign = await getActiveCampaign(client, country, {lock:true});
    if (!campaign) return {skipped:'no_campaign'};
    return grantReferralMilestones(client, campaign, userId);
  });
}

export async function onShipmentCompleted(requestId) {
  const req = await queryOne(
    `SELECT id, sender_id, traveler_id, status, traveler_payout, currency FROM public.shipment_requests WHERE id = $1`,
    [requestId],
  );
  if (!req || req.status !== COMPLETED || !(Number(req.traveler_payout) > 0)) return { skipped: 'not_eligible' };
  if (req.traveler_id) await onReferralActivity(req.traveler_id);
  const country = await userCountryCode({ query }, req.sender_id);
  if (!(await isFeatureEnabled('rewards_v2', { country }))) return { skipped: 'disabled' };

  return withTransaction(async (client) => {
    const campaign = await getActiveCampaign(client, country, { lock: true });
    if (!campaign) return { skipped: 'no_campaign' };
    const out = { credit: null, referral: [] };

    // Value of this shipment in campaign currency.
    const reqCurrency = String(req.currency || campaign.currency).toUpperCase();
    const partnerPrice = reqCurrency === campaign.currency
      ? Number(req.traveler_payout)
      : Number(await convertCurrency(Number(req.traveler_payout), reqCurrency, campaign.currency));

    // 1. First completed shipment -> credit; later shipments -> cashback.
    const prior = await client.query(
      `SELECT count(*)::int AS n FROM public.shipment_requests
       WHERE sender_id = $1 AND status = $2 AND id <> $3 AND COALESCE(traveler_payout,0) > 0`,
      [req.sender_id, COMPLETED, req.id],
    );
    if (prior.rows[0].n === 0 && Number(campaign.first_shipment_credit) > 0) {
      out.credit = await grantCredit(client, campaign, {
        userId: req.sender_id,
        kind: 'first_shipment_credit',
        amount: Number(campaign.first_shipment_credit),
        key: `first-shipment:${campaign.country_code}:${req.sender_id}`,
        requestId: req.id,
      });
    } else if (prior.rows[0].n > 0 && Number(campaign.cashback_percent) > 0
      && partnerPrice >= Number(campaign.cashback_min_shipment || 0)
      // A shipment that already earned the first-shipment credit never also
      // earns cashback when it is processed again later.
      && !(await client.query(
        `SELECT 1 FROM public.reward_credit_entries WHERE request_id = $1 AND kind = 'first_shipment_credit'`,
        [req.id],
      )).rows[0]) {
      let cashback = round2(partnerPrice * Number(campaign.cashback_percent) / 100);
      if (campaign.cashback_max != null) cashback = Math.min(cashback, Number(campaign.cashback_max));
      out.credit = await grantCredit(client, campaign, {
        userId: req.sender_id,
        kind: 'cashback_credit',
        amount: cashback,
        key: `cashback:${req.id}`,
        requestId: req.id,
      });
    }

    out.referral = await grantReferralMilestones(client, campaign, req.sender_id, req.id);
    return out;
  });
}

/**
 * Cron: pays referral cash whose holding period has passed, provided the
 * shipment that triggered it is still completed and not disputed or refunded.
 * Pays into the referrer's normal wallet, converted to their wallet currency.
 */
export async function releaseDueReferralCash({ limit = 100 } = {}) {
  return withTransaction(async (client) => {
    const due = await client.query(
      `SELECT r.*, sr.status AS trigger_status, sr.dispute->>'status' AS dispute_status, sr.payment_status AS trigger_payment_status,
         referred.kyc_status AS referred_kyc, referrer.kyc_status AS referrer_kyc
       FROM public.referral_milestone_rewards r
       LEFT JOIN public.shipment_requests sr ON sr.id = r.trigger_request_id
       LEFT JOIN public.profiles referred ON referred.id = r.referred_id
       LEFT JOIN public.profiles referrer ON referrer.id = r.referrer_id
       WHERE r.status = 'pending' AND r.available_at <= now()
       ORDER BY r.available_at
       LIMIT $1
       FOR UPDATE OF r SKIP LOCKED`,
      [limit],
    );

    let paid = 0;
    for (const r of due.rows) {
      const kycReward = ['kyc_verified', 'verified_active_friend'].includes(r.milestone_key);
      const paidReward = r.milestone_key === 'first_real_spend';
      let eligible = kycReward ? r.referred_kyc === 'approved' && r.referrer_kyc === 'approved'
        : r.trigger_status === COMPLETED && !['open','pending','under_review'].includes(r.dispute_status);
      if (kycReward) eligible = eligible && Boolean(await findReferralActivity(client, r.referred_id, r.referrer_id));
      if (paidReward) {
        const funding = await client.query(`SELECT 1 FROM public.checkout_fundings WHERE request_id = $1 AND status = 'consumed'
          AND coalesce(wallet_amount,0) + coalesce(charge_amount,0) > 0 LIMIT 1`, [r.trigger_request_id]);
        eligible = eligible && r.referred_kyc === 'approved' && r.referrer_kyc === 'approved'
          && ['paid','paid_escrow','captured','released'].includes(r.trigger_payment_status) && Boolean(funding.rows[0]);
      }
      if (!eligible) {
        await client.query(
          `UPDATE public.referral_milestone_rewards SET status = 'held_for_review', updated_at = now() WHERE id = $1`,
          [r.id],
        );
        continue;
      }
      const wallet = await client.query(
        'SELECT id, currency FROM public.wallet_accounts WHERE user_id = $1 FOR UPDATE',
        [r.referrer_id],
      );
      const w = wallet.rows[0];
      if (!w) continue;
      const walletCurrency = String(w.currency || r.currency).toUpperCase();
      const credited = walletCurrency === r.currency
        ? Number(r.amount)
        : round2(await convertCurrency(Number(r.amount), r.currency, walletCurrency));
      await client.query(
        `UPDATE public.wallet_accounts SET available_balance = available_balance + $2, updated_at = now() WHERE id = $1`,
        [w.id, credited],
      );
      const tx = await client.query(
        `INSERT INTO public.wallet_transactions (wallet_id, user_id, type, amount, currency, status, description, metadata)
         VALUES ($1, $2, 'credit', $3, $4, 'completed', 'Referral reward', $5) RETURNING id`,
        [w.id, r.referrer_id, credited, walletCurrency,
          { source: 'referral_milestone', milestone: r.milestone_key, rewardId: r.id, campaignAmount: Number(r.amount), campaignCurrency: r.currency }],
      );
      await client.query(
        `UPDATE public.referral_milestone_rewards
         SET status = 'available', wallet_transaction_id = $2, updated_at = now() WHERE id = $1`,
        [r.id, tx.rows[0].id],
      );
      if (r.reservation_id) await markReservationSpent(client, r.reservation_id, Number(r.amount));
      paid += 1;
    }
    return paid;
  });
}

/** Admin: reverse an unpaid reward (fraud review) and free its budget. */
export async function reverseReferralReward(rewardId) {
  return withTransaction(async (client) => {
    const r = await client.query(
      `UPDATE public.referral_milestone_rewards SET status = 'reversed', updated_at = now()
       WHERE id = $1 AND status IN ('pending','held_for_review') RETURNING reservation_id`,
      [rewardId],
    );
    if (!r.rows[0]) throw new RewardError('Only unpaid rewards can be reversed.', 'NOT_REVERSIBLE', 409);
    if (r.rows[0].reservation_id) await releaseReservation(client, r.rows[0].reservation_id);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Read models for the app
// ---------------------------------------------------------------------------

export async function getRewardsSummary(userId) {
  const db = { query };
  const country = await userCountryCode(db, userId);
  const enabled = await isFeatureEnabled('rewards_v2', { country });
  const campaign = enabled ? await getActiveCampaign(db, country) : null;
  const profile = await queryOne('SELECT kyc_status, first_kyc_approved_at FROM public.profiles WHERE id = $1', [userId]);

  const credits = await query(
    `SELECT currency,
       COALESCE(SUM(remaining) FILTER (WHERE status = 'available' AND amount > 0 AND (expires_at IS NULL OR expires_at > now())), 0) AS available,
       COALESCE(-SUM(amount) FILTER (WHERE kind IN ('redemption','redemption_reversal')), 0) AS redeemed,
       COALESCE(-SUM(amount) FILTER (WHERE kind = 'expiry'), 0) AS expired,
       MIN(expires_at) FILTER (WHERE status = 'available' AND remaining > 0) AS next_expiry
     FROM public.reward_credit_entries WHERE user_id = $1 GROUP BY currency`,
    [userId],
  );
  const history = await query(
    `SELECT kind, amount, currency, status, expires_at, created_at
     FROM public.reward_credit_entries WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [userId],
  );
  const cash = await query(
    `SELECT currency,
       COALESCE(SUM(amount) FILTER (WHERE status IN ('pending','held_for_review')), 0) AS pending,
       COALESCE(SUM(amount) FILTER (WHERE status = 'available'), 0) AS paid
     FROM public.referral_milestone_rewards WHERE referrer_id = $1 GROUP BY currency`,
    [userId],
  );

  const welcomeGranted = await queryOne(
    `SELECT 1 FROM public.reward_credit_entries WHERE user_id = $1 AND kind = 'welcome_credit'`,
    [userId],
  );
  const shown = campaign
    ? await publicCampaignProgram(campaign, await userRewardCurrency(db, userId, campaign.currency))
    : null;
  const pendingWelcome = campaign && !shown?.welcomePaused && (!profile?.first_kyc_approved_at || kycWithinCampaign(campaign,profile)) && !welcomeGranted && profile?.kyc_status !== 'approved'
    ? { amount: shown.welcomeCredit, currency: shown.currency, condition: 'Complete identity verification (KYC)' }
    : null;

  return {
    enabled: Boolean(campaign),
    campaign: shown ? { name: campaign.name, ...shown } : null,
    credits: credits.rows.map((r) => ({
      currency: r.currency,
      available: round2(r.available),
      redeemed: round2(r.redeemed),
      expired: round2(r.expired),
      nextExpiry: r.next_expiry,
    })),
    pendingWelcome,
    referralCash: cash.rows.map((r) => ({ currency: r.currency, pending: round2(r.pending), paid: round2(r.paid) })),
    history: history.rows,
  };
}

/**
 * A campaign's amounts in the viewer's currency (rounded for display), with
 * the original campaign amounts alongside. Falls back to the campaign
 * currency if no exchange rate is available.
 */
export async function campaignInCurrency(campaign, currency) {
  if (!campaign) return null;
  const target = String(currency || campaign.currency).toUpperCase();
  let rate = 1;
  let shownIn = campaign.currency;
  try {
    rate = await rateBetween(campaign.currency, target);
    shownIn = target;
  } catch {
    rate = 1;
  }
  const c = (v) => (v == null ? null : round2(Number(v) * rate));
  const milestones = (Array.isArray(campaign.referral_milestones) ? campaign.referral_milestones : []).map((m) => ({
    key: m.key,
    label: m.label || null,
    trigger: ['kyc_verified','verified_active_friend'].includes(m.key) ? 'verified_activity' : m.key === 'first_real_spend' ? 'real_payment' : 'completed_spend',
    threshold: c(m.cumulative_partner_charges || 0),
    cash: c(m.cash),
    originalThreshold: Number(m.cumulative_partner_charges || 0),
    originalCash: Number(m.cash),
  }));
  return {
    currency: shownIn,
    rate,
    campaignCurrency: campaign.currency,
    welcomeCredit: c(campaign.welcome_credit),
    firstShipmentCredit: c(campaign.first_shipment_credit),
    cashbackPercent: Number(campaign.cashback_percent),
    cashbackMax: c(campaign.cashback_max),
    maxRedemptionFeeShare: Number(campaign.max_redemption_fee_share),
    creditExpiryDays: campaign.credit_expiry_days,
    milestones,
    cashPerReferral: round2(milestones.reduce((sum, m) => sum + Number(m.cash || 0), 0)),
    original: {
      welcomeCredit: Number(campaign.welcome_credit),
      firstShipmentCredit: Number(campaign.first_shipment_credit),
      cashPerReferral: round2(milestones.reduce((sum, m) => sum + m.originalCash, 0)),
    },
    termsUrl: campaign.terms_url,
  };
}

// Public status deliberately omits campaign funding and recipient counts.
async function publicCampaignProgram(campaign, currency) {
  const shown=await campaignInCurrency(campaign,currency);
  const budget=await getCampaignBudget({query},campaign.id);
  const welcomeAvailable=Math.min(budget.available,budget.welcome.available ?? budget.available);
  const referralAvailable=Math.min(budget.available,budget.referral.available ?? budget.available);
  shown.welcomePaused=Number(campaign.welcome_credit)>0 && (welcomeAvailable < Number(campaign.welcome_credit) ||
    (budget.welcome.maxRecipients != null && budget.welcome.recipients >= budget.welcome.maxRecipients));
  const offered=shown.milestones;
  shown.milestones=offered.filter(m=>m.originalCash <= referralAvailable);
  shown.referralPaused=offered.length>0 && shown.milestones.length===0;
  shown.referralPartiallyPaused=shown.milestones.length<offered.length && !shown.referralPaused;
  shown.cashPerReferral=round2(shown.milestones.reduce((sum,m)=>sum+m.cash,0));
  if(shown.welcomePaused)shown.welcomeCredit=0;
  shown.statusMessage=shown.welcomePaused && shown.referralPaused ? 'Bonuses are currently paused. Rewards already earned remain available.' : null;
  return shown;
}

/** The rewards programme for this user, in their currency, or null when off. */
export async function getRewardsProgramFor(userId) {
  const country = await userCountryCode({ query }, userId);
  if (!(await isFeatureEnabled('rewards_v2', { country }))) return null;
  const campaign = await getActiveCampaign({ query }, country);
  if (!campaign) return null;
  return publicCampaignProgram(campaign, await userRewardCurrency({ query }, userId, campaign.currency));
}

const MILESTONE_LABELS = {
  kyc_verified: 'Friend passed KYC and made a booking or completed a delivery trip',
  verified_active_friend: 'Friend passed KYC and made a booking or completed a delivery trip',
  first_real_spend: 'First completed delivery paid with real money (not shipping credits)',
  first_shipment: 'First completed shipment',
};

export async function getReferralDashboard(userId) {
  const country = await userCountryCode({ query }, userId);
  const campaign = (await isFeatureEnabled('rewards_v2', { country }))
    ? await getActiveCampaign({ query }, country)
    : null;
  const shown = campaign
    ? await publicCampaignProgram(campaign, await userRewardCurrency({ query }, userId, campaign.currency))
    : null;
  const displayCurrency = shown?.currency || await userRewardCurrency({ query }, userId, 'USD');
  const milestones = shown?.milestones || [];
  const maxCash = shown?.cashPerReferral || 0;

  const referred = await query(
    `SELECT p.id, p.first_name, p.kyc_status, p.referral_name_consent, p.created_at,
       (SELECT count(*)::int FROM public.shipment_requests sr WHERE sr.sender_id = p.id AND sr.status = 'completed') AS completed_shipments
     FROM public.profiles p WHERE p.referred_by = $1 ORDER BY p.created_at DESC LIMIT 200`,
    [userId],
  );
  const rewards = await query(
    `SELECT referred_id, milestone_key, amount, currency, status, available_at
     FROM public.referral_milestone_rewards WHERE referrer_id = $1`,
    [userId],
  );
  // Historical rewards may belong to campaigns with different currencies.
  // Convert each currency independently rather than applying today's campaign rate.
  const rates = new Map();
  for (const reward of rewards.rows) {
    if (!rates.has(reward.currency)) rates.set(reward.currency, await rateBetween(reward.currency, displayCurrency));
    reward.display_amount = Number(reward.amount) * rates.get(reward.currency);
  }
  const byReferred = new Map();
  for (const r of rewards.rows) {
    if (!byReferred.has(r.referred_id)) byReferred.set(r.referred_id, []);
    byReferred.get(r.referred_id).push(r);
  }

  const people = referred.rows.map((p, i) => {
    const earned = byReferred.get(p.id) || [];
    // Earned amounts are stored in the campaign currency; shown in the viewer's.
    const cashEarned = earned.filter((e) => e.status !== 'reversed').reduce((s, e) => s + e.display_amount, 0);
    return {
      // First names only, and only with the referred person's consent.
      name: p.referral_name_consent && p.first_name ? p.first_name : `Referral ${referred.rows.length - i}`,
      steps: [
        { key: 'registered', label: 'Registration', done: true },
        { key: 'kyc', label: 'Identity verified', done: p.kyc_status === 'approved' },
        ...milestones.map((m) => {
          const hit = earned.find((e) => e.milestone_key === m.key);
          return {
            key: m.key,
            label: m.label || MILESTONE_LABELS[m.key]
              || `${shown.currency} ${Number(m.threshold).toLocaleString('en-US')} in completed deliveries`,
            cash: Number(m.cash),
            done: Boolean(hit && hit.status !== 'reversed'),
            status: hit?.status || 'locked',
            availableAt: hit?.available_at || null,
          };
        }),
      ],
      cashEarned: round2(cashEarned),
      cashPossible: round2(maxCash),
    };
  });

  const totals = {
    referred: people.length,
    verified: referred.rows.filter((p) => p.kyc_status === 'approved').length,
    active: referred.rows.filter((p) => p.completed_shipments > 0).length,
    successful: people.filter((p) => maxCash > 0 && p.cashEarned >= maxCash).length,
    pendingCash: round2(rewards.rows.filter((r) => ['pending', 'held_for_review'].includes(r.status)).reduce((s, r) => s + r.display_amount, 0)),
    paidCash: round2(rewards.rows.filter((r) => r.status === 'available').reduce((s, r) => s + r.display_amount, 0)),
    currency: displayCurrency,
  };
  return { enabled: Boolean(campaign), program: shown, totals, people };
}

// ---------------------------------------------------------------------------
// Admin: campaigns
// ---------------------------------------------------------------------------

const CAMPAIGN_FIELDS = [
  'name', 'country_code', 'currency', 'status', 'starts_at', 'ends_at', 'budget_total', 'welcome_credit',
  'first_shipment_credit', 'cashback_percent', 'cashback_max', 'cashback_min_shipment', 'credit_expiry_days',
  'welcome_budget_total', 'referral_budget_total', 'welcome_max_users', 'eligible_kyc_from',
  'max_redemption_fee_share', 'referral_milestones', 'referral_cash_hold_days', 'terms_url', 'extra_countries',
];

function cleanCampaign(input = {}) {
  const out = {};
  for (const f of CAMPAIGN_FIELDS) if (input[f] !== undefined) out[f] = input[f] === '' ? null : input[f];
  if (out.country_code) {
    out.country_code = toCountryCode(out.country_code);
    if (!out.country_code) throw new RewardError('Unknown country.', 'BAD_COUNTRY');
  }
  if (out.currency) out.currency = String(out.currency).toUpperCase();
  if (out.extra_countries !== undefined) {
    const list = Array.isArray(out.extra_countries) ? out.extra_countries : [];
    out.extra_countries = list.map((c) => {
      if (c === '*') return '*';
      const code = toCountryCode(c);
      if (!code) throw new RewardError(`Unknown country: ${c}.`, 'BAD_COUNTRY');
      return code;
    });
  }
  if (out.referral_milestones !== undefined) {
    if (!Array.isArray(out.referral_milestones)) throw new RewardError('Milestones must be a list.', 'BAD_MILESTONES');
    const keys = new Set();
    out.referral_milestones = out.referral_milestones.map((m) => {
      const key = String(m.key || '').trim();
      if (!key || keys.has(key)) throw new RewardError('Each milestone needs a unique key.', 'BAD_MILESTONES');
      keys.add(key);
      const cash = Number(m.cash);
      const threshold = Number(m.cumulative_partner_charges || 0);
      if (!(cash >= 0) || !(threshold >= 0)) throw new RewardError('Milestone amounts must be zero or more.', 'BAD_MILESTONES');
      return { key, label: m.label || null, cumulative_partner_charges: threshold, cash };
    });
    out.referral_milestones = JSON.stringify(out.referral_milestones);
  }
  return out;
}

export async function listCampaigns() {
  const rows = (await query('SELECT * FROM public.reward_campaigns ORDER BY created_at DESC')).rows;
  return Promise.all(rows.map(async (c) => ({ ...c, budget: await getCampaignBudget({ query }, c.id) })));
}

export async function createCampaign(input, adminId = null) {
  const c = cleanCampaign(input);
  if (!c.name || !c.country_code || !c.currency) throw new RewardError('Name, country and currency are required.', 'MISSING_FIELDS');
  const fields = Object.keys(c);
  const result = await query(
    `INSERT INTO public.reward_campaigns (${fields.join(', ')}, created_by)
     VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')}, $${fields.length + 1}) RETURNING *`,
    [...fields.map((f) => c[f]), adminId],
  );
  return result.rows[0];
}

/**
 * Budget can be raised at any time. It can only be lowered down to what is
 * already committed, so promises already made stay funded. Reward amounts
 * apply to new promises only; nothing already promised is changed.
 */
export async function updateCampaign(id, input) {
  const c = cleanCampaign(input);
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.reward_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!current.rows[0]) throw new RewardError('Campaign not found.', 'NOT_FOUND', 404);
    if (c.budget_total !== undefined) {
      const budget = await getCampaignBudget(client, id);
      if (Number(c.budget_total) < budget.committed) {
        throw new RewardError(
          `Budget cannot go below what is already committed (${budget.committed}).`, 'BUDGET_BELOW_COMMITTED', 409,
        );
      }
    }
    for (const [field,kind] of [['welcome_budget_total','welcome_credit'],['referral_budget_total','referral_cash']]) {
      if (c[field] != null) {
        const used=(await client.query("SELECT COALESCE(SUM(amount),0) AS committed FROM public.campaign_reservations WHERE campaign_id=$1 AND kind=$2 AND status IN ('reserved','spent')",[id,kind])).rows[0];
        if(Number(c[field]) < Number(used.committed)) throw new RewardError('Bucket budget cannot go below committed rewards.','BUDGET_BELOW_COMMITTED',409);
      }
    }
    const fields = Object.keys(c);
    if (fields.length === 0) return current.rows[0];
    const result = await client.query(
      `UPDATE public.reward_campaigns SET ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')}, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, ...fields.map((f) => c[f])],
    );
    return result.rows[0];
  });
}
