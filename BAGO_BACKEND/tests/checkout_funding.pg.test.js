// Checkout funding (credits + wallet + processor) against Postgres.
// Runs only with BAGO_TEST_PG_URL (see rewards_engine.pg.test.js).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

const PG_URL = process.env.BAGO_TEST_PG_URL;
const pool = PG_URL ? new pg.Pool({ connectionString: PG_URL, max: 20 }) : null;

vi.mock('../lib/postgres/db.js', () => ({
  query: (text, params) => pool.query(text, params),
  queryOne: async (text, params) => (await pool.query(text, params)).rows[0] ?? null,
  withTransaction: async (work) => {
    const client = await pool.connect();
    try { await client.query('BEGIN'); const out = await work(client); await client.query('COMMIT'); return out; }
    catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  },
}));
vi.mock('../services/currencyConverter.js', () => ({ convertCurrency: async (a) => a }));

const funding = await import('../services/checkoutFunding.js');
const engine = await import('../services/rewardsEngine.js');
const flags = await import('../services/featureFlags.js');

const d = PG_URL ? describe : describe.skip;
afterAll(async () => { await pool?.end(); });
const q = async (t, p) => (await pool.query(t, p)).rows;

// Brief example: partner price 3,000, Bago fee 20% = 600, total 3,600.
const QUOTE = { senderCurrency: 'NGN', totalAmount: 3600, platformFee: 600, travelerPayout: 3000, convertedTravelerPayout: 3000 };
let ids;

async function setup({ wallet = 0, welcome = true, walletCurrency = 'NGN' } = {}) {
  // Residence (payment) currency NGN, as every Nigerian account has.
  const [s] = await q(`INSERT INTO public.profiles (first_name, country, kyc_status, preferred_currency, email) VALUES ('Ada', 'Nigeria', 'approved', 'NGN', 'ada@example.test') RETURNING id`);
  const [t] = await q(`INSERT INTO public.profiles (first_name, country, kyc_status) VALUES ('Tunde', 'Nigeria', 'approved') RETURNING id`);
  await q(`INSERT INTO public.wallet_accounts (user_id, currency, available_balance) VALUES ($1, $2, $3), ($4, 'NGN', 0)`, [s.id, walletCurrency, wallet, t.id]);
  if (welcome) await engine.onKycApproved(s.id);
  ids = { sender: s.id, traveler: t.id, trip: crypto.randomUUID(), pkg: crypto.randomUUID() };
  return ids;
}

const hold = (extra = {}) => funding.holdCheckoutFunding({
  userId: ids.sender, quote: QUOTE, tripId: ids.trip, packageId: ids.pkg, travelerId: ids.traveler, provider: 'flutterwave', ...extra,
});
const walletBalance = async () => Number((await q(`SELECT available_balance FROM public.wallet_accounts WHERE user_id = $1`, [ids.sender]))[0].available_balance);
const creditBalance = () => engine.getCreditBalance({ query: (t, p) => pool.query(t, p) }, ids.sender, 'NGN');

d('checkout funding (Postgres)', () => {
  beforeEach(async () => {
    await q(`TRUNCATE public.checkout_fundings, public.referral_milestone_rewards, public.reward_credit_entries, public.campaign_reservations,
             public.reward_campaigns, public.wallet_transactions, public.wallet_accounts, public.profiles CASCADE`);
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key IN ('rewards_v2', 'wallet_checkout') AND country_code = '*'`);
    flags.__resetFeatureFlagCache();
    await q(`INSERT INTO public.reward_campaigns (name, country_code, currency, status, budget_total, welcome_credit, max_redemption_fee_share)
             VALUES ('NG', 'NG', 'NGN', 'active', 1000000, 2000, 0.5)`);
  });

  it('credit pays at most half the fee; wallet and card cover the rest', async () => {
    await setup({ wallet: 1000 });
    const options = await funding.getFundingOptions({ userId: ids.sender, quote: QUOTE });
    expect(options).toMatchObject({ total: 3600, credit: 300, wallet: 1000, charge: 2300 });

    const f = await hold();
    expect(f).toMatchObject({ provider: 'flutterwave', status: 'held' });
    expect(Number(f.charge_amount)).toBe(2300);
    expect(await walletBalance()).toBe(0);
    expect(await creditBalance()).toBe(1700);
  });

  it('credits plus wallet can pay the whole shipment with no card', async () => {
    await setup({ wallet: 5000 });
    const f = await hold();
    expect(f.provider).toBe('bago_wallet');
    expect(f.provider_reference).toBe(f.checkout_ref);
    expect([Number(f.credit_amount), Number(f.wallet_amount), Number(f.charge_amount)]).toEqual([300, 3300, 0]);
    expect(await walletBalance()).toBe(1700);
  });

  it('respects the sender switching credits or wallet off', async () => {
    await setup({ wallet: 5000 });
    expect(await funding.getFundingOptions({ userId: ids.sender, quote: QUOTE, useCredits: false, useWallet: false }))
      .toMatchObject({ credit: 0, wallet: 0, charge: 3600 });
  });

  it('never uses a wallet in another currency', async () => {
    await setup({ wallet: 5000, walletCurrency: 'GBP' });
    const o = await funding.getFundingOptions({ userId: ids.sender, quote: QUOTE });
    expect(o).toMatchObject({ wallet: 0, charge: 3300 });
    expect(o.walletDetails.reason).toBe('currency_mismatch');
  });

  it('parallel checkouts can never spend the same wallet money twice', async () => {
    await setup({ wallet: 3300, welcome: false });
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => hold({ checkoutRef: `PAR-${i}` })));
    const held = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason.code);
    // A checkout either takes the wallet money, or (having seen it spent) charges the card in full,
    // or is refused because the balance changed under it. Never more than the balance in total.
    const walletUsed = held.reduce((sum, f) => sum + Number(f.wallet_amount), 0);
    expect(walletUsed).toBe(3300);
    expect(held.filter((f) => Number(f.wallet_amount) > 0)).toHaveLength(1);
    expect(failed.every((c) => c === 'WALLET_BALANCE_CHANGED')).toBe(true);
    expect(await walletBalance()).toBe(0);
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM public.wallet_transactions WHERE type = 'shipment_payment'`);
    expect(n).toBe(1);
  });

  it('returns everything when an unpaid checkout expires, once', async () => {
    await setup({ wallet: 1000 });
    const f = await hold({ providerReference: 'BAGO-PAY-EXP' });
    await q(`UPDATE public.checkout_fundings SET expires_at = now() - interval '1 minute'`);
    // Processor says paid -> keep holding.
    expect(await funding.releaseExpiredFundings({ isProcessorPaid: async () => true })).toBe(0);
    expect(await funding.releaseExpiredFundings({ isProcessorPaid: async () => false })).toBe(1);
    expect(await funding.releaseExpiredFundings()).toBe(0);
    expect(await funding.releaseCheckoutFunding(f.id)).toBe(false);
    expect(await walletBalance()).toBe(1000);
    expect(await creditBalance()).toBe(2000);
  });

  it('consumes into a booking, then a refund returns wallet and credit exactly once', async () => {
    await setup({ wallet: 1000 });
    const f = await hold({ providerReference: 'BAGO-PAY-1' });
    const [req] = await q(`INSERT INTO public.shipment_requests (sender_id, traveler_id, status, amount, currency) VALUES ($1, $2, 'pending', 3600, 'NGN') RETURNING id`, [ids.sender, ids.traveler]);
    await q(`ALTER TABLE public.shipment_requests ADD COLUMN IF NOT EXISTS payment_info jsonb`);

    const found = await funding.findFundingForBooking({ provider: 'flutterwave', providerReference: 'BAGO-PAY-1', senderId: ids.sender, tripId: ids.trip, packageId: ids.pkg, travelerId: ids.traveler });
    expect(found.id).toBe(f.id);
    await expect(funding.findFundingForBooking({ provider: 'flutterwave', providerReference: 'BAGO-PAY-1', senderId: ids.traveler, tripId: ids.trip, packageId: ids.pkg, travelerId: ids.traveler }))
      .rejects.toMatchObject({ code: 'FUNDING_MISMATCH' });

    await funding.consumeCheckoutFunding({ fundingId: f.id, requestId: req.id });
    await funding.consumeCheckoutFunding({ fundingId: f.id, requestId: req.id });
    const [sr] = await q(`SELECT reward_credit_applied, wallet_amount_applied, payment_info FROM public.shipment_requests WHERE id = $1`, [req.id]);
    expect([Number(sr.reward_credit_applied), Number(sr.wallet_amount_applied)]).toEqual([300, 1000]);
    expect(sr.payment_info.funding).toMatchObject({ total: 3600, credit: 300, wallet: 1000, charged: 2300 });

    for (let i = 0; i < 2; i += 1) {
      const client = await pool.connect();
      await client.query('BEGIN');
      await funding.returnFundingForRefund(client, req.id);
      await client.query('COMMIT');
      client.release();
    }
    expect(await walletBalance()).toBe(1000);
    expect(await creditBalance()).toBe(2000);
    const summary = await engine.getRewardsSummary(ids.sender);
    expect(summary.credits[0].redeemed).toBe(0);
  });

  it('a payment confirmed after the hold was released takes the funds again', async () => {
    await setup({ wallet: 1000 });
    const f = await hold({ providerReference: 'LATE-1' });
    await funding.releaseCheckoutFunding(f.id);
    const [req] = await q(`INSERT INTO public.shipment_requests (sender_id, traveler_id, status, amount, currency) VALUES ($1, $2, 'pending', 3600, 'NGN') RETURNING id`, [ids.sender, ids.traveler]);
    const consumed = await funding.consumeCheckoutFunding({ fundingId: f.id, requestId: req.id });
    expect(consumed.status).toBe('consumed');
    expect(await walletBalance()).toBe(0);
    expect(await creditBalance()).toBe(1700);

    // And a later refund gives back this second take.
    const client = await pool.connect();
    await client.query('BEGIN');
    await funding.returnFundingForRefund(client, req.id);
    await client.query('COMMIT');
    client.release();
    expect(await walletBalance()).toBe(1000);
    expect(await creditBalance()).toBe(2000);
  });

  it('flags for review when a late payment can no longer be covered', async () => {
    await setup({ wallet: 1000 });
    const f = await hold({ providerReference: 'LATE-2' });
    await funding.releaseCheckoutFunding(f.id);
    await q(`UPDATE public.wallet_accounts SET available_balance = 0 WHERE user_id = $1`, [ids.sender]); // spent meanwhile
    const [req] = await q(`INSERT INTO public.shipment_requests (sender_id, traveler_id, status, amount, currency) VALUES ($1, $2, 'pending', 3600, 'NGN') RETURNING id`, [ids.sender, ids.traveler]);
    const consumed = await funding.consumeCheckoutFunding({ fundingId: f.id, requestId: req.id });
    expect(consumed.status).toBe('needs_review');
    expect(await creditBalance()).toBe(2000); // partial retake rolled back
  });
});

describe('payment split (pure)', () => {
  it('leaves at least the processor minimum, or covers it from the wallet', () => {
    // 3,600 total, 300 credit, wallet 3,250 -> 50 left, below NGN 100 minimum.
    expect(funding.splitPayment({ total: 3600, creditAvailable: 300, walletAvailable: 3250, currency: 'NGN' }))
      .toEqual({ total: 3600, credit: 300, wallet: 3200, charge: 100 });
    // Wallet can cover the small remainder outright.
    expect(funding.splitPayment({ total: 3600, creditAvailable: 300, walletAvailable: 3400, currency: 'NGN' }))
      .toEqual({ total: 3600, credit: 300, wallet: 3300, charge: 0 });
    // Credit only, remainder 0.2 USD below the 0.50 minimum.
    expect(funding.splitPayment({ total: 10, creditAvailable: 9.8, walletAvailable: 0, currency: 'USD' }))
      .toEqual({ total: 10, credit: 9.5, wallet: 0, charge: 0.5 });
  });
});

d('choosing how much of the wallet to use (Postgres)', () => {
  it('uses only the amount the sender picked, and never more than the balance', async () => {
    await q(`TRUNCATE public.checkout_fundings, public.reward_credit_entries, public.campaign_reservations, public.reward_campaigns,
             public.wallet_transactions, public.wallet_accounts, public.profiles CASCADE`);
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key IN ('rewards_v2', 'wallet_checkout') AND country_code = '*'`);
    flags.__resetFeatureFlagCache();
    await setup({ wallet: 5000, welcome: false });
    expect(await funding.getFundingOptions({ userId: ids.sender, quote: QUOTE, walletLimit: 1200 }))
      .toMatchObject({ wallet: 1200, charge: 2400 });
    expect(await funding.getFundingOptions({ userId: ids.sender, quote: QUOTE, walletLimit: 99999 }))
      .toMatchObject({ wallet: 3600, charge: 0 });
    await expect(funding.getFundingOptions({ userId: ids.sender, quote: QUOTE, walletLimit: -5 }))
      .rejects.toMatchObject({ code: 'BAD_WALLET_AMOUNT' });
    const f = await hold({ walletLimit: 1200 });
    expect(Number(f.wallet_amount)).toBe(1200);
    expect(await walletBalance()).toBe(3800);
  });
});
