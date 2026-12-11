create table if not exists public.trip_listing_quotes (
 trip_id uuid not null references public.trips(id) on delete cascade,
 currency text not null,
 rate_key text not null,
 quote jsonb not null,
 expires_at timestamptz not null,
 primary key (trip_id, currency)
);
alter table public.trip_listing_quotes enable row level security;
