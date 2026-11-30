-- Minimal stand-in for the production base tables, used only by the *.pg.test.js suites.
-- Apply this, then migrations/20261128_bago2_foundations.sql, to a throwaway database.
CREATE TABLE public.profiles (id uuid primary key default gen_random_uuid(), first_name text, last_name text, email text, country text, kyc_status text default 'not_started', referral_code text, referred_by uuid, account_type text default 'individual', company_name text, trading_name text, image_url text, selected_avatar text, rating numeric, status text, created_at timestamptz default now());
CREATE TABLE public.wallet_accounts (id uuid primary key default gen_random_uuid(), user_id uuid unique, available_balance numeric not null default 0, escrow_balance numeric not null default 0, currency text default 'NGN', updated_at timestamptz);
CREATE TABLE public.wallet_transactions (id uuid primary key default gen_random_uuid(), wallet_id uuid, user_id uuid, request_id uuid, type text, amount numeric, currency text, status text, description text, metadata jsonb default '{}', created_at timestamptz default now());
CREATE TABLE public.trips (id uuid primary key default gen_random_uuid(), user_id uuid, from_location text, to_location text, from_country text, to_country text, departure_date timestamptz, arrival_date timestamptz, available_kg numeric, price_per_kg numeric, currency text, travel_means text, status text default 'active', created_at timestamptz default now());
CREATE TABLE public.shipment_requests (id uuid primary key default gen_random_uuid(), sender_id uuid, traveler_id uuid, trip_id uuid, amount numeric, currency text, status text, traveler_payout numeric, platform_commission numeric, sender_received boolean default false, created_at timestamptz default now(), updated_at timestamptz);
ALTER TABLE public.shipment_requests ADD COLUMN dispute jsonb;
ALTER TABLE public.trips ADD COLUMN travel_document_verified boolean;
ALTER TABLE public.wallet_transactions ADD COLUMN trip_id uuid;
ALTER TABLE public.shipment_requests ADD COLUMN payment_info jsonb;
ALTER TABLE public.shipment_requests ADD COLUMN tracking_number text;
ALTER TABLE public.trips ADD COLUMN updated_at timestamptz;
ALTER TABLE public.profiles ADD COLUMN preferred_currency text;

ALTER TABLE public.shipment_requests ADD COLUMN payment_status text;
