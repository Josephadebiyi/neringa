// Integration test for the Bago Rewards engine against a real Postgres.
// Runs only when BAGO_TEST_PG_URL points at a disposable database that has the
// stub schema plus migrations/20261128_bago2_foundations.sql applied, e.g.
//   BAGO_TEST_PG_URL=postgres://postgres@127.0.0.1:54329/bagotest npx vitest run tests/rewards_engine.pg.test.js
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFile } from 'node:fs/promises';

const PG_URL = process.env.BAGO_TEST_PG_URL;
const pool = PG_URL ? new pg.Pool({ connectionString: PG_URL, max: 20 }) : null;

vi.mock('../lib/postgres/db.js', () => ({
  query: (text, params) => pool.query(text, params),
  queryOne: async (text, params) => (await pool.query(text, params)).rows[0] ?? null,
  withTransaction: async (work) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await work(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },
}));
// Fixed test rate: 1 USD = 1500 NGN.
vi.mock('../services/currencyConverter.js', () => ({
  convertCurrency: async (amount, from, to) => {
    if (from === to) return amount;
    if (from === 'USD' && to === 'NGN') return amount * 1500;
    if (from === 'NGN' && to === 'USD') return amount / 1500;
    if (from === 'NGN' && to === 'GHS') return amount / 150;
    throw new Error(`no test rate ${from}->${to}`);
  },
}));

const engine = await import('../services/rewardsEngine.js');
const flags = await import('../services/featureFlags.js');

const d = PG_URL ? describe : describe.skip;

const NIGERIA_MILESTONES = [
  { key: 'first_shipment', cumulative_partner_charges: 0, cash: 200 },
  { key: 'charges_10k', cumulative_partner_charges: 10000, cash: 300 },
  { key: 'charges_20k', cumulative_partner_charges: 20000, cash: 500 },
];

async function q(text, params) { return (await pool.query(text, params)).rows; }
const DB = { query: (t, p) => pool.query(t, p) };

async function reset({ budget = 1_500_000, holdDays = 0 } = {}) {
  await q(`TRUNCATE public.referral_milestone_rewards, public.reward_email_outbox, public.reward_credit_entries, public.campaign_reservations,
           public.reward_campaigns, public.shipment_requests, public.wallet_transactions, public.wallet_accounts,
           public.profiles CASCADE`);
  await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key = 'rewards_v2' AND country_code = '*'`);
  flags.__resetFeatureFlagCache();
  const [c] = await q(
    `INSERT INTO public.reward_campaigns (name, country_code, currency, status, budget_total, welcome_credit,
       first_shipment_credit, cashback_percent, credit_expiry_days, referral_milestones, referral_cash_hold_days)
     VALUES ('NG launch', 'NG', 'NGN', 'active', $1, 2000, 1000, 2, 180, $2, $3) RETURNING *`,
    [budget, JSON.stringify(NIGERIA_MILESTONES), holdDays],
  );
  return c;
}

async function user({ kyc = 'approved', referredBy = null, country = 'Nigeria', name = 'Ada' } = {}) {
  const [p] = await q(
    `INSERT INTO public.profiles (first_name, country, kyc_status, referred_by, email) VALUES ($1, $2, $3, $4, gen_random_uuid()::text || '@example.test') RETURNING id`,
    [name, country, kyc, referredBy],
  );
  await q(`INSERT INTO public.wallet_accounts (user_id, currency) VALUES ($1, 'NGN')`, [p.id]);
  return p.id;
}

async function completedShipment(senderId, payout, { travelerId = null, currency = 'NGN' } = {}) {
  const traveler = travelerId || (await user({ name: 'Traveller' }));
  const [r] = await q(
    `INSERT INTO public.shipment_requests (sender_id, traveler_id, status, traveler_payout, currency, sender_received)
     VALUES ($1, $2, 'completed', $3, $4, true) RETURNING id`,
    [senderId, traveler, payout, currency],
  );
  return r.id;
}

d('rewards engine (Postgres)', () => {
  beforeAll(async () => { await pool.query('select 1'); });
  afterAll(async () => { await pool?.end(); });
  beforeEach(async () => { await reset(); });

  it('enforces separate welcome/referral pools without borrowing across them',async()=>{
    await revisedCampaign();
    await q(`UPDATE public.reward_campaigns SET budget_total=3500,welcome_budget_total=2000,referral_budget_total=1500,welcome_max_users=500`);
    const referrer=await user(), friend=await user({referredBy:referrer}), another=await user();
    expect((await engine.onKycApproved(friend)).granted).toBe(true);
    await paidDelivery(friend);
    await engine.onReferralActivity(friend);
    const rewards=await q(`SELECT amount FROM public.referral_milestone_rewards`);
    expect(rewards.reduce((n,r)=>n+Number(r.amount),0)).toBe(1500);
    expect((await engine.onKycApproved(another)).granted).toBe(false);
    const other=await user({referredBy:referrer});
    await paidDelivery(other);await engine.onReferralActivity(other);
    expect((await q(`SELECT * FROM public.referral_milestone_rewards`))).toHaveLength(2);
  });

  it('shows only pause status publicly, keeping funds and existing credits private',async()=>{
    await revisedCampaign();
    const id=await user();
    await q(`UPDATE public.reward_campaigns SET welcome_budget_total=2000,referral_budget_total=0`);
    await engine.onKycApproved(id);
    const program=await engine.getRewardsProgramFor(id);
    expect(program).toMatchObject({welcomePaused:true,referralPaused:true,welcomeCredit:0,cashPerReferral:0});
    expect(program.milestones).toEqual([]);
    expect(JSON.stringify(program)).not.toMatch(/budget|committed|recipients/i);
    const summary=await engine.getRewardsSummary(id);
    expect(Number(summary.credits[0].available)).toBe(2000);
    expect(summary.pendingWelcome).toBeNull();
    expect((await engine.getReferralDashboard(id)).program.welcomePaused).toBe(true);
  });

  it('allows at most 500 welcome recipients under concurrent grants',async()=>{
    const c=(await q(`UPDATE public.reward_campaigns SET budget_total=2000000,welcome_budget_total=1000000,referral_budget_total=1000000,welcome_max_users=500 RETURNING id`))[0];
    await q(`INSERT INTO public.campaign_reservations(campaign_id,user_id,kind,amount,idempotency_key)
      SELECT $1,gen_random_uuid(),'welcome_credit',2000,'limit-fixture:'||n FROM generate_series(1,498) n`,[c.id]);
    const people=await Promise.all([user(),user(),user(),user()]);
    const grants=await Promise.all(people.map(id=>engine.onKycApproved(id)));
    expect(grants.filter(r=>r.granted)).toHaveLength(2);
    expect((await q(`SELECT COUNT(DISTINCT user_id)::int AS count,SUM(amount) AS total FROM public.campaign_reservations WHERE kind='welcome_credit'`))[0]).toMatchObject({count:500,total:'1000000.00'});
  });

  it('repairs a missing first-approval column with enum KYC statuses and preserves unknown legacy dates',async()=>{
    const sql=await readFile(new URL('../migrations/20261202_rewards_campaign_limits.sql',import.meta.url),'utf8');
    await q(`DROP TRIGGER preserve_first_kyc_approval ON public.profiles`);
    await q(`ALTER TABLE public.profiles DROP COLUMN first_kyc_approved_at`);
    await q(`CREATE TYPE public.test_kyc_status AS ENUM('not_started','pending','approved','declined','blocked_duplicate')`);
    await q(`ALTER TABLE public.profiles ALTER COLUMN kyc_status DROP DEFAULT`);
    await q(`ALTER TABLE public.profiles ALTER COLUMN kyc_status TYPE public.test_kyc_status USING kyc_status::public.test_kyc_status`);
    try {
      const old=(await q(`INSERT INTO public.profiles(country,email,kyc_status,kyc_verified_at) VALUES('NG','enum-old@example.test','approved','2026-11-20T12:00Z') RETURNING id`))[0];
      const unknown=(await q(`INSERT INTO public.profiles(country,email,kyc_status) VALUES('NG','enum-unknown@example.test','approved') RETURNING id`))[0];
      await q(sql);
      expect((await q(`SELECT first_kyc_approved_at FROM public.profiles WHERE id=$1`,[old.id]))[0].first_kyc_approved_at.toISOString()).toBe('2026-11-20T12:00:00.000Z');
      await q(`UPDATE public.profiles SET kyc_verified_at=now() WHERE id=$1`,[unknown.id]);
      await q(sql);
      expect((await q(`SELECT first_kyc_approved_at FROM public.profiles WHERE id=$1`,[unknown.id]))[0].first_kyc_approved_at).toBeNull();
      await q(`UPDATE public.profiles SET kyc_verified_at=now(),first_kyc_approved_at=now() WHERE id=$1`,[old.id]);
      expect((await q(`SELECT first_kyc_approved_at FROM public.profiles WHERE id=$1`,[old.id]))[0].first_kyc_approved_at.toISOString()).toBe('2026-11-20T12:00:00.000Z');
    } finally {
      await q(`ALTER TABLE public.profiles ALTER COLUMN kyc_status TYPE text USING kyc_status::text`);
      await q(`ALTER TABLE public.profiles ALTER COLUMN kyc_status SET DEFAULT 'not_started'`);
      await q(`DROP TYPE public.test_kyc_status`);
    }
  });

  it('queues one short paused email per user and never mentions campaign funds',async()=>{
    await q(`UPDATE public.reward_campaigns SET welcome_budget_total=0`);
    const id=await user();
    await engine.onKycApproved(id);await engine.onKycApproved(id);
    const emails=await q(`SELECT * FROM public.reward_email_outbox`);
    expect(emails).toHaveLength(1);
    expect(emails[0].subject).toBe('Bago welcome bonus is currently paused');
    expect(emails[0].body).not.toMatch(/budget|fund|1000000|2000000/i);
    expect((await q(`SELECT * FROM public.reward_credit_entries`))).toHaveLength(0);
  });

  it('excludes earlier first approvals even after KYC is repeated',async()=>{
    await q(`UPDATE public.reward_campaigns SET eligible_kyc_from='2026-11-29T23:00:00Z'`);
    const old=(await q(`INSERT INTO public.profiles(country,email,kyc_status,kyc_verified_at) VALUES('NG','old@example.test','approved','2026-11-29T22:59:59Z') RETURNING id`))[0];
    expect(await engine.onKycApproved(old.id)).toMatchObject({skipped:'kyc_before_campaign_cutoff'});
    await q(`UPDATE public.profiles SET kyc_status='pending',kyc_verified_at=now() WHERE id=$1`,[old.id]);
    await q(`UPDATE public.profiles SET kyc_status='approved',first_kyc_approved_at=now() WHERE id=$1`,[old.id]);
    expect(await engine.onKycApproved(old.id)).toMatchObject({skipped:'kyc_before_campaign_cutoff'});
    const fresh=(await q(`INSERT INTO public.profiles(country,email,kyc_status,kyc_verified_at) VALUES('NG','new@example.test','approved','2026-11-29T23:00:00Z') RETURNING id`))[0];
    expect((await engine.onKycApproved(fresh.id)).granted).toBe(true);
    expect((await q(`SELECT * FROM public.reward_email_outbox`))).toHaveLength(1);
  });

  it('launches all 54 African markets once and preserves later admin pauses',async()=>{
    await q(`TRUNCATE public.referral_milestone_rewards,public.reward_email_outbox,public.reward_credit_entries,public.campaign_reservations,public.reward_campaigns CASCADE`);
    const sql=await readFile(new URL('../migrations/20261202_z_africa_rewards_launch.sql',import.meta.url),'utf8');
    try {
      await q(sql);
      const c=(await q(`SELECT * FROM public.reward_campaigns`))[0];
      expect(c.extra_countries).toHaveLength(54);
      expect(c).toMatchObject({welcome_budget_total:'1000000.00',referral_budget_total:'1000000.00',welcome_max_users:500});
      const gh=(await q(`INSERT INTO public.profiles(country,email,kyc_status,preferred_currency) VALUES('Ghana','ghana@example.test','approved','GHS') RETURNING id`))[0];
      flags.__resetFeatureFlagCache();
      const grant=await engine.onKycApproved(gh.id);
      expect(grant.granted).toBe(true);expect(grant.entry.currency).toBe('GHS');expect(Number(grant.entry.amount)).toBe(13.33);
      expect(Number(grant.entry.metadata.campaignAmount)).toBe(2000);
      await q(`UPDATE public.feature_flags SET enabled=false WHERE key='rewards_v2' AND country_code='GH'`);
      await q(`UPDATE public.reward_campaigns SET status='paused' WHERE id=$1`,[c.id]);
      await q(sql);
      expect((await q(`SELECT status FROM public.reward_campaigns WHERE id=$1`,[c.id]))[0].status).toBe('paused');
      expect((await q(`SELECT enabled FROM public.feature_flags WHERE key='rewards_v2' AND country_code='GH'`))[0].enabled).toBe(false);
    } finally {await q(`DELETE FROM public.feature_flags WHERE key='rewards_v2' AND country_code<>'*'`);flags.__resetFeatureFlagCache();}
  });

  it('pays nothing before KYC, then the welcome credit once', async () => {
    const id = await user({ kyc: 'not_started' });
    expect(await engine.onKycApproved(id)).toEqual({ skipped: 'not_approved' });

    await q(`UPDATE public.profiles SET kyc_status = 'approved' WHERE id = $1`, [id]);
    const first = await engine.onKycApproved(id);
    const again = await engine.onKycApproved(id);
    expect(first.granted).toBe(true);
    expect(again.granted).toBe(false);
    expect(await engine.getCreditBalance(DB, id, 'NGN')).toBe(2000);
  });

  it('pays nothing when the rewards flag is off', async () => {
    await q(`UPDATE public.feature_flags SET enabled = FALSE WHERE key = 'rewards_v2'`);
    flags.__resetFeatureFlagCache();
    const id = await user();
    expect(await engine.onKycApproved(id)).toEqual({ skipped: 'disabled' });
  });

  it('gives the bonus in the user’s own currency, and charges the budget in the campaign currency', async () => {
    // A campaign covering the UK too; a UK user paying in GBP (test rate: 1 USD = 1500 NGN).
    await q(`UPDATE public.reward_campaigns SET extra_countries = ARRAY['GB']`);
    const [p] = await q(`INSERT INTO public.profiles (first_name, country, kyc_status, preferred_currency, email)
                         VALUES ('Jo', 'United Kingdom', 'approved', 'USD', 'jo@example.test') RETURNING id`);
    await q(`INSERT INTO public.wallet_accounts (user_id, currency) VALUES ($1, 'USD')`, [p.id]);
    const r = await engine.onKycApproved(p.id);
    expect(r.entry.currency).toBe('USD');
    expect(Number(r.entry.amount)).toBeCloseTo(2000 / 1500, 2);
    expect(r.entry.metadata).toMatchObject({ campaignAmount: 2000, campaignCurrency: 'NGN' });
    const [res] = await q(`SELECT amount FROM public.campaign_reservations WHERE user_id = $1`, [p.id]);
    expect(Number(res.amount)).toBe(2000);

    const program = await engine.getRewardsProgramFor(p.id);
    expect(program).toMatchObject({ currency: 'USD', campaignCurrency: 'NGN' });
    expect(program.welcomeCredit).toBeCloseTo(1.33, 2);
    expect(program.original.welcomeCredit).toBe(2000);
    // Each milestone is paid and rounded separately: 0.13 + 0.20 + 0.33.
    expect(program.cashPerReferral).toBe(0.66);
    expect(program.cashPerReferral).toBe(program.milestones.reduce((sum, m) => sum + m.cash, 0));
  });

  it('does not apply a Nigerian campaign to a user in another market', async () => {
    const id = await user({ country: 'Spain' });
    expect(await engine.onKycApproved(id)).toEqual({ skipped: 'no_campaign' });
  });

  it('grants exactly one welcome credit under 20 simultaneous calls', async () => {
    const id = await user();
    const results = await Promise.all(Array.from({ length: 20 }, () => engine.onKycApproved(id)));
    expect(results.filter((r) => r.granted).length).toBe(1);
    const rows = await q(`SELECT count(*)::int AS n FROM public.reward_credit_entries WHERE user_id = $1`, [id]);
    expect(rows[0].n).toBe(1);
  });

  it('never commits more than the budget, even when users verify at the same time', async () => {
    await reset({ budget: 5000 });
    const ids = await Promise.all(Array.from({ length: 6 }, () => user()));
    const results = await Promise.all(ids.map((id) => engine.onKycApproved(id)));
    expect(results.filter((r) => r.granted).length).toBe(2); // 2 x 2000 fits, a third would be 6000
    expect(results.filter((r) => r.reason === 'budget_exhausted').length).toBe(4);
    const [b] = await q(`SELECT COALESCE(SUM(amount),0)::numeric AS committed FROM public.campaign_reservations`);
    expect(Number(b.committed)).toBeLessThanOrEqual(5000);
  });

  it('runs the staged referral milestones from the brief (200 + 300 + 500)', async () => {
    const referrer = await user({ name: 'Tolu' });
    const chinedu = await user({ name: 'Chinedu', referredBy: referrer });

    // Registration and KYC pay the referrer nothing.
    await engine.onKycApproved(chinedu);
    expect(await q(`SELECT * FROM public.referral_milestone_rewards`)).toHaveLength(0);

    // First completed shipment, partner price 3,000: sender gets 1,000 credit,
    // referrer gets the 200 milestone.
    const s1 = await completedShipment(chinedu, 3000);
    const r1 = await engine.onShipmentCompleted(s1);
    expect(r1.credit.entry.kind).toBe('first_shipment_credit');
    expect(r1.referral).toEqual([{ key: 'first_shipment', granted: true, held: false }]);

    // Cumulative 11,000 -> 300 milestone; this repeat shipment earns 2% cashback.
    const s2 = await completedShipment(chinedu, 8000);
    const r2 = await engine.onShipmentCompleted(s2);
    expect(r2.credit.entry.kind).toBe('cashback_credit');
    expect(Number(r2.credit.entry.amount)).toBe(160);
    expect(r2.referral.map((x) => x.key)).toEqual(['charges_10k']);

    // Cumulative 21,000 -> 500 milestone. Total 1,000 cash for one referral.
    const s3 = await completedShipment(chinedu, 10000);
    await engine.onShipmentCompleted(s3);
    const rewards = await q(`SELECT milestone_key, amount FROM public.referral_milestone_rewards ORDER BY amount`);
    expect(rewards.map((r) => [r.milestone_key, Number(r.amount)])).toEqual([
      ['first_shipment', 200], ['charges_10k', 300], ['charges_20k', 500],
    ]);

    // Re-processing the same shipments pays nothing extra.
    await engine.onShipmentCompleted(s3);
    await engine.onShipmentCompleted(s1);
    expect(await q(`SELECT * FROM public.referral_milestone_rewards`)).toHaveLength(3);

    // Hold period 0 in this test, so the cash is released into the wallet.
    expect(await engine.releaseDueReferralCash()).toBe(3);
    const [w] = await q(`SELECT available_balance FROM public.wallet_accounts WHERE user_id = $1`, [referrer]);
    expect(Number(w.available_balance)).toBe(1000);
    expect(await engine.releaseDueReferralCash()).toBe(0);

    const dash = await engine.getReferralDashboard(referrer);
    expect(dash.totals).toMatchObject({ referred: 1, verified: 1, active: 1, successful: 1, paidCash: 1000 });
    expect(dash.people[0].name).toBe('Referral 1'); // no consent -> no first name
  });

  async function revisedCampaign() {
    await q(`UPDATE public.reward_campaigns SET first_shipment_credit = 0,
      referral_milestones = $1::jsonb`, [JSON.stringify([
      { key: 'verified_active_friend', cash: 1000 },
      { key: 'first_real_spend', cash: 500 },
    ])]);
  }

  async function paidDelivery(friend, { cash = 3000, status = 'completed' } = {}) {
    const id = await completedShipment(friend, 3000);
    await q(`UPDATE public.shipment_requests SET payment_status = 'paid_escrow', status = $2 WHERE id = $1`, [id, status]);
    const [r] = await q(`SELECT traveler_id FROM public.shipment_requests WHERE id = $1`, [id]);
    await q(`INSERT INTO public.checkout_fundings
      (checkout_ref,user_id,trip_id,package_id,traveler_id,currency,total_amount,credit_amount,charge_amount,provider,quote,status,request_id,expires_at)
      VALUES ($1,$2,gen_random_uuid(),gen_random_uuid(),$3,'NGN',3000,$4,$5,'flutterwave','{}','consumed',$6,now())`,
      [crypto.randomUUID(),friend,r.traveler_id,3000-cash,cash,id]);
    return id;
  }

  it('queues exactly one welcome explanation email with the actual credited amount', async () => {
    const id = await user();
    await engine.onKycApproved(id);
    await engine.onKycApproved(id);
    const emails = await q(`SELECT * FROM public.reward_email_outbox`);
    expect(emails).toHaveLength(1);
    expect(emails[0].body).toContain('NGN 2000.00');
    expect(emails[0].body).toContain('not cash');
  });

  it('pays 1000 only after approved KYC and paid booking, then 500 on real-money completion, once', async () => {
    await revisedCampaign();
    const referrer = await user();
    const friend = await user({ referredBy: referrer });
    await engine.onKycApproved(friend);
    expect(await q(`SELECT * FROM public.referral_milestone_rewards`)).toHaveLength(0);
    const id = await paidDelivery(friend, { status: 'accepted' });
    await engine.onReferralActivity(friend);
    expect((await q(`SELECT milestone_key FROM public.referral_milestone_rewards`)).map(r => r.milestone_key)).toEqual(['verified_active_friend']);
    await q(`UPDATE public.shipment_requests SET status = 'completed' WHERE id = $1`, [id]);
    await engine.onShipmentCompleted(id);
    await engine.onShipmentCompleted(id);
    expect(await engine.releaseDueReferralCash()).toBe(2);
    expect(await engine.releaseDueReferralCash()).toBe(0);
    const [wallet] = await q(`SELECT available_balance FROM public.wallet_accounts WHERE user_id = $1`, [referrer]);
    expect(Number(wallet.available_balance)).toBe(1500);
  });

  it('does not give the extra 500 for a credits-only completed delivery', async () => {
    await revisedCampaign();
    const referrer = await user();
    const friend = await user({ referredBy: referrer });
    const id = await paidDelivery(friend, { cash: 0 });
    await engine.onShipmentCompleted(id);
    const rows = await q(`SELECT milestone_key FROM public.referral_milestone_rewards`);
    expect(rows.some(r => r.milestone_key === 'first_real_spend')).toBe(false);
  });

  it('holds both revised rewards if the triggering payment is refunded before release', async () => {
    await revisedCampaign();
    const referrer = await user();
    const friend = await user({ referredBy: referrer });
    const id = await paidDelivery(friend);
    await engine.onShipmentCompleted(id);
    await q(`UPDATE public.shipment_requests SET payment_status = 'refunded', status = 'refund_approved' WHERE id = $1`, [id]);
    await q(`UPDATE public.checkout_fundings SET status = 'refunded' WHERE request_id = $1`, [id]);
    expect(await engine.releaseDueReferralCash()).toBe(0);
    const rows = await q(`SELECT status FROM public.referral_milestone_rewards`);
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.status === 'held_for_review')).toBe(true);
  });

  it('ignores shipments the referrer delivered themselves', async () => {
    const referrer = await user();
    const friend = await user({ referredBy: referrer });
    const s = await completedShipment(friend, 50000, { travelerId: referrer });
    const r = await engine.onShipmentCompleted(s);
    expect(r.referral).toEqual([]);
  });

  it('holds referral cash when the triggering shipment is disputed', async () => {
    const referrer = await user();
    const friend = await user({ referredBy: referrer });
    const s = await completedShipment(friend, 3000);
    await engine.onShipmentCompleted(s);
    await q(`UPDATE public.shipment_requests SET dispute = '{"status":"open"}' WHERE id = $1`, [s]);
    expect(await engine.releaseDueReferralCash()).toBe(0);
    const [r] = await q(`SELECT status FROM public.referral_milestone_rewards`);
    expect(r.status).toBe('held_for_review');
    const [w] = await q(`SELECT available_balance FROM public.wallet_accounts WHERE user_id = $1`, [referrer]);
    expect(Number(w.available_balance)).toBe(0);
  });

  it('caps redemption at 50% of the service fee and refunds credit on cancellation', async () => {
    const id = await user();
    await engine.onKycApproved(id);
    const quote = await engine.quoteCreditRedemption({ userId: id, serviceFee: 600, currency: 'NGN' });
    expect(quote).toMatchObject({ amount: 300, balance: 2000, cap: 300 });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expect(engine.redeemCredits(client, { userId: id, requestId: crypto.randomUUID(), amount: 301, currency: 'NGN', serviceFee: 600 }))
        .rejects.toMatchObject({ code: 'REDEMPTION_CAP' });
      await client.query('ROLLBACK');

      const requestId = crypto.randomUUID();
      await client.query('BEGIN');
      expect(await engine.redeemCredits(client, { userId: id, requestId, amount: 300, currency: 'NGN', serviceFee: 600 })).toBe(300);
      expect(await engine.redeemCredits(client, { userId: id, requestId, amount: 300, currency: 'NGN', serviceFee: 600 })).toBe(300);
      await client.query('COMMIT');
      expect(await engine.getCreditBalance(DB, id, 'NGN')).toBe(1700);

      await client.query('BEGIN');
      expect(await engine.reverseRedemption(client, { requestId })).toBe(300);
      expect(await engine.reverseRedemption(client, { requestId })).toBe(0);
      await client.query('COMMIT');
      expect(await engine.getCreditBalance(DB, id, 'NGN')).toBe(2000);
    } finally {
      client.release();
    }
  });

  it('expires credit and returns the unused budget', async () => {
    const id = await user();
    await engine.onKycApproved(id);
    await q(`UPDATE public.reward_credit_entries SET expires_at = now() - interval '1 day'`);
    expect(await engine.expireCredits()).toBe(1);
    expect(await engine.getCreditBalance(DB, id, 'NGN')).toBe(0);
    const [b] = await q(`SELECT amount, status FROM public.campaign_reservations`);
    expect(Number(b.amount)).toBe(0);
  });

  it('refuses to lower a budget below what is already promised', async () => {
    const c = (await q(`SELECT id FROM public.reward_campaigns`))[0];
    await engine.onKycApproved(await user());
    await expect(engine.updateCampaign(c.id, { budget_total: 1000 })).rejects.toMatchObject({ code: 'BUDGET_BELOW_COMMITTED' });
    await expect(engine.updateCampaign(c.id, { budget_total: 2000 })).resolves.toBeTruthy();
  });
});
