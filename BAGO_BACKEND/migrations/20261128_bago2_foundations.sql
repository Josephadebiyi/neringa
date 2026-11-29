-- Bago 2.0 foundations (additive only).
--
-- Adds: feature flags, configurable service-fee rules, the separate rewards
-- ledger and campaign budgets, vehicles and licence verification, location
-- coordinates / partner presence, and personal booking links.
--
-- Safe to run more than once. Nothing existing is renamed, dropped or
-- rewritten, so shipped app versions keep working. Every new behaviour is
-- behind a feature flag that starts disabled.
--
-- Rollback: see the bottom of this file.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Feature flags (per country, editable from admin without a release)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.feature_flags (
  key          TEXT NOT NULL,
  country_code TEXT NOT NULL DEFAULT '*',          -- ISO-3166 alpha-2, or '*' for all
  enabled      BOOLEAN NOT NULL DEFAULT FALSE,
  description  TEXT,
  updated_by   UUID,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (key, country_code)
);

INSERT INTO public.feature_flags (key, country_code, enabled, description) VALUES
  ('configurable_service_fee', '*', FALSE, 'Use fee_rules instead of the fixed 15% service fee'),
  ('rewards_v2',               '*', FALSE, 'Bago Rewards: KYC welcome credit, first-shipment credit, staged referral cash, cashback'),
  ('vehicles',                 '*', FALSE, 'My Vehicles and vehicle selection when posting a trip'),
  ('go_online',                '*', FALSE, 'Local partners can go online and appear in nearby search'),
  ('global_search',            '*', FALSE, 'Coordinate-based search and delivery category classification'),
  ('places_autocomplete',      '*', FALSE, 'Google Places address search through the backend proxy'),
  ('booking_links',            '*', FALSE, 'Personal Share & Book Me links (/book/{slug})')
ON CONFLICT (key, country_code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Service fee rules (most specific active rule wins)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fee_rules (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name               TEXT NOT NULL,
  fee_percent        NUMERIC(6,3) NOT NULL CHECK (fee_percent >= 0 AND fee_percent <= 100),
  country_code       TEXT,            -- traveller / route origin country
  currency           TEXT,
  city               TEXT,
  route_from_country TEXT,
  route_to_country   TEXT,
  delivery_category  TEXT,            -- local | intercity | international | intercontinental
  partner_id         UUID,            -- individual partner or logistics company
  campaign_id        UUID,
  starts_at          TIMESTAMPTZ,
  ends_at            TIMESTAMPTZ,
  is_active          BOOLEAN NOT NULL DEFAULT TRUE,
  created_by         UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fee_rules_active_idx ON public.fee_rules (is_active) WHERE is_active;

-- Global default for when the flag is switched on. Existing bookings are never
-- recalculated: each booking stores the percentage it was charged.
INSERT INTO public.fee_rules (name, fee_percent)
SELECT 'Global default', 20
WHERE NOT EXISTS (SELECT 1 FROM public.fee_rules WHERE name = 'Global default');

ALTER TABLE public.shipment_requests
  ADD COLUMN IF NOT EXISTS service_fee_percent NUMERIC(6,3),
  ADD COLUMN IF NOT EXISTS reward_credit_applied NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vehicle_snapshot JSONB;

-- ---------------------------------------------------------------------------
-- 3. Rewards: campaigns, budget reservations, credit ledger, referral cash
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.reward_campaigns (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                       TEXT NOT NULL,
  country_code               TEXT NOT NULL,        -- campaigns never apply across markets
  currency                   TEXT NOT NULL,
  status                     TEXT NOT NULL DEFAULT 'draft'
                               CHECK (status IN ('draft','active','paused','ended')),
  starts_at                  TIMESTAMPTZ,
  ends_at                    TIMESTAMPTZ,
  budget_total               NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (budget_total >= 0),
  welcome_credit             NUMERIC(14,2) NOT NULL DEFAULT 0,
  first_shipment_credit      NUMERIC(14,2) NOT NULL DEFAULT 0,
  cashback_percent           NUMERIC(6,3)  NOT NULL DEFAULT 0,
  cashback_max               NUMERIC(14,2),
  cashback_min_shipment      NUMERIC(14,2) NOT NULL DEFAULT 0,
  credit_expiry_days         INTEGER NOT NULL DEFAULT 180,
  max_redemption_fee_share   NUMERIC(5,4) NOT NULL DEFAULT 0.5
                               CHECK (max_redemption_fee_share >= 0 AND max_redemption_fee_share <= 1),
  -- [{"key":"first_shipment","cumulative_partner_charges":0,"cash":200}, ...]
  referral_milestones        JSONB NOT NULL DEFAULT '[]'::jsonb,
  referral_cash_hold_days    INTEGER NOT NULL DEFAULT 7,
  terms_url                  TEXT,
  created_by                 UUID,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One active campaign per market at a time keeps attribution unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS reward_campaigns_one_active_per_country
  ON public.reward_campaigns (country_code) WHERE status = 'active';

-- Every reward promise reserves budget first. A reservation that cannot fit in
-- the remaining budget is refused, so commitments can never exceed funding.
CREATE TABLE IF NOT EXISTS public.campaign_reservations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id      UUID NOT NULL REFERENCES public.reward_campaigns(id),
  user_id          UUID NOT NULL,
  kind             TEXT NOT NULL,
  amount           NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  spent            NUMERIC(14,2) NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'reserved'
                     CHECK (status IN ('reserved','spent','released')),
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaign_reservations_campaign_idx ON public.campaign_reservations (campaign_id, status);

-- Non-withdrawable shipping credits. Withdrawal code never reads this table.
-- A grant row carries what is left of it in `remaining`; redemptions consume
-- grants soonest-expiring first and write their own negative row.
CREATE TABLE IF NOT EXISTS public.reward_credit_entries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL,
  campaign_id      UUID REFERENCES public.reward_campaigns(id),
  reservation_id   UUID REFERENCES public.campaign_reservations(id),
  kind             TEXT NOT NULL CHECK (kind IN
                     ('welcome_credit','first_shipment_credit','cashback_credit','promo_credit',
                      'redemption','redemption_reversal','expiry','admin_adjustment')),
  amount           NUMERIC(14,2) NOT NULL,          -- positive grant, negative use
  remaining        NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (remaining >= 0),
  currency         TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'available'
                     CHECK (status IN ('pending','available','used','expired','reversed')),
  request_id       UUID,
  expires_at       TIMESTAMPTZ,
  idempotency_key  TEXT NOT NULL UNIQUE,
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reward_credit_entries_user_idx
  ON public.reward_credit_entries (user_id, status, expires_at);

-- Staged referral cash. One row per (referred user, milestone), enforced by
-- the unique key, so a milestone can only ever pay once.
CREATE TABLE IF NOT EXISTS public.referral_milestone_rewards (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id      UUID NOT NULL REFERENCES public.reward_campaigns(id),
  reservation_id   UUID REFERENCES public.campaign_reservations(id),
  referrer_id      UUID NOT NULL,
  referred_id      UUID NOT NULL,
  milestone_key    TEXT NOT NULL,
  amount           NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  currency         TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','available','held_for_review','reversed')),
  available_at     TIMESTAMPTZ,
  wallet_transaction_id UUID,
  trigger_request_id UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (referred_id, milestone_key)
);
CREATE INDEX IF NOT EXISTS referral_milestone_rewards_referrer_idx
  ON public.referral_milestone_rewards (referrer_id, status);

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS referral_name_consent BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------------------------------------------------------------------------
-- 4. Vehicles and driving licence verification
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.vehicle_catalog (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_type  TEXT NOT NULL,
  make          TEXT NOT NULL,
  model         TEXT NOT NULL,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (vehicle_type, make, model)
);

CREATE TABLE IF NOT EXISTS public.vehicles (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              UUID NOT NULL,
  vehicle_type         TEXT NOT NULL,   -- bicycle, e_bicycle, motorcycle, scooter, car, suv, van, truck, other
  make                 TEXT,
  model                TEXT,
  colour               TEXT,
  licence_plate        TEXT,
  photo_url            TEXT,
  usual_capacity       TEXT[] NOT NULL DEFAULT '{}',   -- small, medium, large, extra_large
  is_default           BOOLEAN NOT NULL DEFAULT FALSE,
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  verification_status  TEXT NOT NULL DEFAULT 'unverified'
                         CHECK (verification_status IN ('unverified','pending','verified','rejected')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vehicles_user_idx ON public.vehicles (user_id) WHERE is_active;
CREATE UNIQUE INDEX IF NOT EXISTS vehicles_one_default_per_user
  ON public.vehicles (user_id) WHERE is_default AND is_active;

-- Licence is verified once per account and reused across vehicles and trips.
CREATE TABLE IF NOT EXISTS public.driver_licence_verifications (
  user_id        UUID PRIMARY KEY,
  status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','verified','rejected','expired')),
  country_code   TEXT,
  expires_on     DATE,
  document_url   TEXT,
  reviewed_by    UUID,
  reviewed_at    TIMESTAMPTZ,
  review_notes   TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which documents a delivery activity needs, configurable per market.
CREATE TABLE IF NOT EXISTS public.verification_rules (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code       TEXT NOT NULL DEFAULT '*',
  transport_method   TEXT NOT NULL,     -- car, motorcycle, bus, flight, ...
  operating_role     TEXT NOT NULL DEFAULT 'driver' CHECK (operating_role IN ('driver','passenger')),
  delivery_category  TEXT NOT NULL DEFAULT '*',
  requires_licence   BOOLEAN NOT NULL DEFAULT FALSE,
  requires_vehicle_documents BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (country_code, transport_method, operating_role, delivery_category)
);
INSERT INTO public.verification_rules (country_code, transport_method, operating_role, delivery_category, requires_licence) VALUES
  ('*', 'car', 'driver', 'intercity', TRUE),
  ('*', 'car', 'driver', 'international', TRUE),
  ('*', 'car', 'driver', 'intercontinental', TRUE),
  ('*', 'suv', 'driver', 'intercity', TRUE),
  ('*', 'suv', 'driver', 'international', TRUE),
  ('*', 'van', 'driver', 'intercity', TRUE),
  ('*', 'van', 'driver', 'international', TRUE),
  ('*', 'truck', 'driver', 'intercity', TRUE),
  ('*', 'truck', 'driver', 'international', TRUE)
ON CONFLICT DO NOTHING;

ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS vehicle_id UUID,
  ADD COLUMN IF NOT EXISTS vehicle_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS operating_role TEXT,
  ADD COLUMN IF NOT EXISTS package_sizes TEXT[];

-- ---------------------------------------------------------------------------
-- 5. Locations: coordinates, saved addresses, regions, partner presence
-- ---------------------------------------------------------------------------
ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS from_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS from_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS to_lat   DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS to_lng   DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS from_place_id TEXT,
  ADD COLUMN IF NOT EXISTS to_place_id   TEXT,
  ADD COLUMN IF NOT EXISTS delivery_category TEXT;
CREATE INDEX IF NOT EXISTS trips_from_coords_idx ON public.trips (from_lat, from_lng) WHERE from_lat IS NOT NULL;
CREATE INDEX IF NOT EXISTS trips_to_coords_idx   ON public.trips (to_lat, to_lng)     WHERE to_lat IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.saved_addresses (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL,
  label          TEXT,
  formatted      TEXT NOT NULL,
  place_id       TEXT,
  lat            DOUBLE PRECISION,
  lng            DOUBLE PRECISION,
  country_code   TEXT,
  city           TEXT,
  building       TEXT,
  landmark       TEXT,
  instructions   TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saved_addresses_user_idx ON public.saved_addresses (user_id);

-- Local search radius per market. Most specific (country + city) wins.
CREATE TABLE IF NOT EXISTS public.service_regions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code       TEXT NOT NULL DEFAULT '*',
  city               TEXT NOT NULL DEFAULT '*',
  default_radius_km  NUMERIC(6,2) NOT NULL DEFAULT 3,
  max_radius_km      NUMERIC(6,2) NOT NULL DEFAULT 5,
  local_max_km       NUMERIC(8,2) NOT NULL DEFAULT 60,   -- trips shorter than this count as local
  bookings_enabled   BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (country_code, city)
);
INSERT INTO public.service_regions (country_code, city) VALUES ('*', '*') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.partner_presence (
  user_id            UUID PRIMARY KEY,
  is_online          BOOLEAN NOT NULL DEFAULT FALSE,
  lat                DOUBLE PRECISION,
  lng                DOUBLE PRECISION,
  vehicle_id         UUID,
  transport_method   TEXT,
  package_sizes      TEXT[] NOT NULL DEFAULT '{}',
  base_price         NUMERIC(14,2),
  price_currency     TEXT,
  quote_only         BOOLEAN NOT NULL DEFAULT FALSE,
  location_updated_at TIMESTAMPTZ,
  went_online_at     TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_presence_online_coords_idx
  ON public.partner_presence (lat, lng) WHERE is_online;

-- ---------------------------------------------------------------------------
-- 6. Share & Book Me links
-- ---------------------------------------------------------------------------
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS booking_slug TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS profiles_booking_slug_key
  ON public.profiles (lower(booking_slug)) WHERE booking_slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.link_events (
  id           BIGSERIAL PRIMARY KEY,
  link_type    TEXT NOT NULL CHECK (link_type IN ('trip','partner','referral')),
  target_id    TEXT NOT NULL,           -- trip id, partner slug or referral code
  event        TEXT NOT NULL CHECK (event IN ('visit','signup','booking','completed')),
  user_id      UUID,
  request_id   UUID,
  channel      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS link_events_target_idx ON public.link_events (link_type, target_id, event);

-- New tables follow the project rule that every public table has RLS on
-- (the backend connects with the service role, which bypasses RLS).
ALTER TABLE public.feature_flags              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fee_rules                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reward_campaigns           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaign_reservations      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reward_credit_entries      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_milestone_rewards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_catalog            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicles                   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_licence_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verification_rules         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saved_addresses            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_regions            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_presence           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.link_events                ENABLE ROW LEVEL SECURITY;

COMMIT;

-- Rollback (only if nothing has been written to the new tables yet):
--   DROP TABLE IF EXISTS public.link_events, public.partner_presence, public.service_regions,
--     public.saved_addresses, public.verification_rules, public.driver_licence_verifications,
--     public.vehicles, public.vehicle_catalog, public.referral_milestone_rewards,
--     public.reward_credit_entries, public.campaign_reservations, public.reward_campaigns,
--     public.fee_rules, public.feature_flags;
-- The added columns are nullable or defaulted and can stay; old code ignores them.
-- Prefer switching flags off over dropping tables once real data exists.
