# Bago 2.0 backend foundations

Everything here is additive and behind feature flags that start **off**. With
all flags off, the backend behaves as before, apart from the referral change
described under "Behaviour change".

## Behaviour change (Phase 0)

Referral cash is **no longer paid at sign-up or when a booking is paid for**.
Before this change, a sign-up with a referral code paid ₦2,000 withdrawable
cash to both people before KYC, and the shipment bonus was paid at payment
time, so refunds kept it.

- Removed: `applyReferralSignupReward` calls in `controllers/postgresUserController.js`
  (email and Google sign-up) and `applyReferralShipmentReward` at booking in
  `controllers/postgresRequestController.js`.
- Referral attribution (`profiles.referred_by`) is still recorded.
- Until `rewards_v2` is switched on for a market, referrals earn nothing.
- Rewards already paid are untouched.

## Apply

1. Back up the database.
2. Run `migrations/20261128_bago2_foundations.sql`, then
   `migrations/20261129_checkout_funding.sql`, in the Supabase SQL editor.
   Both are idempotent. A rollback note is at the bottom of the first.
3. Deploy the backend. New cron jobs start but do nothing while flags are off.

## Feature flags (`public.feature_flags`, admin: `PUT /api/Adminbaggo/v2/flags`)

| Flag | Turns on |
|---|---|
| `configurable_service_fee` | `fee_rules` instead of the fixed 15%. Seeded rule: global 20%. Each booking stores `service_fee_percent`. |
| `rewards_v2` | Welcome credit after KYC, first-shipment credit, cashback, staged referral cash. Needs an active campaign. |
| `vehicles` | My Vehicles, licence rules. |
| `go_online` | Partner presence and nearby search. |
| `global_search` | Delivery classification and saved addresses. |
| `places_autocomplete` | Worldwide Photon address search; Geoapify and Google remain explicit opt-in alternatives. |
| `booking_links` | `/book/{slug}` links. **Keep off until an app version that handles `/book/` links is released**: Android opens every sendwithbago.com link in the app, and shipped apps ignore `/book/`. |

A row with a country code (`NG`) overrides the global `*` row.

## Rewards rules (services/rewardsEngine.js)

- Credits live in `reward_credit_entries`, never in `wallet_accounts`. They can
  only be spent on the service fee, at most `max_redemption_fee_share`
  (default 50%), in the campaign currency.
- Every promise reserves campaign budget first, with the campaign row locked.
  When the budget is used up, new promises stop and existing ones are honoured.
  The budget cannot be lowered below what is already committed.
- Referral cash is queued per milestone (unique per referred user) and paid
  into the wallet by the release job after `referral_cash_hold_days`, only if
  the shipment is still completed and has no open dispute. Shipments the
  referrer delivered themselves don't count.
- Every grant has an idempotency key; tests run 20 parallel claims and get one.

Example Nigeria campaign (admin: `POST /api/Adminbaggo/v2/campaigns`, then set `status` to `active`):

```json
{
  "name": "Nigeria launch", "country_code": "NG", "currency": "NGN", "budget_total": 1500000,
  "welcome_credit": 2000, "first_shipment_credit": 1000, "cashback_percent": 2,
  "credit_expiry_days": 180, "max_redemption_fee_share": 0.5, "referral_cash_hold_days": 7,
  "referral_milestones": [
    { "key": "first_shipment", "cumulative_partner_charges": 0, "cash": 200 },
    { "key": "charges_10k", "cumulative_partner_charges": 10000, "cash": 300 },
    { "key": "charges_20k", "cumulative_partner_charges": 20000, "cash": 500 }
  ]
}
```

## Paying with credits and wallet balance (migrations/20261129_checkout_funding.sql)

Flutterwave (`POST /api/payments/flutterwave/initialize`) and Stripe
(`POST /api/payments/create-intent`) accept `useCredits: true` and/or
`useWallet: true` for a new booking, plus an optional `walletAmount` (the most
the sender wants taken from their withdrawable wallet; omitted = as much as needed). Both default to false, so shipped apps
are unaffected. Not available for additional-weight top-ups yet.

- Order: credits first (at most 50% of Bago's fee, campaign currency only),
  then wallet balance (wallet currency must equal checkout currency), then the card.
- The processor is asked for the remainder only. A remainder below the
  processor minimum is moved to the wallet or left at the minimum.
- If credits and wallet cover everything, the response has
  `fullyFunded: true, paymentProvider: 'bago_wallet', reference`; the app then
  calls `/RequestPackage` with that provider and reference. No card step.
- Credits and wallet money are taken when checkout starts (row locks, so
  parallel checkouts cannot double-spend), recorded in `checkout_fundings`, and:
  - used by the booking (`consumed`), or
  - returned if the processor step fails, or by the expiry job (30 min for
    wallet-only, 6 h for card checkouts) **only after confirming the card
    payment did not go through**, or
  - returned on a full refund (`refunded`). Partial refunds return only the card part.
- A card payment confirmed after its hold was released re-takes the funds; if
  that is impossible the booking still stands and the row is `needs_review`.
- The traveller is never affected: escrow is the full traveller payout from the server quote.
- Booking amounts now come from the server quote stored with the checkout, not from the client.
- Read-only preview for the pay screen: `POST /api/bago/v2/checkout/funding-options`.
- Flag: `wallet_checkout` (wallet part). Credits follow `rewards_v2`.

### Security fix in the same change

`/RequestPackage` used to skip payment verification for any provider name
other than `stripe` or `flutterwave` and still hold escrow, so a made-up
provider and reference created a "paid" shipment. Only `stripe`,
`flutterwave` and `bago_wallet` are accepted now. This applies immediately on deploy.

## App endpoints (`/api/bago/v2`, login required unless marked public)

`GET /features` · `GET /places/autocomplete` · `GET /places/details` ·
`POST /search/classify` · `GET|POST /addresses` · `DELETE /addresses/:id` ·
`GET /nearby?lat&lng&radiusKm&sort&size` · `POST /presence` · `POST /presence/ping` ·
`GET /vehicles/options` · `GET /vehicles/catalog` · `GET|POST /vehicles` ·
`PATCH|DELETE /vehicles/:id` · `GET /licence/requirement` · `POST /licence` ·
`GET /rewards` · `GET /rewards/referrals` · `GET /rewards/redemption-quote` ·
`PUT /rewards/name-consent` · `GET|PUT /booking-link` ·
public `GET /public/book/:slug` · public `POST /public/link-visit`

## Admin endpoints (`/api/Adminbaggo/v2`)

`flags`, `fee-rules`, `campaigns`, `referral-rewards` (+ `/:id/reverse`, `/:id/release`),
`licences` (+ `/:id/review`), `regions`, `vehicle-catalog`, `link-stats`, `places-usage`.
Each needs an admin permission and is written to the audit log.

## Environment variables

| Name | Needed for |
|---|---|
| `GEOAPIFY_API_KEY` | Server-only Geoapify key for worldwide autocomplete and place details. |
| `ADDRESS_SEARCH_PROVIDER` | Default `geoapify`. Set `google` only to roll back to the previous provider. |
| `ADDRESS_SEARCH_DAILY_CAP` | Optional per-process cap, default 20000 requests/day. For multiple backend replicas use the provider account quota as the global ceiling. |
| `PUBLIC_WEB_URL` | Optional, default `https://sendwithbago.com`, used in booking links. |

## Tests

`npx vitest run` runs everything; Postgres tests are skipped. To run them, point
`BAGO_TEST_PG_URL` at a throwaway database with `tests/fixtures/bago2_stub_schema.sql`
and then the migration applied:

```
BAGO_TEST_PG_URL=postgres://postgres@127.0.0.1:54329/bagotest npx vitest run --no-file-parallelism
```

## Same-city trips and live tracking (migrations/20261130_local_trips_live_tracking.sql)

- Flags: `local_trips`, `local_trips_auto_approve`, `live_tracking`.
- New apps send `tripKind` (`local` | `intercity` | `international`) when posting
  a trip. Rules (allowed transport per kind, kg limits, driver vs passenger)
  live in `lib/trips/tripRules.js` and are served at `GET /api/bago/v2/trip-rules`.
  Same-city trips need no travel document. Older apps keep the old rules.
- Tracking: `POST /tracking/:id/start|ping|stop|report`, `PUT /tracking/:id/destination`,
  `GET /tracking/:id`. The courier's phone sends GPS every ~5 s (also with
  the screen locked); the sender's map refreshes every 5 s and gets
  `delivery_tracking` socket events. Alerts: off_route, moving_away, stopped,
  signal_lost (push to sender). Reports: admin `GET /api/Adminbaggo/v2/delivery-reports`.
- Route alerts and arrival time need a drop-off: the sender pins it from
  the live map (Pin it / Change drop-off).

## App build settings (bago_new_design_app)

| dart-define | Purpose |
|---|---|
| `MAPTILER_API_KEY` | Flutter build definition: MapTiler public client key. Restrict usage in the MapTiler dashboard. |
| `MAPTILER_MAP_ID` | Optional Flutter build definition, default `streets-v4`. |
| `MAP_TILE_URL` | Optional explicit tile-template override. Default: OpenStreetMap standard tiles, with an HTTP-aware disk cache and required attribution. No API key needed. |
| `MAP_TILE_ATTRIBUTION` | Credit shown on the map, as the provider requires. |

Background location is declared for iOS (`UIBackgroundModes: location`) and
Android (`FOREGROUND_SERVICE_LOCATION`). App Store review asks why: the
answer is "live delivery tracking while a courier is delivering a parcel".


### Key-free maps and address search

The default backend address provider is Photon (`ADDRESS_SEARCH_PROVIDER=photon`). Enable `places_autocomplete`. No address API key is required. `PHOTON_BASE_URL` can point to a self-hosted or managed instance; the public endpoint is rate limited locally to one request per second and 1,000 requests per process per day. These public services have usage limits and no production SLA.

Flutter defaults to OpenStreetMap raster tiles (`MAP_PROVIDER=osm`) using flutter_map. No MapTiler key is required. Tiles are cached on disk with HTTP expiry support; bulk downloads and prefetch are disabled. Required OpenStreetMap attribution remains visible. Set `MAP_TILE_URL` to a suitable tile service for higher traffic. Explicit `MAP_PROVIDER=maptiler` retains the optional MapTiler integration and required credits.

Deploy the backend changes and rebuild the app to activate both defaults. Test area/address choices and live GPS sharing between two authorised accounts before production rollout. GPS and delivery permissions remain enforced by the existing backend. These services do not provide traffic-aware road routing automatically.
