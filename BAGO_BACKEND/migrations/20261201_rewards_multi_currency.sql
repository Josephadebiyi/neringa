-- Bago Rewards in every user's currency. Additive and idempotent.
-- Run after 20261130_local_trips_live_tracking.sql.
--
-- A campaign keeps its amounts and budget in its own currency (e.g. NGN).
-- Each credit is granted in the user's own currency, converted at the live
-- rate when it is granted; the rate is kept so spending is charged back to
-- the campaign budget in the campaign currency.

BEGIN;

-- Extra markets a campaign also covers ('*' = every market). The campaign's
-- own country_code still decides the one-active-campaign-per-market rule.
ALTER TABLE public.reward_campaigns
  ADD COLUMN IF NOT EXISTS extra_countries TEXT[] NOT NULL DEFAULT '{}';

-- User-currency units per 1 campaign-currency unit at grant time.
ALTER TABLE public.reward_credit_entries
  ADD COLUMN IF NOT EXISTS campaign_rate NUMERIC(24,12) NOT NULL DEFAULT 1 CHECK (campaign_rate > 0);

COMMIT;
