import { refundPaidShipmentRequest } from '../services/shipmentRefundService.js';
import { attachProviderReference, holdCheckoutFunding, releaseCheckoutFunding } from '../services/checkoutFunding.js';
import { buildAdditionalWeightQuote } from '../services/additionalWeightQuote.js';
import crypto from 'crypto';
import { checkTermsAccepted } from './SenderOnboardingController.js';
import { completeStripeBooking } from '../services/stripeBookingCompletion.js';
import { buildShipmentCheckoutPreview } from './CurrencyController.js';
import { encodeStripeQuote, verifyStripeBookingIntent } from '../services/stripeCheckoutRules.js';
import { acceptQuotedAmount } from '../services/checkoutPriceDrift.js';
import { tripBookingProblem } from '../services/tripBookability.js';
import Stripe from 'stripe';

import { query, queryOne, withTransaction } from '../lib/postgres/db.js';
import { getShipmentRequestById, rememberPackageCheckout } from '../lib/postgres/shipping.js';
import { resend } from '../services/resendClient.js';
import { getClientIP, getLocationFromIP } from '../services/ipGeolocation.js';
import { sendWithdrawalProcessedEmail, sendWithdrawalSubmittedEmail } from '../services/emailNotifications.js';
import { assertNoActiveWithdrawal } from '../services/withdrawalSafety.js';

// Created lazily: the Stripe SDK throws on an empty key, and this module is
// imported at server boot even when Stripe is not configured.
let stripe = null;
const PLATFORM_FEE_PERCENT = Number(process.env.STRIPE_PLATFORM_FEE_PERCENT || 10) / 100;

function requireStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    const error = new Error('Secure payments are not configured.');
    error.statusCode = 503;
    throw error;
  }
  if (!stripe) stripe = new Stripe(process.env.STRIPE_SECRET_KEY.trim());
  return stripe;
}

function requirePhoneForCardCheckout() {
  return String(process.env.REQUIRE_PHONE_FOR_CARD_CHECKOUT || '').trim().toLowerCase() === 'true';
}

function userIdFromReq(req) {
  return req.user?.id || req.user?._id || req.userId;
}

function appUrl() {
  return process.env.API_PUBLIC_URL || process.env.BACKEND_URL || process.env.RENDER_EXTERNAL_URL || 'https://neringa.onrender.com';
}

function connectReturnUrl(profile) {
  return `${appUrl()}/api/payouts/connect/return?userId=${encodeURIComponent(profile.id)}`;
}

function renderConnectIncompletePage({ profile, message }) {
  const refreshUrl = `${appUrl()}/api/payouts/connect/refresh?userId=${encodeURIComponent(profile.id)}`;
  const safeMessage = String(message || 'Stripe still needs a few details before payouts can be enabled.')
    .replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[char]);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Bago payout setup</title>
    <style>
      body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f7f7fb;color:#111827}
      main{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px}
      section{max-width:440px;background:#fff;border:1px solid #e5e7eb;border-radius:24px;padding:28px;box-shadow:0 18px 60px rgba(17,24,39,.08)}
      h1{font-size:24px;line-height:1.2;margin:0 0 12px}
      p{font-size:16px;line-height:1.5;color:#4b5563;margin:0 0 20px}
      a{display:block;text-align:center;text-decoration:none;background:#5b45ff;color:#fff;border-radius:16px;padding:15px 18px;font-weight:800}
      small{display:block;color:#6b7280;line-height:1.4;margin-top:16px}
    </style>
  </head>
  <body>
    <main>
      <section>
        <h1>Finish your payout setup</h1>
        <p>${safeMessage}</p>
        <a href="${refreshUrl}">Continue Stripe Express setup</a>
        <small>You will return to Bago only after Stripe confirms your terms, identity details, and bank account are complete.</small>
      </section>
    </main>
  </body>
</html>`;
}

function normalizeCurrency(value, fallback = 'USD') {
  return String(value || fallback).trim().toLowerCase();
}

function toMinorAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
}

function compactObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.entries(value).reduce((acc, [key, entry]) => {
    if (entry === undefined || entry === null || entry === '') return acc;
    const compacted = compactObject(entry);
    if (compacted && typeof compacted === 'object' && !Array.isArray(compacted) && !Object.keys(compacted).length) {
      return acc;
    }
    acc[key] = compacted;
    return acc;
  }, {});
}

function countryCodeForStripe(country) {
  const value = String(country || '').trim();
  if (/^[a-z]{2}$/i.test(value)) return value.toUpperCase();
  const normalized = value.toLowerCase();
  const countries = {
    'united states': 'US',
    usa: 'US',
    'united states of america': 'US',
    'united kingdom': 'GB',
    uk: 'GB',
    england: 'GB',
    scotland: 'GB',
    wales: 'GB',
    spain: 'ES',
    france: 'FR',
    germany: 'DE',
    italy: 'IT',
    portugal: 'PT',
    ireland: 'IE',
    netherlands: 'NL',
    belgium: 'BE',
    austria: 'AT',
    canada: 'CA',
    australia: 'AU',
    nigeria: 'NG',
    ghana: 'GH',
    kenya: 'KE',
    'south africa': 'ZA',
  };
  return countries[normalized] || undefined;
}

function stripeDobFromProfile(profile) {
  const raw = profile.verified_date_of_birth || profile.date_of_birth;
  if (!raw) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return {
    day: parsed.getUTCDate(),
    month: parsed.getUTCMonth() + 1,
    year: parsed.getUTCFullYear(),
  };
}

function stripeConnectAccountPayload(profile) {
  const country = countryCodeForStripe(profile.country);
  const firstName = profile.verified_first_name || profile.first_name;
  const lastName = profile.verified_last_name || profile.last_name;

  return compactObject({
    type: 'express',
    email: profile.email,
    country,
    business_type: 'individual',
    individual: {
      first_name: firstName,
      last_name: lastName,
      phone: profile.phone,
      email: profile.email,
      dob: stripeDobFromProfile(profile),
    },
    business_profile: {
      name: 'Bago Traveler Payouts',
      product_description: 'Peer-to-peer package delivery payouts for completed shipments.',
      url: process.env.APP_URL || process.env.FRONTEND_URL || undefined,
    },
    capabilities: { transfers: { requested: true } },
    settings: { payouts: { schedule: { interval: 'manual' } } },
    metadata: { userId: profile.id },
  });
}

function requirePayoutProfileBasics(profile) {
  const email = String(profile?.email || '').trim();
  if (!email || !email.includes('@')) {
    const error = new Error('Add a valid email to your Bago profile before setting up payouts.');
    error.statusCode = 400;
    throw error;
  }
}

function stripeConnectAccountUpdatePayload(profile) {
  return compactObject({
    business_profile: {
      name: 'Bago Traveler Payouts',
      product_description: 'Peer-to-peer package delivery payouts for completed shipments.',
      url: process.env.APP_URL || process.env.FRONTEND_URL || undefined,
    },
    settings: { payouts: { schedule: { interval: 'manual' } } },
    metadata: { userId: profile.id },
  });
}

function stripeAccountLinkType(account) {
  const due = [
    ...(account?.requirements?.currently_due || []),
    ...(account?.future_requirements?.currently_due || []),
  ];
  if (!account?.details_submitted || due.length > 0) return 'account_onboarding';
  return 'account_onboarding';
}

async function createStripeConnectAccountLink({ client, accountId, profile, type }) {
  const params = {
    account: accountId,
    refresh_url: `${appUrl()}/api/payouts/connect/refresh?userId=${encodeURIComponent(profile.id)}`,
    return_url: connectReturnUrl(profile),
    type,
  };
  if (type === 'account_onboarding') {
    params.collection_options = {
      fields: 'eventually_due',
      future_requirements: 'include',
    };
  }
  return client.accountLinks.create(params);
}

async function syncStripeConnectAccountState(account) {
  const complete = Boolean(account.details_submitted && account.payouts_enabled);
  await query(
    `
      update public.profiles
      set stripe_onboarding_complete = $2,
          stripe_onboarding_status = $3,
          stripe_charges_enabled = $4,
          stripe_payouts_enabled = $5,
          payout_provider = 'stripe',
          payout_method = 'stripe_connect',
          payout_method_status = $6,
          payout_status = $6,
          updated_at = timezone('utc', now())
      where stripe_connect_account_id = $1
    `,
    [
      account.id,
      complete,
      complete ? 'complete' : 'incomplete',
      Boolean(account.charges_enabled),
      Boolean(account.payouts_enabled),
      complete ? 'active' : 'incomplete',
    ],
  );
  return complete;
}

function buildPaymentMethodEligibility({ countryCode, currency, captureMethod = 'automatic' }) {
  const country = String(countryCode || '').trim().toUpperCase();
  const normalizedCurrency = normalizeCurrency(currency || 'USD');
  const isEur = normalizedCurrency === 'eur';
  const isManualCapture = captureMethod === 'manual';

  return {
    countryCode: country || null,
    currency: normalizedCurrency.toUpperCase(),
    captureMethod,
    methods: [
      {
        id: 'card',
        label: 'Card',
        available: true,
      },
      {
        id: 'apple_pay',
        label: 'Apple Pay',
        available: true,
        note: 'Shown only on eligible Apple Pay devices and browsers.',
      },
    ],
  };
}

export async function getStripePaymentMethods(req, res) {
  try {
    const ip = getClientIP(req);
    const location = await getLocationFromIP(ip).catch(() => null);
    const countryCode = req.query?.countryCode || location?.countryCode || location?.country || '';
    const currency = req.query?.currency || location?.currency || 'USD';
    const captureMethod = req.query?.captureMethod === 'manual' ? 'manual' : 'automatic';

    return res.json({
      success: true,
      ip,
      location,
      ...buildPaymentMethodEligibility({ countryCode, currency, captureMethod }),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

function hashOtp(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function otpMatches(storedHash, value) {
  const calculated = hashOtp(value);
  if (!storedHash || storedHash.length !== calculated.length) return false;
  return crypto.timingSafeEqual(Buffer.from(storedHash), Buffer.from(calculated));
}

async function ensureStripeInfrastructure() {
  await query(`
    alter table public.profiles
      add column if not exists stripe_customer_id text,
      add column if not exists default_payment_method_id text,
      add column if not exists stripe_connect_account_id text,
      add column if not exists stripe_onboarding_complete boolean not null default false,
      add column if not exists stripe_onboarding_status text,
      add column if not exists stripe_charges_enabled boolean not null default false,
      add column if not exists stripe_payouts_enabled boolean not null default false,
      add column if not exists payout_otp_hash text,
      add column if not exists payout_otp_expires_at timestamptz
  `);

  await query(`
    alter table public.shipment_requests
      add column if not exists stripe_payment_intent_id text,
      add column if not exists stripe_transfer_id text,
      add column if not exists stripe_refund_id text,
      add column if not exists payment_status text not null default 'pending',
      add column if not exists platform_fee_amount integer not null default 0,
      add column if not exists traveler_payout_amount integer not null default 0,
      add column if not exists captured_at timestamptz,
      add column if not exists cancelled_at timestamptz,
      add column if not exists refunded_at timestamptz,
      add column if not exists refund_amount integer,
      add column if not exists refund_reason text
  `);

  await query(`create index if not exists shipment_requests_stripe_payment_intent_idx on public.shipment_requests (stripe_payment_intent_id)`);

  await query(`
    create table if not exists public.payments (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references public.profiles(id) on delete cascade,
      shipment_id uuid null references public.shipment_requests(id) on delete set null,
      package_id uuid null references public.packages(id) on delete set null,
      trip_id uuid null references public.trips(id) on delete set null,
      provider text not null default 'stripe',
      payment_method text,
      stripe_payment_intent_id text unique,
      stripe_charge_id text,
      amount numeric(14,2) not null default 0,
      currency text not null default 'USD',
      commission_amount numeric(14,2) not null default 0,
      traveler_amount numeric(14,2) not null default 0,
      status text not null default 'pending',
      raw_response jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default timezone('utc', now()),
      updated_at timestamptz not null default timezone('utc', now())
    )
  `);
  await query(`
    alter table public.payments
      add column if not exists id uuid default gen_random_uuid(),
      add column if not exists user_id uuid references public.profiles(id) on delete cascade,
      add column if not exists shipment_id uuid references public.shipment_requests(id) on delete set null,
      add column if not exists package_id uuid references public.packages(id) on delete set null,
      add column if not exists trip_id uuid references public.trips(id) on delete set null,
      add column if not exists provider text not null default 'stripe',
      add column if not exists payment_method text,
      add column if not exists stripe_payment_intent_id text,
      add column if not exists stripe_charge_id text,
      add column if not exists amount numeric(14,2) not null default 0,
      add column if not exists currency text not null default 'USD',
      add column if not exists commission_amount numeric(14,2) not null default 0,
      add column if not exists traveler_amount numeric(14,2) not null default 0,
      add column if not exists status text not null default 'pending',
      add column if not exists raw_response jsonb not null default '{}'::jsonb,
      add column if not exists created_at timestamptz not null default timezone('utc', now()),
      add column if not exists updated_at timestamptz not null default timezone('utc', now())
  `);
  await query(`create unique index if not exists payments_stripe_payment_intent_id_key on public.payments (stripe_payment_intent_id)`);
  await query(`create index if not exists payments_user_status_idx on public.payments (user_id, status)`);

  await query(`
    create table if not exists public.payment_events (
      id bigserial primary key,
      provider text not null,
      event_type text not null,
      provider_reference text not null,
      request_id uuid null references public.shipment_requests(id) on delete set null,
      payload jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default timezone('utc', now()),
      updated_at timestamptz not null default timezone('utc', now())
    )
  `);
  await query(`
    create unique index if not exists payment_events_provider_event_reference_key
      on public.payment_events (provider, event_type, provider_reference)
  `);
}

async function getProfile(userId) {
  await ensureStripeInfrastructure();
  return queryOne(
    `
      select p.*, wa.available_balance, wa.currency as wallet_currency
      from public.profiles p
      left join public.wallet_accounts wa on wa.user_id = p.id
      where p.id = $1
    `,
    [userId],
  );
}

async function ensureStripeCustomer(profile) {
  if (profile.stripe_customer_id) return profile.stripe_customer_id;
  const client = requireStripe();
  const customer = await client.customers.create({
    email: profile.email || undefined,
    name: [profile.first_name, profile.last_name].filter(Boolean).join(' ') || undefined,
    phone: profile.phone || undefined,
    metadata: { userId: profile.id },
  });
  await query(
    `update public.profiles set stripe_customer_id = $2, payment_gateway = 'stripe', updated_at = timezone('utc', now()) where id = $1`,
    [profile.id, customer.id],
  );
  return customer.id;
}

async function createEphemeralKey(customerId) {
  return requireStripe().ephemeralKeys.create(
    { customer: customerId },
    { apiVersion: '2024-06-20' },
  );
}

function serializeCard(pm, defaultPaymentMethodId) {
  return {
    id: pm.id,
    brand: pm.card?.brand,
    last4: pm.card?.last4,
    expMonth: pm.card?.exp_month,
    expYear: pm.card?.exp_year,
    isDefault: pm.id === defaultPaymentMethodId,
  };
}

export async function getStripePayoutStatus(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile?.stripe_connect_account_id) {
      return res.json({ success: true, status: 'not_setup' });
    }
    const client = requireStripe();
    const account = await client.accounts.retrieve(profile.stripe_connect_account_id);
    const complete = await syncStripeConnectAccountState(account);
    if (!complete) return res.json({ success: true, status: 'incomplete' });

    const balance = await client.balance.retrieve({
      stripeAccount: profile.stripe_connect_account_id,
    });

    return res.json({
      success: true,
      status: 'active',
      available: balance.available.map(({ amount, currency }) => ({ amount, currency })),
      pending: balance.pending.map(({ amount, currency }) => ({ amount, currency })),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function startStripeConnectOnboarding(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) return res.status(404).json({ success: false, message: 'User not found.' });
    requirePayoutProfileBasics(profile);

    const client = requireStripe();
    let accountId = profile.stripe_connect_account_id;
    let account;
    if (!accountId) {
      account = await client.accounts.create(stripeConnectAccountPayload(profile));
      accountId = account.id;
      await query(
        `
          update public.profiles
          set stripe_connect_account_id = $2,
              stripe_onboarding_complete = false,
              stripe_onboarding_status = 'incomplete',
              payout_provider = 'stripe',
              payout_method = 'stripe_connect',
              payout_method_status = 'incomplete',
              payment_gateway = 'stripe',
              updated_at = timezone('utc', now())
          where id = $1
        `,
        [profile.id, accountId],
      );
    } else {
      account = await client.accounts.retrieve(accountId);
      await syncStripeConnectAccountState(account);
    }

    if (account?.details_submitted && account?.payouts_enabled) {
      return res.json({
        success: true,
        status: 'active',
        message: 'Your payout account is already ready.',
      });
    }

    const accountLink = await createStripeConnectAccountLink({
      client,
      accountId,
      profile,
      type: 'account_onboarding',
    });

    return res.json({ success: true, url: accountLink.url });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Payout setup could not be started. Please try again.',
    });
  }
}

export async function createStripeConnectAccountSession(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) return res.status(404).json({ success: false, message: 'User not found.' });
    requirePayoutProfileBasics(profile);

    const client = requireStripe();
    let accountId = profile.stripe_connect_account_id;
    let account;
    if (!accountId) {
      account = await client.accounts.create(stripeConnectAccountPayload(profile));
      accountId = account.id;
      await query(
        `
          update public.profiles
          set stripe_connect_account_id = $2,
              stripe_onboarding_complete = false,
              stripe_onboarding_status = 'incomplete',
              payout_provider = 'stripe',
              payout_method = 'stripe_connect',
              payout_method_status = 'incomplete',
              payment_gateway = 'stripe',
              updated_at = timezone('utc', now())
          where id = $1
        `,
        [profile.id, accountId],
      );
    } else {
      account = await client.accounts.retrieve(accountId);
      await syncStripeConnectAccountState(account);
    }

    let accountSession;
    try {
      accountSession = await client.accountSessions.create({
        account: accountId,
        components: {
          account_onboarding: {
            enabled: true,
            features: {
              disable_stripe_user_authentication: true,
            },
          },
        },
      });
    } catch (sessionError) {
      accountSession = await client.accountSessions.create({
        account: accountId,
        components: {
          account_onboarding: {
            enabled: true,
          },
        },
      });
    }

    return res.json({
      success: true,
      accountId,
      clientSecret: accountSession.client_secret,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: 'Payout setup could not be started. Please try again.',
    });
  }
}

export async function stripeConnectReturn(req, res) {
  try {
    const profile = await getProfile(req.query.userId);
    if (!profile?.stripe_connect_account_id) {
      return res.status(404).send('Payout account not found.');
    }
    const client = requireStripe();
    const account = await client.accounts.retrieve(profile.stripe_connect_account_id);
    const complete = await syncStripeConnectAccountState(account);
    if (complete) {
      return res.redirect('bago://payouts/setup-complete?status=complete');
    }
    return res
      .status(200)
      .type('html')
      .send(renderConnectIncompletePage({
        profile,
        message: 'Your Stripe Express account is not complete yet. Please continue to accept Stripe terms, confirm your identity, and add your bank account.',
      }));
  } catch (error) {
    return res.status(error.statusCode || 500).send(error.message);
  }
}

export async function stripeConnectRefresh(req, res) {
  try {
    const profile = await getProfile(req.query.userId);
    if (!profile?.stripe_connect_account_id) return res.status(404).send('Payout account not found.');
    const client = requireStripe();
    const account = await client.accounts.retrieve(profile.stripe_connect_account_id);
    const complete = await syncStripeConnectAccountState(account);
    if (complete) {
      return res.redirect('bago://payouts/setup-complete?status=complete');
    }
    const accountLink = await createStripeConnectAccountLink({
      client,
      accountId: profile.stripe_connect_account_id,
      profile,
      type: 'account_onboarding',
    });
    return res.redirect(accountLink.url);
  } catch (error) {
    return res.status(error.statusCode || 500).send(error.message);
  }
}

export async function stripeConnectWebhook(req, res) {
  const signature = req.headers?.['stripe-signature'];
  let event;
  try {
    event = requireStripe().webhooks.constructEvent(req.rawBody || req.body, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  try {
    await ensureStripeInfrastructure();
    if (event.type === 'account.updated') {
      const account = event.data.object;
      await syncStripeConnectAccountState(account);
    }
    if (
      event.type === 'payment_intent.succeeded' ||
      event.type === 'payment_intent.payment_failed' ||
      event.type === 'payment_intent.processing'
    ) {
      // Retrieve current state so a late processing event cannot downgrade a
      // payment that has already succeeded.
      const paymentIntent = await requireStripe().paymentIntents.retrieve(event.data.object.id);
      const status =
        paymentIntent.status === 'succeeded'
          ? 'succeeded'
          : paymentIntent.status === 'processing'
            ? 'processing'
            : 'failed';
      // The insert is validated before ON CONFLICT runs, so even updates
      // need a non-null owner. Older intents can recover it from our ledger.
      const paymentOwnerId = paymentIntent.metadata?.senderId ||
        (await queryOne('select user_id from public.payments where stripe_payment_intent_id = $1', [paymentIntent.id]))?.user_id;
      if (!paymentOwnerId && paymentIntent.metadata?.bago_quote) {
        throw new Error('Stripe booking payment has no recorded owner.');
      }
      if (paymentOwnerId) {
        await query(
          `
            insert into public.payments (
              user_id, shipment_id, provider, payment_method, stripe_payment_intent_id,
              amount, currency, status, raw_response
            )
            values (
              $7,
              null,
              'stripe',
              coalesce($5, 'stripe'),
              $1,
              $2,
              $3,
              $4,
              $6
            )
            on conflict (stripe_payment_intent_id) do update
            set status = excluded.status,
                raw_response = public.payments.raw_response || excluded.raw_response,
                updated_at = timezone('utc', now())
          `,
          [
            paymentIntent.id,
            (paymentIntent.amount || 0) / 100,
            String(paymentIntent.currency || '').toUpperCase(),
            status,
            paymentIntent.metadata?.paymentMethodType || paymentIntent.payment_method_types?.[0],
            { webhookEventId: event.id, paymentIntent },
            paymentOwnerId,
          ],
        );
      }

      await query(
        `
          update public.shipment_requests
          set payment_status = $2,
              payment_info = coalesce(payment_info, '{}'::jsonb) || $3::jsonb,
              updated_at = timezone('utc', now())
          where stripe_payment_intent_id = $1
        `,
        [
          paymentIntent.id,
          status === 'succeeded' ? 'paid_escrow' : status,
          { stripeWebhookStatus: status, webhookEventId: event.id },
        ],
      ).catch((err) => {
        console.error('Stripe webhook shipment update failed:', err.message);
      });
      if (status === 'succeeded' && paymentIntent.metadata?.bago_quote) {
        const { RequestPackage } = await import('./postgresRequestController.js');
        await completeStripeBooking(paymentIntent, RequestPackage);
      }
    }

    await query(
      `
        insert into public.payment_events (provider, event_type, provider_reference, payload)
        values ('stripe', $1, $2, $3)
        on conflict (provider, event_type, provider_reference) do nothing
      `,
      [event.type, event.id, { event }],
    ).catch(() => {});

    return res.json({ received: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createStripeDashboardLink(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile?.stripe_connect_account_id) {
      return res.status(400).json({ success: false, message: 'Payout account not set up.' });
    }
    requirePayoutProfileBasics(profile);
    const client = requireStripe();
    const account = await client.accounts.retrieve(profile.stripe_connect_account_id);
    const complete = await syncStripeConnectAccountState(account);
    if (complete) {
      return res.json({
        success: true,
        status: 'active',
        message: 'Your payout account is already ready.',
      });
    }
    const accountLink = await createStripeConnectAccountLink({
      client,
      accountId: profile.stripe_connect_account_id,
      profile,
      type: 'account_onboarding',
    });
    return res.json({ success: true, url: accountLink.url, requiresCompletion: !complete });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Payout setup could not be opened. Please try again.',
    });
  }
}

export async function requestPayoutMethodOtp(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) return res.status(404).json({ success: false, message: 'User not found.' });
    if (!resend) return res.status(503).json({ success: false, message: 'Email service is not configured.' });

    const otp = String(crypto.randomInt(100000, 1000000));
    await query(
      `
        update public.profiles
        set payout_otp_hash = $2,
            payout_otp_expires_at = timezone('utc', now()) + interval '10 minutes',
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [profile.id, hashOtp(otp)],
    );
    await resend.emails.send({
      from: process.env.RESEND_FROM || 'Bago <no-reply@bago.app>',
      to: profile.email,
      subject: 'Your Bago payout code',
      html: `<p>Your Bago payout code is <strong>${otp}</strong>. It expires in 10 minutes.</p>`,
    });
    return res.json({ success: true, destination: `${String(profile.email).slice(0, 2)}***@${String(profile.email).split('@')[1]}` });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function verifyPayoutMethodOtp(req, res) {
  try {
    const otp = String(req.body?.otp || '').trim();
    const profile = await getProfile(userIdFromReq(req));
    if (!profile?.payout_otp_hash || !profile.payout_otp_expires_at || new Date(profile.payout_otp_expires_at) < new Date()) {
      return res.status(400).json({ success: false, message: 'OTP expired or not requested.' });
    }
    if (!otpMatches(profile.payout_otp_hash, otp)) {
      return res.status(400).json({ success: false, message: 'Invalid OTP.' });
    }
    await query(
      `update public.profiles set payout_otp_hash = null, payout_otp_expires_at = null, updated_at = timezone('utc', now()) where id = $1`,
      [profile.id],
    );
    if (!profile?.stripe_connect_account_id) {
      return res.status(400).json({ success: false, message: 'Payout account not set up.' });
    }
    const client = requireStripe();
    const account = await client.accounts.retrieve(profile.stripe_connect_account_id);
    const accountLink = await createStripeConnectAccountLink({
      client,
      accountId: profile.stripe_connect_account_id,
      profile,
      type: stripeAccountLinkType(account),
    });
    return res.json({ success: true, url: accountLink.url });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function createStripeCustomer(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) return res.status(404).json({ success: false, message: 'User not found.' });
    const customerId = await ensureStripeCustomer(profile);
    return res.json({ success: true, customerId });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function createCardSetupIntent(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) return res.status(404).json({ success: false, message: 'User not found.' });
    const customerId = await ensureStripeCustomer(profile);
    const ephemeralKey = await createEphemeralKey(customerId);
    const setupIntent = await requireStripe().setupIntents.create({
      customer: customerId,
      payment_method_types: ['card'],
      usage: 'off_session',
    });
    return res.json({
      success: true,
      clientSecret: setupIntent.client_secret,
      client_secret: setupIntent.client_secret,
      setupIntentClientSecret: setupIntent.client_secret,
      setup_intent_client_secret: setupIntent.client_secret,
      customerId,
      customer_id: customerId,
      customer: customerId,
      ephemeralKeySecret: ephemeralKey.secret,
      ephemeral_key_secret: ephemeralKey.secret,
      customerEphemeralKeySecret: ephemeralKey.secret,
      customer_ephemeral_key_secret: ephemeralKey.secret,
      setupIntent: {
        id: setupIntent.id,
        clientSecret: setupIntent.client_secret,
        client_secret: setupIntent.client_secret,
      },
      ephemeralKey: {
        id: ephemeralKey.id,
        secret: ephemeralKey.secret,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function listSavedCards(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile?.stripe_customer_id) return res.json({ success: true, cards: [] });
    const paymentMethods = await requireStripe().paymentMethods.list({
      customer: profile.stripe_customer_id,
      type: 'card',
    });
    return res.json({
      success: true,
      cards: paymentMethods.data.map((pm) => serializeCard(pm, profile.default_payment_method_id)),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function setDefaultCard(req, res) {
  try {
    const paymentMethodId = String(req.body?.paymentMethodId || '').trim();
    const profile = await getProfile(userIdFromReq(req));
    if (!profile?.stripe_customer_id) return res.status(400).json({ success: false, message: 'Payment customer not found.' });
    await requireStripe().customers.update(profile.stripe_customer_id, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });
    await query(
      `update public.profiles set default_payment_method_id = $2, updated_at = timezone('utc', now()) where id = $1`,
      [profile.id, paymentMethodId],
    );
    return res.json({ success: true });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function deleteSavedCard(req, res) {
  try {
    const paymentMethodId = String(req.params.paymentMethodId || '').trim();
    const profile = await getProfile(userIdFromReq(req));
    await requireStripe().paymentMethods.detach(paymentMethodId);
    if (profile?.default_payment_method_id === paymentMethodId) {
      await query(
        `update public.profiles set default_payment_method_id = null, updated_at = timezone('utc', now()) where id = $1`,
        [profile.id],
      );
    }
    return res.json({ success: true });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

const reject = (status, body) => ({error: {status, body}});

// Shared by card/Apple Pay intents and Bizum sessions: checks the booking the
// payment is for. Returns its details, or {error} to send back as is.
async function validateStripeBooking(req, profile) {
  const amount = toMinorAmount(req.body?.amount);
  const currency = normalizeCurrency(req.body?.currency || profile.wallet_currency);
  const shipmentId = req.body?.shipmentId || req.body?.deliveryId || null;
  const additionalRequestId = req.body?.requestId || null;
  const additionalKg = Number(req.body?.additionalKg || 0);
  const packageId = req.body?.packageId || null;
  const tripId = req.body?.tripId || null;
  const travelerId = req.body?.travelerId || null;
  if (amount <= 0) return reject(400, { success: false, message: 'Amount must be greater than zero.' });
  if (!packageId || !tripId || !travelerId) {
    return reject(400, { success: false, message: 'Package, trip, and traveler are required before payment.' });
  }
  if (req.body?.termsAccepted !== true) {
    return reject(400, { success: false, message: 'Shipment terms must be accepted before payment.' });
  }
  // Off by default: while SMS delivery is down, nobody can verify a phone,
  // and checkout already requires KYC. Set REQUIRE_PHONE_FOR_CARD_CHECKOUT=true to restore.
  if (requirePhoneForCardCheckout() && profile.phone_verified !== true) {
    return reject(403, { success: false, code: 'PHONE_NOT_VERIFIED', message: 'Please verify your mobile number before payment.' });
  }
  if (!await checkTermsAccepted(profile.id)) {
    return reject(403, { success: false, code: 'TERMS_NOT_ACCEPTED', message: 'Please accept the shipment rules before payment.' });
  }
  const packageRow = await queryOne(
    `select id, category, package_weight, declared_value from public.packages where id = $1 and user_id = $2 limit 1`,
    [packageId, profile.id],
  );
  if (!packageRow) {
    return reject(404, { success: false, message: 'Package not found or not owned by sender.' });
  }
  if (packageRow.category) {
    const category = await queryOne(
      `select id, name, slug, risk_level from public.item_categories where slug = $1 and is_active = true limit 1`,
      [packageRow.category],
    ).catch(() => null);
    if (category?.risk_level === 'prohibited') {
      return reject(403, {
        success: false,
        code: 'PROHIBITED_ITEM',
        message: `"${category.name}" is a prohibited item on Bago. Shipment cannot be created.`,
      });
    }
  }
  const tripRow = await queryOne(
    `select id from public.trips where id = $1 and user_id = $2 limit 1`,
    [tripId, travelerId],
  );
  if (!tripRow) {
    return reject(404, { success: false, message: 'Trip not found or not owned by traveler.' });
  }
  if (!additionalRequestId) {
    const problem = await tripBookingProblem({ tripId, travelerId, packageWeight: packageRow.package_weight });
    if (problem) return reject(problem.status, problem.body);
  }
  const additionalQuote = additionalRequestId
    ? await buildAdditionalWeightQuote({requestId: additionalRequestId, senderId: profile.id, additionalKg, currency})
    : null;
  return {amount, currency, shipmentId, additionalRequestId, additionalKg, additionalQuote, packageId, tripId, travelerId};
}

// Prices a validated booking from a fresh server quote, accepting small FX drift.
async function quoteStripeBooking(req, profile, booking) {
  const residenceCurrency = String(profile.preferred_currency || profile.earning_currency || profile.wallet_currency || '').toUpperCase();
  if (residenceCurrency && booking.currency.toUpperCase() !== residenceCurrency) {
    return reject(409, {success: false, code: 'PAYMENT_CURRENCY_MISMATCH',
      message: 'Refresh checkout to pay in your saved local currency.'});
  }
  const {additionalQuote} = booking;
  if (additionalQuote && (additionalQuote.packageId !== booking.packageId || additionalQuote.tripId !== booking.tripId || additionalQuote.travelerId !== booking.travelerId)) {
    return reject(409, {success: false, message: 'Additional weight does not belong to this shipment.'});
  }
  const pkg = await queryOne('select package_weight, declared_value from public.packages where id = $1 and user_id = $2', [booking.packageId, profile.id]);
  const freshQuote = additionalQuote || await buildShipmentCheckoutPreview({tripId: booking.tripId, weight: pkg.package_weight,
    senderCurrency: booking.currency.toUpperCase(), declaredValue: pkg.declared_value || 0,
    insurance: req.body?.insurance === true});
  const checkoutQuote = acceptQuotedAmount(freshQuote, booking.amount / 100);
  if (!checkoutQuote) {
    return reject(409, {success: false, code: 'CHECKOUT_PRICE_CHANGED',
      message: 'The checkout price changed. Refresh the price summary before paying.', preview: freshQuote});
  }
  return {checkoutQuote, amount: toMinorAmount(checkoutQuote.totalAmount)};
}

function rememberStripeCheckout(req, profile, booking, checkoutQuote) {
  if (booking.additionalRequestId) return Promise.resolve();
  return rememberPackageCheckout(booking.packageId, profile.id, {
    tripId: booking.tripId, travelerId: booking.travelerId,
    amount: checkoutQuote.totalAmount, currency: booking.currency,
    insurance: req.body?.insurance === true, insuranceCost: checkoutQuote.insuranceAmount,
  });
}

// Metadata the booking check and webhook read back off the PaymentIntent.
function stripeBookingMetadata(req, profile, booking, checkoutQuote, paymentMethodType) {
  const {shipmentId, packageId, tripId, travelerId, additionalRequestId, additionalKg, additionalQuote} = booking;
  return {
    shipmentId: shipmentId || '',
    senderId: profile.id,
    packageId: packageId || '',
    tripId: tripId || '',
    travelerId: travelerId || '',
    paymentMethodType,
    ...(additionalQuote && {additionalRequestId, additionalKg: String(additionalKg), baseWeight: String(additionalQuote.baseWeight)}),
    ...(checkoutQuote && {bago_quote: encodeStripeQuote(checkoutQuote),
      bago_commission: String(checkoutQuote.platformFee), insurance: String(req.body?.insurance === true)}),
  };
}

// A booking already paid (or paying) through Stripe, by card or Bizum.
async function findSettledStripePayment(profile, booking) {
  if (booking.additionalRequestId) return null;
  const prior = await queryOne(`select stripe_payment_intent_id from public.payments
    where user_id = $1 and provider = 'stripe' and stripe_payment_intent_id is not null
      and raw_response->'paymentIntent'->'metadata'->>'packageId' = $2
      and raw_response->'paymentIntent'->'metadata'->>'tripId' = $3
      and coalesce(raw_response->'paymentIntent'->'metadata'->>'additionalRequestId', '') = ''
    order by created_at desc limit 1`, [profile.id, booking.packageId, booking.tripId]);
  if (!prior?.stripe_payment_intent_id) return null;
  const previous = await requireStripe().paymentIntents.retrieve(prior.stripe_payment_intent_id);
  if (['succeeded', 'processing'].includes(previous.status)
      && previous.metadata?.senderId === profile.id
      && previous.metadata?.packageId === booking.packageId
      && previous.metadata?.tripId === booking.tripId
      && previous.metadata?.travelerId === booking.travelerId) {
    return previous;
  }
  return null;
}

const SPAIN_COUNTRY_VALUES = new Set(['es', 'esp', 'spain', 'españa', 'espana']);

export function isSpainResident(profile) {
  return SPAIN_COUNTRY_VALUES.has(String(profile?.country || '').trim().toLowerCase());
}

// Bago does not offer PayPal, and Bizum is for Spanish residents only. Both
// are excluded from Stripe's automatic methods. If Stripe rejects the
// exclusion parameter, fall back to an explicit list (cards include Apple Pay
// and Google Pay) so neither can appear by accident.
export async function createWithAllowedMethods(profile, params, create) {
  if (params.payment_method_types) return create(params);
  const spain = isSpainResident(profile);
  try {
    return await create({...params, excluded_payment_method_types: spain ? ['paypal'] : ['paypal', 'bizum']});
  } catch (error) {
    const unsupported = error?.type === 'StripeInvalidRequestError'
      && /excluded_payment_method_types/.test(`${error.param || ''} ${error.message || ''}`);
    if (!unsupported) throw error;
    const {automatic_payment_methods: _automatic, ...explicit} = params;
    const bizum = spain && isBizumCheckoutEnabled() && String(params.currency || params.line_items?.[0]?.price_data?.currency).toLowerCase() === 'eur';
    return create({...explicit, payment_method_types: bizum ? ['card', 'bizum'] : ['card']});
  }
}

export function isBizumCheckoutEnabled() {
  return isStripeCheckoutEnabled()
    && String(process.env.STRIPE_BIZUM_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
}

// Bizum is offered to Spanish residents paying in EUR.
export async function getBizumEligibility(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    const currency = normalizeCurrency(req.query?.currency || profile?.preferred_currency || 'EUR');
    const available = Boolean(profile) && isBizumCheckoutEnabled() && currency === 'eur' && isSpainResident(profile);
    return res.json({success: true, available});
  } catch (error) {
    console.error('getBizumEligibility failed:', error);
    return res.json({success: true, available: false});
  }
}

const BIZUM_APP_RETURN = 'com.deracali.boltexponativewind.payments://bizum';

// Stripe Checkout needs an https return URL; mobile hops from here to the app.
export function bizumReturnPage(status) {
  return (req, res) => {
    const sessionId = /^cs_[A-Za-z0-9_]+$/.test(String(req.query?.session_id || '')) ? req.query.session_id : '';
    if (req.query?.platform === 'mobile') {
      return res.redirect(302, `${BIZUM_APP_RETURN}?status=${status}&session_id=${encodeURIComponent(sessionId)}`);
    }
    const text = status === 'success' ? 'Payment complete. You can return to Bago.' : 'Payment cancelled. You can return to Bago.';
    return res.type('html').send(`<!doctype html><html><body><p>${text}</p></body></html>`);
  };
}

export async function createStripePaymentIntent(req, res) {
  let funding = null;
  let intentCreated = false;
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) return res.status(404).json({ success: false, message: 'User not found.' });

    const booking = await validateStripeBooking(req, profile);
    if (booking.error) return res.status(booking.error.status).json(booking.error.body);
    const {currency, shipmentId, additionalRequestId, additionalKg, additionalQuote, packageId, tripId, travelerId} = booking;
    const paymentMethodId = req.body?.paymentMethodId || null;
    const paymentMethodType = req.body?.paymentMethodType || 'card';

    // Recover a settled/in-flight payment before recalculating FX or making a
    // new intent. The app may have closed after Stripe accepted the payment.
    const previous = await findSettledStripePayment(profile, booking);
    if (previous) {
      return res.json({success: true, clientSecret: previous.client_secret,
        paymentIntentId: previous.id, paymentStatus: previous.status, recovered: true});
    }

    const priced = await quoteStripeBooking(req, profile, booking);
    if (priced.error) return res.status(priced.error.status).json(priced.error.body);
    const {checkoutQuote} = priced;
    let amount = priced.amount;
    await rememberStripeCheckout(req, profile, booking, checkoutQuote);

    // Bago 2.0: optional shipping credits / wallet balance for a new booking
    // (not for additional-weight top-ups). Off unless the app asks.
    if (packageId && !additionalQuote && checkoutQuote && (req.body?.useCredits === true || req.body?.useWallet === true)) {
      try {
        funding = await holdCheckoutFunding({
          userId: profile.id, quote: checkoutQuote, tripId, packageId, travelerId, provider: 'stripe',
          useCredits: req.body?.useCredits === true, useWallet: req.body?.useWallet === true,
          walletLimit: req.body?.walletAmount ?? null,
        });
      } catch (fundingError) {
        if (!fundingError.code) throw fundingError;
        return res.status(fundingError.statusCode || 400).json({ success: false, code: fundingError.code, message: fundingError.message });
      }
      const fundingSummary = {
        checkoutRef: funding.checkout_ref, total: Number(funding.total_amount), credit: Number(funding.credit_amount),
        wallet: Number(funding.wallet_amount), charge: Number(funding.charge_amount),
      };
      if (funding.provider === 'bago_wallet') {
        return res.json({
          success: true, fullyFunded: true, paymentProvider: 'bago_wallet', paymentIntentId: null,
          reference: funding.checkout_ref, checkoutPreview: checkoutQuote, funding: fundingSummary,
        });
      }
      amount = toMinorAmount(funding.charge_amount);
      req.fundingSummary = fundingSummary;
    }

    // Web Elements needs neither a native SDK ephemeral key nor IP-based
    // alternative-method discovery when this checkout explicitly uses cards.
    const webCardCheckout = req.body?.checkoutClient === 'web' && paymentMethodType === 'card';
    const customerId = await ensureStripeCustomer(profile);
    const ephemeralKey = await createEphemeralKey(customerId);
    const ip = getClientIP(req);
    const location = await getLocationFromIP(ip).catch(() => null);
    const detectedCountry = location?.countryCode || location?.country || '';
    const paymentMethodEligibility = buildPaymentMethodEligibility({
      countryCode: detectedCountry || req.body?.countryCode || profile.country || '',
      currency,
      captureMethod: 'automatic',
    });
    const bizumAvailable = paymentMethodEligibility.methods.some(
      (method) => method.id === 'bizum' && method.available,
    );
    const requestedPaymentMethod = String(paymentMethodType || 'card').trim().toLowerCase();
    const paymentMethodTypes =
      requestedPaymentMethod === 'bizum' && bizumAvailable ? ['bizum'] : null;
    const params = {
      amount,
      currency,
      customer: customerId,
      metadata: {...stripeBookingMetadata(req, profile, booking, checkoutQuote, paymentMethodTypes?.[0] || 'card'),
        ...(funding && {bago_funding: funding.checkout_ref, bago_charge: String(Number(funding.charge_amount))})},
    };
    if (paymentMethodTypes) {
      params.payment_method_types = paymentMethodTypes;
    } else {
      // Redirect wallets such as Revolut Pay only work when the app's payment
      // sheet has a return URL. App builds without one crash when the sheet
      // receives them, so only builds that say so get redirects. A saved card
      // is confirmed here on the server, where Stripe would demand a return_url.
      const redirectsSupported = req.body?.supportsRedirects === true;
      params.automatic_payment_methods = {
        enabled: true,
        allow_redirects: redirectsSupported && !paymentMethodId ? 'always' : 'never',
      };
    }
    if (paymentMethodId) {
      params.payment_method = paymentMethodId;
      params.confirm = true;
      params.off_session = false;
    }

    const paymentIntent = await createWithAllowedMethods(profile, params, (attempt) => {
      const intentKey = crypto.createHash('sha256').update(JSON.stringify(attempt)).digest('hex');
      return requireStripe().paymentIntents.create(attempt, {idempotencyKey: `bago-checkout-${intentKey}`});
    });
    intentCreated = true;
    if (funding) await attachProviderReference(funding.id, paymentIntent.id);
    if (shipmentId) {
      await query(
        `
          update public.shipment_requests
          set stripe_payment_intent_id = $2,
              payment_status = 'pending',
              payment_info = coalesce(payment_info, '{}'::jsonb) || $3::jsonb,
              updated_at = timezone('utc', now())
          where id = $1 and sender_id = $4
        `,
        [
          shipmentId,
          paymentIntent.id,
          {
            method: 'stripe',
            gateway: 'stripe',
            status: paymentIntent.status,
            requestId: paymentIntent.id,
            paymentIntentId: paymentIntent.id,
          },
          profile.id,
        ],
      );
    }

    await query(
      `
        insert into public.payments (
          user_id, shipment_id, provider, payment_method, stripe_payment_intent_id,
          amount, currency, status, raw_response, commission_amount, traveler_amount
        )
        values ($1,$2,'stripe',$3,$4,$5,$6,$7,$8,$9,$10)
        on conflict (stripe_payment_intent_id) do update
        set status = excluded.status,
            commission_amount = excluded.commission_amount,
            traveler_amount = excluded.traveler_amount,
            raw_response = public.payments.raw_response || excluded.raw_response,
            updated_at = timezone('utc', now())
      `,
      [
        profile.id,
        shipmentId,
        paymentMethodId ? 'saved_card' : 'payment_sheet',
        paymentIntent.id,
        amount / 100,
        currency.toUpperCase(),
        paymentIntent.status,
        { paymentIntent, checkoutQuote },
        checkoutQuote?.platformFee || 0,
        checkoutQuote?.convertedTravelerPayout || 0,
      ],
    );

    return res.json({
      success: true,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      paymentStatus: paymentIntent.status,
      checkoutPreview: checkoutQuote,
      ...(req.fundingSummary && { funding: req.fundingSummary, amount: amount / 100 }),
      customerId,
      ephemeralKeySecret: ephemeralKey.secret,
      paymentMethodEligibility,
    });
  } catch (error) {
    // Return held credits/wallet money if the card payment was never created.
    if (funding && funding.provider === 'stripe' && !intentCreated) {
      await releaseCheckoutFunding(funding.id, 'processor_init_failed').catch(() => {});
    }
    console.error('createStripePaymentIntent failed:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: 'Secure checkout could not be started. Please try again.',
    });
  }
}

const WEB_APP_URL = process.env.FRONTEND_URL || 'https://sendwithbago.com';

// Stripe-hosted checkout. method 'bizum' is the app's Bizum button; 'any' is
// web checkout, where Stripe shows every method enabled in the Dashboard.
async function createStripeHostedCheckout(req, res, method) {
  const isBizum = method === 'bizum';
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    if (isBizum && !isBizumCheckoutEnabled()) {
      return res.status(410).json({ success: false, message: 'Bizum is not available right now.' });
    }

    const booking = await validateStripeBooking(req, profile);
    if (booking.error) return res.status(booking.error.status).json(booking.error.body);
    if (isBizum && booking.currency !== 'eur') {
      return res.status(400).json({ success: false, code: 'BIZUM_CURRENCY', message: 'Bizum is only available for EUR payments.' });
    }
    if (isBizum && !isSpainResident(profile)) {
      return res.status(403).json({ success: false, code: 'BIZUM_COUNTRY', message: 'Bizum is only available to users living in Spain.' });
    }

    const previous = await findSettledStripePayment(profile, booking);
    if (previous) {
      return res.json({ success: true, recovered: true, paymentIntentId: previous.id, paymentStatus: previous.status });
    }

    const priced = await quoteStripeBooking(req, profile, booking);
    if (priced.error) return res.status(priced.error.status).json(priced.error.body);
    const { checkoutQuote, amount } = priced;
    await rememberStripeCheckout(req, profile, booking, checkoutQuote);

    const customerId = await ensureStripeCustomer(profile);
    const mobile = req.body?.platform === 'mobile';
    const apiReturn = `${appUrl()}/api/payments`;
    const successUrl = mobile
      ? `${apiReturn}/bizum-return?platform=mobile&session_id={CHECKOUT_SESSION_ID}`
      : `${WEB_APP_URL}/payment/callback?provider=stripe&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = mobile
      ? `${apiReturn}/bizum-cancel?platform=mobile&session_id={CHECKOUT_SESSION_ID}`
      : `${WEB_APP_URL}/payment/callback?provider=stripe&status=cancelled`;
    const session = await createWithAllowedMethods(profile, {
      mode: 'payment',
      customer: customerId,
      ...(isBizum && { payment_method_types: ['bizum'] }),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: booking.currency,
            unit_amount: amount,
            product_data: { name: 'Bago shipment payment' },
          },
        },
      ],
      payment_intent_data: {
        metadata: stripeBookingMetadata(req, profile, booking, checkoutQuote, isBizum ? 'bizum' : 'checkout'),
      },
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: {
        senderId: profile.id,
        packageId: booking.packageId,
        tripId: booking.tripId,
        travelerId: booking.travelerId,
      },
    }, (attempt) => requireStripe().checkout.sessions.create(attempt));

    return res.json({
      success: true,
      url: session.url,
      sessionId: session.id,
      amount: amount / 100,
      checkoutPreview: checkoutQuote,
    });
  } catch (error) {
    console.error(`Stripe ${method} checkout failed:`, error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: isBizum
        ? 'Bizum checkout could not be started. Please try again.'
        : 'Secure checkout could not be started. Please try again.',
    });
  }
}

export function createBizumCheckoutSession(req, res) {
  return createStripeHostedCheckout(req, res, 'bizum');
}

export function createStripeWebCheckoutSession(req, res) {
  return createStripeHostedCheckout(req, res, 'any');
}

export async function getBizumCheckoutSession(req, res) {
  try {
    const profile = await getProfile(userIdFromReq(req));
    if (!profile) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const sessionId = String(req.params.sessionId || '').trim();
    if (!sessionId || !sessionId.startsWith('cs_')) {
      return res.status(400).json({ success: false, message: 'Invalid Bizum session.' });
    }

    const session = await requireStripe().checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent'],
    });
    if (session.metadata?.senderId && session.metadata.senderId !== profile.id) {
      return res.status(403).json({ success: false, message: 'This payment session is not available.' });
    }

    const paymentIntent = session.payment_intent;
    const paymentIntentId = typeof paymentIntent === 'string'
      ? paymentIntent
      : paymentIntent?.id || '';
    const intentStatus = typeof paymentIntent === 'string'
      ? null
      : paymentIntent?.status || null;
    const status = intentStatus || session.payment_status || session.status || 'open';

    if (paymentIntentId) {
      await query(
        `
          update public.payments
          set status = $3,
              raw_response = raw_response || $4::jsonb,
              updated_at = timezone('utc', now())
          where stripe_payment_intent_id = $1
            and user_id = $2
        `,
        [
          paymentIntentId,
          profile.id,
          status,
          { checkoutSessionId: session.id, checkoutStatus: session.status, paymentStatus: session.payment_status },
        ],
      ).catch((err) => {
        console.warn('Bizum session status update failed:', err.message);
      });
    }

    return res.json({
      success: true,
      sessionId: session.id,
      checkoutStatus: session.status,
      paymentStatus: session.payment_status,
      paymentIntentId,
      status,
    });
  } catch (error) {
    console.error('getBizumCheckoutSession failed:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: 'Bizum payment could not be verified. Please try again.',
    });
  }
}

export async function captureStripeEscrow(req, res) {
  try {
    const shipmentId = req.body?.shipmentId || req.body?.deliveryId;
    const senderId = userIdFromReq(req);
    const result = await withTransaction(async (client) => {
      const locked = await client.query(
        `
          select sr.*, traveler.stripe_connect_account_id
          from public.shipment_requests sr
          join public.profiles traveler on traveler.id = sr.traveler_id
          where sr.id = $1
          for update of sr
        `,
        [shipmentId],
      );
      const request = locked.rows[0];
      if (!request) {
        const error = new Error('Shipment not found.');
        error.statusCode = 404;
        throw error;
      }
      if (request.sender_id !== senderId) {
        const error = new Error('Only the sender can capture this payment.');
        error.statusCode = 403;
        throw error;
      }
      if (!request.stripe_payment_intent_id) {
        const error = new Error('No payment record found for this shipment.');
        error.statusCode = 400;
        throw error;
      }
      if (['released', 'captured'].includes(request.payment_status)) {
        const error = new Error('Payment already released.');
        error.statusCode = 400;
        throw error;
      }
      if (!request.stripe_connect_account_id) {
        const error = new Error('Traveler payout account is not set up.');
        error.statusCode = 400;
        throw error;
      }

      let paymentIntent = await requireStripe().paymentIntents.retrieve(request.stripe_payment_intent_id);
      if (paymentIntent.status === 'requires_capture') {
        paymentIntent = await requireStripe().paymentIntents.capture(request.stripe_payment_intent_id);
      }
      if (!['succeeded', 'requires_capture'].includes(paymentIntent.status) && !paymentIntent.amount_received) {
        const error = new Error(`Payment is not ready to release. Current status: ${paymentIntent.status}.`);
        error.statusCode = 400;
        throw error;
      }
      const totalAmount = paymentIntent.amount_received || paymentIntent.amount;
      const platformFee = Math.round(totalAmount * PLATFORM_FEE_PERCENT);
      const travelerAmount = Math.max(0, totalAmount - platformFee);
      const transfer = await requireStripe().transfers.create({
        amount: travelerAmount,
        currency: paymentIntent.currency,
        destination: request.stripe_connect_account_id,
        transfer_group: shipmentId,
        metadata: { shipmentId, platformFee: String(platformFee) },
      });

      await client.query(
        `
          update public.shipment_requests
          set payment_status = 'released',
              stripe_transfer_id = $2,
              platform_fee_amount = $3,
              traveler_payout_amount = $4,
              captured_at = timezone('utc', now()),
              payment_info = coalesce(payment_info, '{}'::jsonb) || $5::jsonb,
              updated_at = timezone('utc', now())
          where id = $1
        `,
        [
          shipmentId,
          transfer.id,
          platformFee,
          travelerAmount,
          {
            method: 'stripe',
            gateway: 'stripe',
            status: 'released',
            paymentIntentId: paymentIntent.id,
            transferId: transfer.id,
          },
        ],
      );
      await client.query(
        `
          update public.payments
          set stripe_charge_id = $2,
              status = 'released',
              commission_amount = $3,
              traveler_amount = $4,
              raw_response = raw_response || $5::jsonb,
              updated_at = timezone('utc', now())
          where stripe_payment_intent_id = $1
        `,
        [paymentIntent.id, paymentIntent.latest_charge, platformFee / 100, travelerAmount / 100, { paymentIntent, transfer }],
      );

      return { paymentIntent, transfer, totalAmount, platformFee, travelerAmount };
    });

    return res.json({
      success: true,
      captured: result.totalAmount,
      travelerPayout: result.travelerAmount,
      platformFee: result.platformFee,
      transferId: result.transfer.id,
      data: await getShipmentRequestById(shipmentId),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function cancelStripeEscrow(req, res) {
  try {
    const shipmentId = req.body?.shipmentId || req.body?.deliveryId;
    const senderId = userIdFromReq(req);
    const request = await queryOne(`select * from public.shipment_requests where id = $1`, [shipmentId]);
    if (!request) return res.status(404).json({ success: false, message: 'Shipment not found.' });
    if (request.sender_id !== senderId) return res.status(403).json({ success: false, message: 'Only the sender can cancel this payment.' });
    if (!request.stripe_payment_intent_id) return res.status(400).json({ success: false, message: 'No payment record found.' });
    if (['released', 'captured'].includes(request.payment_status)) {
      return res.status(400).json({ success: false, message: 'Payment already released. Use the refund endpoint instead.' });
    }

    const paymentIntent = await requireStripe().paymentIntents.retrieve(request.stripe_payment_intent_id);
    let refund = null;
    if (paymentIntent.status === 'requires_capture') {
      await requireStripe().paymentIntents.cancel(request.stripe_payment_intent_id);
    } else {
      refund = await requireStripe().refunds.create({
        payment_intent: paymentIntent.id,
        reason: 'requested_by_customer',
        metadata: { shipmentId, refundReason: 'cancelled_before_release' },
      });
    }
    await query(
      `
        update public.shipment_requests
        set payment_status = $3,
            cancelled_at = timezone('utc', now()),
            payment_info = coalesce(payment_info, '{}'::jsonb) || $2::jsonb,
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [
        shipmentId,
        { method: 'stripe', gateway: 'stripe', status: refund ? 'refunded' : 'cancelled', refundId: refund?.id },
        refund ? 'refunded' : 'cancelled',
      ],
    );
    return res.json({ success: true, message: refund ? 'Payment refunded.' : 'Authorization released.', refundId: refund?.id });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function issueStripeRefund(req, res) {
  try {
    const shipmentId = req.body?.shipmentId || req.body?.deliveryId;
    const type = String(req.body?.type || 'full').toLowerCase();
    const reason = String(req.body?.reason || 'requested_by_customer').toLowerCase();
    const partialAmount = req.body?.partialAmount ? toMinorAmount(req.body.partialAmount) : null;
    const senderId = userIdFromReq(req);

    const request = await queryOne(`select * from public.shipment_requests where id = $1`, [shipmentId]);
    if (!request) return res.status(404).json({ success: false, message: 'Shipment not found.' });
    if (request.sender_id !== senderId) return res.status(403).json({ success: false, message: 'Only the sender can request this refund.' });
    if (!request.stripe_payment_intent_id) return res.status(400).json({ success: false, message: 'No payment found for this shipment.' });

    if (request.payment_status === 'authorized') {
      await requireStripe().paymentIntents.cancel(request.stripe_payment_intent_id);
      await query(
        `
          update public.shipment_requests
          set payment_status = 'refunded',
              refund_reason = $2,
              refunded_at = timezone('utc', now()),
              updated_at = timezone('utc', now())
          where id = $1
        `,
        [shipmentId, reason],
      );
      return res.json({ success: true, method: 'authorization_cancelled' });
    }

    if (!['paid_escrow', 'processing_escrow', 'released', 'captured'].includes(request.payment_status)) {
      return res.status(400).json({ success: false, message: 'Payment is not in a refundable state.' });
    }

    const paymentIntent = await requireStripe().paymentIntents.retrieve(request.stripe_payment_intent_id);
    if (paymentIntent.status === 'requires_capture') {
      await requireStripe().paymentIntents.cancel(paymentIntent.id);
      await query(
        `
          update public.shipment_requests
          set payment_status = 'refunded',
              refund_reason = $2,
              refunded_at = timezone('utc', now()),
              updated_at = timezone('utc', now())
          where id = $1
        `,
        [shipmentId, reason],
      );
      return res.json({ success: true, method: 'authorization_cancelled' });
    }
    const refundAmount = type === 'full' ? paymentIntent.amount_received : partialAmount;
    if (!refundAmount || refundAmount <= 0) return res.status(400).json({ success: false, message: 'Refund amount is invalid.' });
    const refund = await requireStripe().refunds.create({
      payment_intent: paymentIntent.id,
      amount: refundAmount,
      reason: reason === 'dispute' ? 'requested_by_customer' : 'requested_by_customer',
      metadata: { shipmentId, refundReason: reason },
    });

    if (request.stripe_transfer_id) {
      const reversalAmount = type === 'full'
        ? request.traveler_payout_amount
        : Math.round(refundAmount * (1 - PLATFORM_FEE_PERCENT));
      if (reversalAmount > 0) {
        await requireStripe().transfers.createReversal(request.stripe_transfer_id, {
          amount: reversalAmount,
          metadata: { shipmentId, reason },
        });
      }
    }

    await query(
      `
        update public.shipment_requests
        set payment_status = 'refunded',
            stripe_refund_id = $2,
            refund_amount = $3,
            refund_reason = $4,
            refunded_at = timezone('utc', now()),
            payment_info = coalesce(payment_info, '{}'::jsonb) || $5::jsonb,
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [shipmentId, refund.id, refundAmount, reason, { method: 'stripe', gateway: 'stripe', status: 'refunded', refundId: refund.id }],
    );

    return res.json({ success: true, refundId: refund.id, refundAmount, method: 'refunded_to_original_payment' });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function getStripeRefundStatus(req, res) {
  try {
    const row = await queryOne(
      `
        select payment_status, stripe_refund_id, refund_amount, refund_reason, refunded_at
        from public.shipment_requests
        where id = $1 and (sender_id = $2 or traveler_id = $2)
      `,
      [req.params.shipmentId || req.params.deliveryId, userIdFromReq(req)],
    );
    if (!row) return res.status(404).json({ success: false, message: 'Shipment not found.' });
    return res.json({
      success: true,
      paymentStatus: row.payment_status,
      refundId: row.stripe_refund_id,
      refundAmount: row.refund_amount,
      refundReason: row.refund_reason,
      refundedAt: row.refunded_at,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

export async function createStripePayout(req, res) {
  let transfer = null;
  let withdrawalTransactionId = null;
  const userId = userIdFromReq(req);
  try {
    const profile = await getProfile(userId);
    const amount = toMinorAmount(req.body?.amount);
    const currency = normalizeCurrency(req.body?.currency || profile?.wallet_currency);
    if (!profile?.stripe_connect_account_id || !profile.stripe_onboarding_complete) {
      return res.status(400).json({ success: false, message: 'Set up payouts before withdrawing.' });
    }
    if (amount <= 0) return res.status(400).json({ success: false, message: 'Amount must be greater than zero.' });

    const majorAmount = Number((amount / 100).toFixed(2));
    const walletCurrency = normalizeCurrency(profile.wallet_currency || currency).toUpperCase();
    if (walletCurrency !== currency.toUpperCase()) {
      return res.status(400).json({ success: false, message: `Withdraw in your wallet currency (${walletCurrency}).` });
    }

    const withdrawal = await withTransaction(async (client) => {
      const walletResult = await client.query(
        `select id, available_balance, currency from public.wallet_accounts where user_id = $1 for update`,
        [userId],
      );
      const wallet = walletResult.rows[0];
      if (!wallet) {
        const error = new Error('Wallet not found.');
        error.statusCode = 404;
        throw error;
      }
      if (Number(wallet.available_balance || 0) < majorAmount) {
        const error = new Error('Insufficient balance.');
        error.statusCode = 400;
        throw error;
      }
      await assertNoActiveWithdrawal(client, userId);

      await client.query(
        `update public.wallet_accounts set available_balance = available_balance - $2, updated_at = timezone('utc', now()) where user_id = $1`,
        [userId, majorAmount],
      );
      const tx = await client.query(
        `
          insert into public.wallet_transactions (wallet_id, user_id, type, amount, currency, status, description, metadata)
          values ($1, $2, 'withdrawal', $3, $4, 'pending', $5, $6)
          returning id
        `,
        [
          wallet.id,
          userId,
          majorAmount,
          currency.toUpperCase(),
          'Stripe Express withdrawal',
          { provider: 'stripe', stripeAccountId: profile.stripe_connect_account_id },
        ],
      );
      return { transactionId: tx.rows[0].id };
    });
    withdrawalTransactionId = withdrawal.transactionId;
    await sendWithdrawalSubmittedEmail(
      profile.email,
      [profile.first_name, profile.last_name].filter(Boolean).join(' ').trim(),
      {
        amount: majorAmount,
        currency: currency.toUpperCase(),
        reference: withdrawalTransactionId,
        method: 'Stripe Express',
      },
    ).catch(() => {});

    transfer = await requireStripe().transfers.create({
      amount,
      currency,
      destination: profile.stripe_connect_account_id,
      metadata: { userId: profile.id, withdrawalTransactionId },
    });

    const payout = await requireStripe().payouts.create(
      {
        amount,
        currency,
        metadata: { userId: profile.id, withdrawalTransactionId, transferId: transfer.id },
      },
      { stripeAccount: profile.stripe_connect_account_id },
    );

    await query(
      `
        update public.wallet_transactions
        set status = 'completed',
            metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb
        where id = $1
      `,
      [
        withdrawalTransactionId,
        {
          provider: 'stripe',
          stripeAccountId: profile.stripe_connect_account_id,
          stripeTransferId: transfer.id,
          stripePayoutId: payout.id,
          stripePayoutStatus: payout.status,
        },
      ],
    );
    await sendWithdrawalProcessedEmail(
      profile.email,
      [profile.first_name, profile.last_name].filter(Boolean).join(' ').trim(),
      {
        amount: majorAmount,
        currency: currency.toUpperCase(),
        reference: payout.id,
        method: 'Stripe Express',
      },
    ).catch(() => {});

    return res.json({ success: true, payoutId: payout.id, transferId: transfer.id, status: payout.status });
  } catch (error) {
    if (transfer?.id) {
      await requireStripe().transfers.createReversal(transfer.id).catch((reverseError) => {
        console.error('Stripe withdrawal transfer reversal failed:', reverseError.message);
      });
    }
    if (withdrawalTransactionId) {
      await withTransaction(async (client) => {
        const txResult = await client.query(
          `select user_id, amount from public.wallet_transactions where id = $1 and status = 'pending' for update`,
          [withdrawalTransactionId],
        );
        const tx = txResult.rows[0];
        if (!tx) return;
        await client.query(
          `update public.wallet_accounts set available_balance = available_balance + $2, updated_at = timezone('utc', now()) where user_id = $1`,
          [tx.user_id, tx.amount],
        );
        await client.query(
          `
            update public.wallet_transactions
            set status = 'failed',
                description = 'Stripe Express withdrawal failed',
                metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb
            where id = $1
          `,
          [withdrawalTransactionId, { failureReason: error.message }],
        );
      }).catch((refundError) => {
        console.error('Stripe withdrawal wallet refund failed:', refundError.message);
      });
    }
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
}

// Enable in-app card and Apple Pay checkout when matching Stripe keys exist.
// STRIPE_CHECKOUT_ENABLED=false remains an explicit operator kill switch.
export function isStripeCheckoutEnabled() {
  const secret = String(process.env.STRIPE_SECRET_KEY || '').trim();
  const publishable = String(process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
  const secretMode = /^(?:sk|rk)_(live|test)_/.exec(secret)?.[1];
  const publishableMode = /^pk_(live|test)_/.exec(publishable)?.[1];
  return String(process.env.STRIPE_CHECKOUT_ENABLED ?? 'true').trim().toLowerCase() !== 'false'
    && Boolean(secretMode) && secretMode === publishableMode
    && String(process.env.STRIPE_WEBHOOK_SECRET || '').trim().startsWith('whsec_');
}

export function getStripeCheckoutConfig(_req, res) {
  if (!isStripeCheckoutEnabled()) {
    return res.status(410).json({ success: false, enabled: false, message: 'Card checkout is not available.' });
  }
  return res.json({
    success: true,
    enabled: true,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY.trim(),
    merchantIdentifier: process.env.STRIPE_MERCHANT_IDENTIFIER || 'merchant.com.deracali.boltexponativewind',
    merchantCountryCode: process.env.STRIPE_MERCHANT_COUNTRY || 'GB',
  });
}

// Current state of a PaymentIntent, for the paid-booking recovery job.
export async function retrieveStripePaymentIntent(paymentIntentId) {
  if (!isStripeCheckoutEnabled() || !/^pi_[A-Za-z0-9]+$/.test(String(paymentIntentId || ''))) return null;
  return requireStripe().paymentIntents.retrieve(paymentIntentId);
}

// Server-side check a booking must pass before it is trusted as paid via
// Stripe — mirrors verifyFlutterwaveTransactionServerSide.
export async function verifyStripePaymentIntentServerSide(paymentIntentId, expected = {}) {
  if (!isStripeCheckoutEnabled()) return {success: false, message: 'Card checkout is not available.'};
  if (!/^pi_[A-Za-z0-9]+$/.test(String(paymentIntentId || ''))) return {success: false, message: 'Invalid payment reference.'};
  const intent = await requireStripe().paymentIntents.retrieve(paymentIntentId);
  return verifyStripeBookingIntent(intent, expected);
}
