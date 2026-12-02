import { query } from '../lib/postgres/db.js';
import { getActiveCampaign, getCampaignBudget, kycWithinCampaign, listCampaigns } from './rewardsEngine.js';
import { isFeatureEnabled } from './featureFlags.js';
import { toCountryCode } from './countryCodes.js';

// Keep every currency separate: these are ledger amounts, never display-only FX.
export async function rewardBalances(userId = null, db = {query}) {
  const query = db.query;
  const credits = await query(`SELECT currency,
    COALESCE(SUM(amount) FILTER (WHERE amount > 0 AND kind NOT IN ('redemption_reversal')),0) AS issued,
    COALESCE(SUM(amount) FILTER (WHERE kind = 'welcome_credit'),0) AS welcome_issued,
    COALESCE(SUM(remaining) FILTER (WHERE kind = 'welcome_credit' AND status = 'available' AND (expires_at IS NULL OR expires_at > now())),0) AS welcome_remaining,
    COALESCE(SUM(remaining) FILTER (WHERE amount > 0 AND status = 'available' AND (expires_at IS NULL OR expires_at > now())),0) AS available,
    COALESCE(-SUM(amount) FILTER (WHERE kind = 'redemption'),0) AS redeemed,
    COALESCE(SUM(amount) FILTER (WHERE kind = 'redemption_reversal'),0) AS restored,
    COALESCE(-SUM(amount) FILTER (WHERE kind = 'expiry'),0) AS expired
    FROM public.reward_credit_entries WHERE ($1::uuid IS NULL OR user_id = $1) GROUP BY currency ORDER BY currency`, [userId]);
  const referrals = await query(`SELECT currency, status, COUNT(*)::int AS count, SUM(amount) AS amount
    FROM public.referral_milestone_rewards WHERE ($1::uuid IS NULL OR referrer_id = $1)
    GROUP BY currency, status ORDER BY currency, status`, [userId]);
  return { credits: credits.rows, referrals: referrals.rows, ...(!userId ? { campaigns: await listCampaigns() } : {}) };
}

export async function rewardUsers({ search = '', page = 1 } = {}) {
  search = String(search).trim().slice(0, 120);
  page = Math.max(1, Math.min(100000, Math.floor(Number(page) || 1)));
  // Literal substring matching; user input cannot introduce wildcard scans.
  const needle = search.replace(/[\\%_]/g, '\\$&');
  const result = await query(`SELECT p.id, p.first_name, p.last_name, p.email, p.kyc_status, p.referral_code,
      (SELECT COALESCE(jsonb_agg(b), '[]'::jsonb) FROM (SELECT currency, SUM(amount) FILTER (WHERE kind='welcome_credit') AS welcome_issued, COALESCE(SUM(remaining) FILTER (WHERE kind='welcome_credit' AND status='available' AND (expires_at IS NULL OR expires_at>now())),0) AS welcome_remaining FROM public.reward_credit_entries WHERE user_id=p.id AND kind='welcome_credit' GROUP BY currency) b) AS welcome_credits,
      w.currency AS wallet_currency, w.available_balance AS wallet_available, w.escrow_balance AS wallet_escrow,
      COUNT(*) OVER()::int AS total
    FROM public.profiles p LEFT JOIN public.wallet_accounts w ON w.user_id = p.id
    WHERE ($1 = '' OR concat_ws(' ',p.first_name,p.last_name,p.email,p.referral_code) ILIKE '%' || $1 || '%')
    ORDER BY p.created_at DESC, p.id LIMIT 25 OFFSET $2`, [needle, (page - 1) * 25]);
  return { users: result.rows, page, pageSize: 25, total: result.rows[0]?.total || 0 };
}

export async function rewardUserDetail(id, db = {query}) {
  const query = db.query;
  const profile = await query(`SELECT id, first_name, last_name, email, country, kyc_status, first_kyc_approved_at, referral_code FROM public.profiles WHERE id=$1`, [id]);
  if (!profile.rows.length) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
  const reads = [
    () => rewardBalances(id,db),
    () => query('SELECT currency, available_balance, escrow_balance FROM public.wallet_accounts WHERE user_id=$1', [id]),
    () => query('SELECT id, kind, amount, remaining, currency, status, request_id, expires_at, created_at FROM public.reward_credit_entries WHERE user_id=$1 ORDER BY created_at DESC, id LIMIT 200', [id]),
    () => query(`SELECT checkout_ref, request_id, currency, total_amount, credit_amount, wallet_amount, charge_amount, status, created_at FROM public.checkout_fundings WHERE user_id=$1 AND credit_amount>0 ORDER BY created_at DESC, id LIMIT 200`, [id]),
    () => query(`SELECT r.id, r.referred_id, p.first_name, p.last_name, p.email, r.milestone_key, r.amount, r.currency, r.status, r.trigger_request_id, r.created_at FROM public.referral_milestone_rewards r LEFT JOIN public.profiles p ON p.id=r.referred_id WHERE r.referrer_id=$1 ORDER BY r.created_at DESC, r.id LIMIT 200`, [id]),
    () => query(`SELECT id, type, amount, currency, status, description, request_id, created_at FROM public.wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC, id LIMIT 200`, [id]),
  ];
  const results = [];
  if (db.serial) { for (const read of reads) results.push(await read()); }
  else results.push(...await Promise.all(reads.map(read => read())));
  const [balances, wallet, entries, checkouts, referrals, transactions] = results;
  const friends = await query(`SELECT id, first_name, last_name, email, kyc_status, created_at FROM public.profiles WHERE referred_by=$1 ORDER BY created_at DESC, id LIMIT 200`, [id]);
  const welcome = await query("SELECT COUNT(*)::int AS count FROM public.reward_credit_entries WHERE user_id=$1 AND kind='welcome_credit'", [id]);
  let welcomeStatus = welcome.rows[0].count > 0 ? 'Granted — see credit balance and expiry below.' : profile.rows[0].kyc_status !== 'approved' ? 'Not granted: approved identity verification (KYC) is required.' : 'No welcome grant recorded. Check rewards feature flag, active market campaign, budget and KYC event processing. This is not a cash wallet balance.';
  if (!welcome.rows[0].count && profile.rows[0].kyc_status === 'approved') {
    const country = toCountryCode(profile.rows[0].country);
    const campaign = await getActiveCampaign({ query }, country);
    if (!(await isFeatureEnabled('rewards_v2', { country }))) welcomeStatus = 'Not granted: rewards are disabled for this market.';
    else if (!campaign) welcomeStatus = 'Not granted: no active reward campaign covers this user’s market.';
    else if (!kycWithinCampaign(campaign,profile.rows[0])) welcomeStatus = 'Not eligible: first KYC approval predates the campaign cutoff or its original approval date is unavailable.';
    else if (Number(campaign.welcome_credit) <= 0) welcomeStatus = 'Not granted: the active campaign has no welcome credit amount.';
    else {
      const budget = await getCampaignBudget({ query }, campaign.id);
      welcomeStatus = budget.welcome.maxRecipients != null && budget.welcome.recipients >= budget.welcome.maxRecipients
        ? 'Not granted: the welcome campaign has reached its recipient limit.'
        : Math.min(budget.available,budget.welcome.available ?? budget.available) < Number(campaign.welcome_credit)
        ? 'Not granted: the active campaign has insufficient uncommitted budget.'
        : 'No welcome grant recorded despite approved KYC and an active funded campaign. Review KYC processing and exchange-rate incidents; no credit has been added by this read-only screen.';
    }
  }
  const emails = await query("SELECT o.status, o.attempts, o.created_at, o.sent_at FROM public.reward_email_outbox o JOIN public.reward_credit_entries e ON o.idempotency_key='welcome-credit:' || e.id::text WHERE e.user_id=$1 ORDER BY o.created_at DESC LIMIT 50", [id]);
  return { welcomeStatus, welcomeEmails: emails.rows, user: profile.rows[0], ...balances, wallet: wallet.rows, entries: entries.rows, checkouts: checkouts.rows, referrals: referrals.rows, friends: friends.rows, transactions: transactions.rows, ledgerLimit: 200 };
}
