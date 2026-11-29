// Paying for a shipment with shipping credits and/or wallet balance, alone or
// together with Flutterwave or Stripe.
//
// Order of funds: shipping credits first (capped at the campaign's share of
// Bago's service fee), then wallet balance, then the card/processor charge.
//
// Safety rules:
//   * Credits and wallet money are taken when checkout starts, in one
//     transaction with row locks, so two parallel checkouts can never spend
//     the same money. If the processor step fails, they are returned.
//   * The traveller's payout is never reduced: escrow is always the full
//     traveller payout from the server quote. Credits only reduce Bago's fee.
//   * Wallet money is only usable in the wallet's own currency, and credits
//     only in the campaign currency (no currency arbitrage).
//   * Every step is idempotent on the checkout reference.

import crypto from 'node:crypto';
import { query, withTransaction } from '../lib/postgres/db.js';
import { isFeatureEnabled } from './featureFlags.js';
import { toCountryCode } from './countryCodes.js';
import { linkRedemptionToRequest, quoteCreditRedemption, redeemCredits, reverseRedemption } from './rewardsEngine.js';

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
// Wallet-only checkouts book straight away; card checkouts may sit on a
// payment page for a while, so their hold lasts longer.
const HOLD_MINUTES = { bago_wallet: 30, flutterwave: 360, stripe: 360 };

// Each time funds are taken for a checkout they get their own references, so
// a release followed by a re-take (late payment confirmation) stays traceable
// and a later refund returns the right money.
const creditRef = (f) => (f.hold_round ? `${f.checkout_ref}:r${f.hold_round}` : f.checkout_ref);
const walletRefundKey = (f) => `wallet-refund:${creditRef(f)}`;

// Smallest amount a processor will charge. A remainder below this is either
// covered from the wallet or the credit/wallet share is trimmed to leave it.
export const MIN_PROCESSOR_CHARGE = {
  USD: 0.5, EUR: 0.5, GBP: 0.3, CAD: 0.5, AUD: 0.5, NGN: 100, GHS: 5, KES: 50, ZAR: 10, XOF: 300, XAF: 300, UGX: 1000, TZS: 1000, RWF: 500,
};

export class FundingError extends Error {
  constructor(message, code, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function newCheckoutRef() {
  return `BAGO-CHK-${Date.now()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

/**
 * Pure split of a total into credit / wallet / charge.
 * creditAvailable and walletAvailable are already limited to what may be used.
 */
export function splitPayment({ total, creditAvailable = 0, walletAvailable = 0, currency }) {
  const t = round2(total);
  if (!(t > 0)) throw new FundingError('Nothing to pay.', 'BAD_TOTAL');
  let credit = round2(Math.min(Math.max(0, creditAvailable), t));
  let wallet = round2(Math.min(Math.max(0, walletAvailable), t - credit));
  let charge = round2(t - credit - wallet);
  const min = MIN_PROCESSOR_CHARGE[String(currency || '').toUpperCase()] ?? 0.5;

  if (charge > 0 && charge < min) {
    // First try to cover the small remainder from the wallet.
    const extra = round2(Math.min(charge, Math.max(0, walletAvailable) - wallet));
    if (extra >= charge) {
      wallet = round2(wallet + charge);
      charge = 0;
    } else {
      // Otherwise leave exactly the processor minimum to charge.
      let need = round2(min - charge);
      const fromWallet = round2(Math.min(wallet, need));
      wallet = round2(wallet - fromWallet);
      need = round2(need - fromWallet);
      credit = round2(Math.max(0, credit - need));
      charge = round2(t - credit - wallet);
    }
  }
  return { total: t, credit, wallet, charge };
}

async function walletFor(db, userId) {
  const r = await db.query('SELECT id, available_balance, currency FROM public.wallet_accounts WHERE user_id = $1', [userId]);
  return r.rows[0] || null;
}

async function userCountry(userId) {
  const r = await query('SELECT country FROM public.profiles WHERE id = $1', [userId]);
  return toCountryCode(r.rows[0]?.country);
}

/**
 * What this sender could use for a quote. Read-only: nothing is held.
 * `quote` is the server checkout preview (totalAmount, platformFee, senderCurrency).
 */
export async function getFundingOptions({ userId, quote, useCredits = true, useWallet = true, walletLimit = null }) {
  // walletLimit: the most the sender chose to take from their wallet (null = as much as needed).
  const limit = walletLimit == null || walletLimit === '' ? null : Number(walletLimit);
  if (limit != null && !(Number.isFinite(limit) && limit >= 0)) {
    throw new FundingError('Enter a wallet amount of zero or more.', 'BAD_WALLET_AMOUNT');
  }
  const currency = String(quote.senderCurrency || quote.currency || '').toUpperCase();
  const country = await userCountry(userId);

  // Balances are always reported so the pay screen can show what is
  // available; only what the sender switched on goes into the split.
  const credit = await quoteCreditRedemption({ userId, serviceFee: Number(quote.platformFee || 0), currency });

  let walletUsable = 0;
  let walletBalance = 0;
  let walletReason = 'disabled';
  if (await isFeatureEnabled('wallet_checkout', { country })) {
    const w = await walletFor({ query }, userId);
    walletBalance = round2(w?.available_balance);
    if (!w) walletReason = 'no_wallet';
    else if (String(w.currency || '').toUpperCase() !== currency) walletReason = 'currency_mismatch';
    else { walletUsable = limit == null ? walletBalance : round2(Math.min(walletBalance, limit)); walletReason = null; }
  }

  const split = splitPayment({
    total: Number(quote.totalAmount),
    creditAvailable: useCredits ? credit.amount : 0,
    walletAvailable: useWallet ? walletUsable : 0,
    currency,
  });
  return {
    currency,
    ...split,
    creditDetails: { balance: credit.balance || 0, maxUsable: credit.amount || 0, cap: credit.cap ?? null, reason: credit.reason || null },
    walletDetails: { balance: walletBalance, usable: walletUsable, limit, reason: walletReason },
  };
}

/**
 * Takes the credits and wallet money for a checkout and records the funding.
 * Returns the funding row. Throws if anything changed since the options were
 * shown (balance spent elsewhere, etc.), in which case nothing is taken.
 */
export async function holdCheckoutFunding({
  userId, quote, tripId, packageId, travelerId, provider, checkoutRef = newCheckoutRef(),
  providerReference = null, useCredits = true, useWallet = true, walletLimit = null,
}) {
  const options = await getFundingOptions({ userId, quote, useCredits, useWallet, walletLimit });
  const finalProvider = options.charge > 0 ? provider : 'bago_wallet';
  if (options.charge > 0 && !['flutterwave', 'stripe'].includes(provider)) {
    throw new FundingError('Your credits and wallet do not cover this shipment. Choose a card payment.', 'CHARGE_REQUIRED');
  }

  return withTransaction(async (client) => {
    const existing = await client.query('SELECT * FROM public.checkout_fundings WHERE checkout_ref = $1', [checkoutRef]);
    if (existing.rows[0]) return existing.rows[0];

    if (options.credit > 0) {
      await redeemCredits(client, {
        userId, checkoutRef, amount: options.credit, currency: options.currency,
        serviceFee: Number(quote.platformFee || 0), maxShare: options.creditDetails.cap && Number(quote.platformFee) > 0
          ? options.creditDetails.cap / Number(quote.platformFee) : 0.5,
      });
    }

    let walletTxId = null;
    if (options.wallet > 0) {
      const w = await client.query(
        'SELECT id, available_balance, currency FROM public.wallet_accounts WHERE user_id = $1 FOR UPDATE',
        [userId],
      );
      const wallet = w.rows[0];
      if (!wallet || String(wallet.currency).toUpperCase() !== options.currency) {
        throw new FundingError('Your wallet currency does not match this checkout.', 'WALLET_CURRENCY');
      }
      if (Number(wallet.available_balance) + 1e-9 < options.wallet) {
        throw new FundingError('Your wallet balance changed. Refresh checkout and try again.', 'WALLET_BALANCE_CHANGED', 409);
      }
      await client.query(
        'UPDATE public.wallet_accounts SET available_balance = available_balance - $2, updated_at = now() WHERE id = $1',
        [wallet.id, options.wallet],
      );
      const tx = await client.query(
        `INSERT INTO public.wallet_transactions (wallet_id, user_id, trip_id, type, amount, currency, status, description, metadata)
         VALUES ($1, $2, $3, 'shipment_payment', $4, $5, 'completed', 'Shipment payment from wallet', $6) RETURNING id`,
        [wallet.id, userId, tripId, options.wallet, options.currency, { checkoutRef, packageId, travelerId }],
      );
      walletTxId = tx.rows[0].id;
    }

    const inserted = await client.query(
      `INSERT INTO public.checkout_fundings
         (checkout_ref, user_id, trip_id, package_id, traveler_id, currency, total_amount, credit_amount, wallet_amount,
          charge_amount, provider, provider_reference, quote, wallet_transaction_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now() + make_interval(mins => $15))
       RETURNING *`,
      [checkoutRef, userId, tripId, packageId, travelerId, options.currency, options.total, options.credit, options.wallet,
        options.charge, finalProvider, finalProvider === 'bago_wallet' ? checkoutRef : providerReference, quote, walletTxId, HOLD_MINUTES[finalProvider]],
    );
    return inserted.rows[0];
  });
}

export async function attachProviderReference(fundingId, providerReference) {
  await query(
    `UPDATE public.checkout_fundings SET provider_reference = $2, updated_at = now()
     WHERE id = $1 AND provider_reference IS NULL`,
    [fundingId, providerReference],
  );
}

/** Returns held credits and wallet money. Idempotent. */
async function returnFunds(client, funding, { status, note }) {
  if (Number(funding.credit_amount) > 0) {
    await reverseRedemption(client, { checkoutRef: creditRef(funding) });
  }
  if (Number(funding.wallet_amount) > 0) {
    const refundKey = walletRefundKey(funding);
    const already = await client.query(
      `SELECT 1 FROM public.wallet_transactions WHERE user_id = $1 AND metadata->>'refundKey' = $2 LIMIT 1`,
      [funding.user_id, refundKey],
    );
    if (!already.rows[0]) {
      const w = await client.query('SELECT id FROM public.wallet_accounts WHERE user_id = $1 FOR UPDATE', [funding.user_id]);
      if (w.rows[0]) {
        await client.query(
          'UPDATE public.wallet_accounts SET available_balance = available_balance + $2, updated_at = now() WHERE id = $1',
          [w.rows[0].id, funding.wallet_amount],
        );
        await client.query(
          `INSERT INTO public.wallet_transactions (wallet_id, user_id, request_id, trip_id, type, amount, currency, status, description, metadata)
           VALUES ($1, $2, $3, $4, 'refund', $5, $6, 'completed', $7, $8)`,
          [w.rows[0].id, funding.user_id, funding.request_id, funding.trip_id, funding.wallet_amount, funding.currency,
            status === 'refunded' ? 'Shipment refund to wallet' : 'Checkout cancelled: wallet payment returned',
            { refundKey, checkoutRef: funding.checkout_ref }],
        );
      }
    }
  }
  await client.query(
    `UPDATE public.checkout_fundings SET status = $2, note = COALESCE($3, note), updated_at = now() WHERE id = $1`,
    [funding.id, status, note || null],
  );
}

/** Releases a checkout that never became a booking. */
export async function releaseCheckoutFunding(fundingId, note = 'checkout_not_completed') {
  return withTransaction(async (client) => {
    const r = await client.query('SELECT * FROM public.checkout_fundings WHERE id = $1 FOR UPDATE', [fundingId]);
    const f = r.rows[0];
    if (!f || f.status !== 'held') return false;
    await returnFunds(client, f, { status: 'released', note });
    return true;
  });
}

/**
 * Finds the funding for a payment being turned into a booking, and checks it
 * belongs to this sender and this exact trip/package/traveller.
 */
export async function findFundingForBooking({ provider, providerReference, senderId, tripId, packageId, travelerId }) {
  if (!providerReference) return null;
  const r = await query(
    `SELECT * FROM public.checkout_fundings WHERE provider = $1 AND provider_reference = $2`,
    [provider, String(providerReference)],
  );
  const f = r.rows[0];
  if (!f) return null;
  if (f.user_id !== senderId || f.trip_id !== tripId || f.package_id !== packageId || f.traveler_id !== travelerId) {
    throw new FundingError('This payment does not belong to this booking.', 'FUNDING_MISMATCH', 402);
  }
  return f;
}

/**
 * Marks the funding as used by a booking. If the hold had already been
 * released (payment confirmed very late), it is taken again; if that is no
 * longer possible the booking still stands (the sender has paid the
 * processor) and the funding is flagged for finance review.
 */
export async function consumeCheckoutFunding({ fundingId, requestId }) {
  return withTransaction(async (client) => {
    const r = await client.query('SELECT * FROM public.checkout_fundings WHERE id = $1 FOR UPDATE', [fundingId]);
    const f = r.rows[0];
    if (!f) return null;
    if (f.status === 'consumed' || f.status === 'refunded') return f;

    if (f.status === 'released') {
      const next = { ...f, hold_round: Number(f.hold_round || 0) + 1 };
      try {
        await client.query('SAVEPOINT retake');
        if (Number(f.credit_amount) > 0) {
          await redeemCredits(client, {
            userId: f.user_id, checkoutRef: creditRef(next), amount: f.credit_amount, currency: f.currency,
            serviceFee: Number(f.quote?.platformFee || 0), maxShare: 1,
          });
        }
        if (Number(f.wallet_amount) > 0) {
          const w = await client.query('SELECT id, available_balance FROM public.wallet_accounts WHERE user_id = $1 FOR UPDATE', [f.user_id]);
          if (!w.rows[0] || Number(w.rows[0].available_balance) + 1e-9 < Number(f.wallet_amount)) {
            throw new FundingError('Wallet no longer covers this booking.', 'RETAKE_FAILED');
          }
          await client.query('UPDATE public.wallet_accounts SET available_balance = available_balance - $2, updated_at = now() WHERE id = $1', [w.rows[0].id, f.wallet_amount]);
          const tx = await client.query(
            `INSERT INTO public.wallet_transactions (wallet_id, user_id, request_id, trip_id, type, amount, currency, status, description, metadata)
             VALUES ($1, $2, $3, $4, 'shipment_payment', $5, $6, 'completed', 'Shipment payment from wallet', $7) RETURNING id`,
            [w.rows[0].id, f.user_id, requestId, f.trip_id, f.wallet_amount, f.currency, { checkoutRef: f.checkout_ref, round: next.hold_round }],
          );
          next.wallet_transaction_id = tx.rows[0].id;
        }
        await client.query('RELEASE SAVEPOINT retake');
        await client.query(
          'UPDATE public.checkout_fundings SET hold_round = $2, wallet_transaction_id = $3 WHERE id = $1',
          [f.id, next.hold_round, next.wallet_transaction_id || null],
        );
        Object.assign(f, next);
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT retake');
        await client.query(
          `UPDATE public.checkout_fundings SET status = 'needs_review', request_id = $2,
             note = $3, updated_at = now() WHERE id = $1`,
          [f.id, requestId, `Payment confirmed after the hold was released; could not retake funds: ${error.message}`],
        );
        return { ...f, status: 'needs_review' };
      }
    }

    await client.query(
      `UPDATE public.checkout_fundings SET status = 'consumed', request_id = $2, updated_at = now() WHERE id = $1`,
      [f.id, requestId],
    );
    if (Number(f.credit_amount) > 0) await linkRedemptionToRequest(client, { checkoutRef: creditRef(f), requestId });
    if (f.wallet_transaction_id) {
      await client.query('UPDATE public.wallet_transactions SET request_id = $2 WHERE id = $1 AND request_id IS NULL', [f.wallet_transaction_id, requestId]);
    }
    await client.query(
      `UPDATE public.shipment_requests
       SET reward_credit_applied = $2, wallet_amount_applied = $3,
           payment_info = COALESCE(payment_info, '{}'::jsonb) || jsonb_build_object('funding', $4::jsonb),
           updated_at = now()
       WHERE id = $1`,
      [requestId, f.credit_amount, f.wallet_amount, {
        checkoutRef: f.checkout_ref, total: Number(f.total_amount), credit: Number(f.credit_amount),
        wallet: Number(f.wallet_amount), charged: Number(f.charge_amount), currency: f.currency,
      }],
    );
    return { ...f, status: 'consumed', request_id: requestId };
  });
}

/** Called inside the refund transaction: gives back the wallet and credit parts. */
export async function returnFundingForRefund(client, requestId) {
  const r = await client.query(
    `SELECT * FROM public.checkout_fundings WHERE request_id = $1 AND status IN ('consumed','needs_review') FOR UPDATE`,
    [requestId],
  );
  const f = r.rows[0];
  if (!f) return null;
  await returnFunds(client, f, { status: 'refunded', note: 'booking_refunded' });
  return { credit: Number(f.credit_amount), wallet: Number(f.wallet_amount), currency: f.currency };
}

/**
 * Cron: returns funds for checkouts that were never paid. A hold is only
 * released when the processor payment is known not to have succeeded, so a
 * slow-but-successful payment never loses its funding.
 */
export async function releaseExpiredFundings({ isProcessorPaid = async () => false } = {}) {
  const due = await query(
    `SELECT id, provider, provider_reference FROM public.checkout_fundings
     WHERE status = 'held' AND expires_at < now() ORDER BY expires_at LIMIT 200`,
  );
  let released = 0;
  for (const f of due.rows) {
    if (f.provider !== 'bago_wallet' && f.provider_reference) {
      const paid = await isProcessorPaid(f).catch(() => true); // unsure -> keep holding
      if (paid) continue;
    }
    if (await releaseCheckoutFunding(f.id, 'checkout_expired')) released += 1;
  }
  return released;
}

/**
 * Whether the processor payment behind a funding hold went through (or might
 * still). Used by the expiry job: when in doubt, keep holding.
 */
export async function isProcessorPaid(funding, { stripe = null } = {}) {
  if (funding.provider === 'flutterwave') {
    const r = await query(
      `SELECT 1 FROM public.payments WHERE provider = 'flutterwave' AND provider_reference = $1 AND status IN ('verified','paid_escrow')
       UNION ALL
       SELECT 1 FROM public.payment_events WHERE provider = 'flutterwave' AND provider_reference = $1 AND event_type = 'charge.completed'
       LIMIT 1`,
      [funding.provider_reference],
    );
    return Boolean(r.rows[0]);
  }
  if (funding.provider === 'stripe') {
    if (!stripe) return true;
    const intent = await stripe.paymentIntents.retrieve(funding.provider_reference);
    return !['requires_payment_method', 'canceled'].includes(intent.status);
  }
  return false;
}
