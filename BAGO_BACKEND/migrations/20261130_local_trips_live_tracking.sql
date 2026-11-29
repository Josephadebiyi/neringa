-- Bago 2.0: trips within a city, and live tracking for those deliveries.
-- Additive and idempotent. Run after 20261129_checkout_funding.sql.

-- If trips.travel_means is an enum in this database, add the new ways of
-- travelling to it (no-op when the column is plain text).
DO $$
DECLARE
  enum_name text;
  v text;
BEGIN
  SELECT t.typname INTO enum_name
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_type t ON t.oid = a.atttypid
  WHERE n.nspname = 'public' AND c.relname = 'trips' AND a.attname = 'travel_means' AND t.typtype = 'e';
  IF enum_name IS NOT NULL THEN
    FOREACH v IN ARRAY ARRAY['walking','bicycle','e_bicycle','scooter','motorcycle','car','suv','van','truck','bus','train','airplane','ship','other']
    LOOP
      EXECUTE format('ALTER TYPE public.%I ADD VALUE IF NOT EXISTS %L', enum_name, v);
    END LOOP;
  END IF;
END $$;

BEGIN;

INSERT INTO public.feature_flags (key, country_code, enabled, description) VALUES
  ('local_trips',              '*', FALSE, 'Travellers can post trips within one city (no travel document needed)'),
  ('local_trips_auto_approve', '*', FALSE, 'Same-city trips by KYC-verified users go live without admin review'),
  ('live_tracking',            '*', FALSE, 'Live map tracking, route alerts and problem reports for same-city deliveries')
ON CONFLICT (key, country_code) DO NOTHING;

-- Where the parcel is collected and delivered (set by the sender / traveller).
ALTER TABLE public.shipment_requests
  ADD COLUMN IF NOT EXISTS pickup_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS pickup_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS dropoff_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS dropoff_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS dropoff_address TEXT;

-- One live session per delivery while it is on the move.
CREATE TABLE IF NOT EXISTS public.delivery_tracking_sessions (
  request_id          UUID PRIMARY KEY,
  traveler_id         UUID NOT NULL,
  sender_id           UUID NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  pickup_lat          DOUBLE PRECISION,
  pickup_lng          DOUBLE PRECISION,
  dropoff_lat         DOUBLE PRECISION,
  dropoff_lng         DOUBLE PRECISION,
  last_lat            DOUBLE PRECISION,
  last_lng            DOUBLE PRECISION,
  last_speed_kmh      DOUBLE PRECISION,
  last_heading        DOUBLE PRECISION,
  last_at             TIMESTAMPTZ,
  remaining_km        DOUBLE PRECISION,
  eta_minutes         INTEGER,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at            TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_tracking_sessions_active_idx
  ON public.delivery_tracking_sessions (last_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.delivery_tracking_points (
  id           BIGSERIAL PRIMARY KEY,
  request_id   UUID NOT NULL,
  lat          DOUBLE PRECISION NOT NULL,
  lng          DOUBLE PRECISION NOT NULL,
  speed_kmh    DOUBLE PRECISION,
  heading      DOUBLE PRECISION,
  accuracy_m   DOUBLE PRECISION,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_tracking_points_request_idx
  ON public.delivery_tracking_points (request_id, recorded_at DESC);

-- Route alerts raised automatically (off route, stopped, signal lost, moving away).
CREATE TABLE IF NOT EXISTS public.delivery_alerts (
  id           BIGSERIAL PRIMARY KEY,
  request_id   UUID NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('off_route','moving_away','stopped','signal_lost')),
  details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  lat          DOUBLE PRECISION,
  lng          DOUBLE PRECISION,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at  TIMESTAMPTZ
);
-- At most one open alert of each kind per delivery.
CREATE UNIQUE INDEX IF NOT EXISTS delivery_alerts_one_open_per_kind
  ON public.delivery_alerts (request_id, kind) WHERE resolved_at IS NULL;

-- Problems reported by the sender (or traveller) during a delivery.
CREATE TABLE IF NOT EXISTS public.delivery_reports (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   UUID NOT NULL,
  reporter_id  UUID NOT NULL,
  reason       TEXT NOT NULL CHECK (reason IN ('off_route','not_moving','unreachable','unsafe','package_issue','other')),
  details      TEXT,
  lat          DOUBLE PRECISION,
  lng          DOUBLE PRECISION,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewing','resolved')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_reports_open_idx ON public.delivery_reports (status, created_at DESC);

ALTER TABLE public.delivery_tracking_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_tracking_points   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_alerts            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_reports           ENABLE ROW LEVEL SECURITY;

COMMIT;
