-- Bago 2.0: pay for a shipment with shipping credits and/or wallet balance,
-- alone or together with Flutterwave or Stripe. Additive and idempotent.
-- Run after 20261128_bago2_foundations.sql.

-- New wallet transaction types (production uses an enum; test DBs use text).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE n.nspname = 'public' AND t.typname = 'wallet_transaction_type') THEN
    ALTER TYPE public.wallet_transaction_type ADD VALUE IF NOT EXISTS 'shipment_payment';
    ALTER TYPE public.wallet_transaction_type ADD VALUE IF NOT EXISTS 'refund';
  END IF;
END $$;

BEGIN;

-- One row per checkout. Credits and wallet money are taken when checkout
-- starts (so they cannot be spent twice in parallel checkouts), then either
-- consumed by the booking or returned.
CREATE TABLE IF NOT EXISTS public.checkout_fundings (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  checkout_ref        TEXT NOT NULL UNIQUE,
  user_id             UUID NOT NULL,
  trip_id             UUID NOT NULL,
  package_id          UUID NOT NULL,
  traveler_id         UUID NOT NULL,
  currency            TEXT NOT NULL,
  total_amount        NUMERIC(14,2) NOT NULL CHECK (total_amount > 0),
  credit_amount       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
  wallet_amount       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (wallet_amount >= 0),
  charge_amount       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (charge_amount >= 0),
  provider            TEXT NOT NULL CHECK (provider IN ('flutterwave','stripe','bago_wallet')),
  provider_reference  TEXT,
  quote               JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'held'
                        CHECK (status IN ('held','consumed','released','refunded','needs_review')),
  request_id          UUID,
  wallet_transaction_id UUID,
  expires_at          TIMESTAMPTZ NOT NULL,
  note                TEXT,
  hold_round          INTEGER NOT NULL DEFAULT 0,   -- bumped when funds are re-taken after a release
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (abs(credit_amount + wallet_amount + charge_amount - total_amount) < 0.011)
);
CREATE UNIQUE INDEX IF NOT EXISTS checkout_fundings_provider_ref_key
  ON public.checkout_fundings (provider, provider_reference) WHERE provider_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS checkout_fundings_held_idx ON public.checkout_fundings (expires_at) WHERE status = 'held';
CREATE INDEX IF NOT EXISTS checkout_fundings_request_idx ON public.checkout_fundings (request_id);

ALTER TABLE public.shipment_requests
  ADD COLUMN IF NOT EXISTS wallet_amount_applied NUMERIC(14,2) NOT NULL DEFAULT 0;

INSERT INTO public.feature_flags (key, country_code, enabled, description) VALUES
  ('wallet_checkout', '*', FALSE, 'Let senders pay for shipments with their Bago wallet balance')
ON CONFLICT (key, country_code) DO NOTHING;

ALTER TABLE public.checkout_fundings ENABLE ROW LEVEL SECURITY;

COMMIT;
