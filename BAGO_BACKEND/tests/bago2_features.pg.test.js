// Postgres integration tests for nearby search, vehicles, licences, booking
// links and fee resolution. Runs only with BAGO_TEST_PG_URL (see
// rewards_engine.pg.test.js).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

const PG_URL = process.env.BAGO_TEST_PG_URL;
const pool = PG_URL ? new pg.Pool({ connectionString: PG_URL, max: 10 }) : null;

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

const geo = await import('../services/geoService.js');
const vehicles = await import('../services/vehicleService.js');
const links = await import('../services/bookingLinks.js');
const fees = await import('../services/feeRules.js');
const flags = await import('../services/featureFlags.js');

const d = PG_URL ? describe : describe.skip;
const q = async (t, p) => (await pool.query(t, p)).rows;

async function user(fields = {}) {
  const [p] = await q(
    `INSERT INTO public.profiles (first_name, country, kyc_status, rating) VALUES ($1, $2, $3, $4) RETURNING id`,
    [fields.name || 'Ada', fields.country || 'Nigeria', fields.kyc || 'approved', fields.rating ?? 4.8],
  );
  return p.id;
}

d('Bago 2.0 features (Postgres)', () => {
  afterAll(async () => { await pool?.end(); });
  beforeEach(async () => {
    await q(`TRUNCATE public.partner_presence, public.vehicles, public.driver_licence_verifications, public.link_events,
             public.shipment_requests, public.trips, public.profiles CASCADE`);
    await q(`UPDATE public.feature_flags SET enabled = FALSE`);
    flags.__resetFeatureFlagCache();
  });

  it('finds online partners within 3 km, sorted by distance, and hides stale or offline ones', async () => {
    const pickup = { lat: 6.4474, lng: 3.4723 }; // Lekki
    const near = await user({ name: 'Near' });
    const mid = await user({ name: 'Mid' });
    const far = await user({ name: 'Far' });
    const stale = await user({ name: 'Stale' });
    const offline = await user({ name: 'Offline' });
    const unverified = await user({ name: 'NoKyc', kyc: 'pending' });
    await geo.setPresence(near, { online: true, lat: 6.4480, lng: 3.4730, basePrice: 2500, priceCurrency: 'NGN' });
    await geo.setPresence(mid, { online: true, lat: 6.4650, lng: 3.4723, quoteOnly: true }); // ~1.96 km
    await geo.setPresence(far, { online: true, lat: 6.4474, lng: 3.5100 });                 // ~4.2 km
    await geo.setPresence(stale, { online: true, lat: 6.4475, lng: 3.4724 });
    await q(`UPDATE public.partner_presence SET location_updated_at = now() - interval '20 minutes' WHERE user_id = $1`, [stale]);
    await geo.setPresence(offline, { online: true, lat: 6.4475, lng: 3.4724 });
    await geo.setPresence(offline, { online: false });
    await geo.setPresence(unverified, { online: true, lat: 6.4475, lng: 3.4724 });

    const three = await geo.findNearbyPartners({ ...pickup, radiusKm: 3 });
    expect(three.partners.map((p) => p.name)).toEqual(['Near', 'Mid']);
    expect(three.partners[0].price).toEqual({ amount: 2500, currency: 'NGN' });
    expect(three.partners[1].quoteOnly).toBe(true);
    expect(three.partners[0]).not.toHaveProperty('lat');
    // Only a snapped position is shared: never the exact one.
    for (const p of three.partners) {
      expect(Math.abs(p.approx.lat * 500 - Math.round(p.approx.lat * 500))).toBeLessThan(1e-6); // on the 0.002° grid
      expect(Math.abs(p.approx.lng * 500 - Math.round(p.approx.lng * 500))).toBeLessThan(1e-6);
    }
    expect(Math.abs(three.partners[1].approx.lng - 3.4723)).toBeLessThanOrEqual(0.001); // 3.4723 snaps to 3.472

    const five = await geo.findNearbyPartners({ ...pickup, radiusKm: 5 });
    expect(five.partners.map((p) => p.name)).toEqual(['Near', 'Mid', 'Far']);

    // Requests above the market's maximum are clamped to it.
    const tooFar = await geo.findNearbyPartners({ ...pickup, radiusKm: 50, maxRadiusKm: 5 });
    expect(tooFar.radiusKm).toBe(5);

    // Stale presence gets switched off by the job.
    expect(await geo.expireStalePresence()).toBe(0); // 20 min is excluded from search but kept until 30 min
    await q(`UPDATE public.partner_presence SET location_updated_at = now() - interval '31 minutes' WHERE user_id = $1`, [stale]);
    expect(await geo.expireStalePresence()).toBe(1);
  });

  it('saves vehicles once, keeps one default, and snapshots them', async () => {
    const id = await user();
    const corolla = await vehicles.addVehicle(id, { vehicleType: 'car', make: 'Toyota', model: 'Corolla', colour: 'Silver' });
    const sprinter = await vehicles.addVehicle(id, { vehicleType: 'van', make: 'Mercedes-Benz', model: 'Sprinter', colour: 'Black', isDefault: true });
    expect(corolla.isDefault).toBe(true); // first vehicle becomes default
    let list = await vehicles.listVehicles(id);
    expect(list.filter((v) => v.isDefault).map((v) => v.label)).toEqual(['Mercedes-Benz Sprinter']);
    expect(list[0].illustration).toEqual({ type: 'van', colour: 'Black', isIllustration: true });

    const snap = vehicles.vehicleSnapshot(await vehicles.getVehicle(id, corolla.id));
    await vehicles.updateVehicle(id, corolla.id, { colour: 'Red', licencePlate: 'LAG 1' });
    expect(snap.colour).toBe('Silver'); // the stored snapshot is unaffected by later edits

    await vehicles.removeVehicle(id, sprinter.id);
    list = await vehicles.listVehicles(id);
    expect(list.map((v) => [v.label, v.isDefault])).toEqual([['Toyota Corolla', true]]);

    const other = await user({ name: 'Other' });
    await expect(vehicles.updateVehicle(other, corolla.id, { colour: 'Blue' })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('asks for a licence only for drivers on long trips, and reuses a verified one', async () => {
    const id = await user();
    expect(await vehicles.licenceRequirement(id, { transportMethod: 'bus', operatingRole: 'passenger', deliveryCategory: 'intercity' }))
      .toMatchObject({ required: false });
    expect(await vehicles.licenceRequirement(id, { transportMethod: 'car', deliveryCategory: 'local' }))
      .toMatchObject({ required: false });
    expect(await vehicles.licenceRequirement(id, { transportMethod: 'car', deliveryCategory: 'intercity' }))
      .toMatchObject({ required: true, satisfied: false, status: 'missing' });

    await vehicles.submitDriverLicence(id, { documentUrl: 'https://res.cloudinary.com/x/licence.jpg', expiresOn: '2030-01-01' });
    await q(`UPDATE public.driver_licence_verifications SET status = 'verified' WHERE user_id = $1`, [id]);
    expect(await vehicles.licenceRequirement(id, { transportMethod: 'van', deliveryCategory: 'international' }))
      .toMatchObject({ required: true, satisfied: true });

    // A second upload cannot replace a verified licence.
    const again = await vehicles.submitDriverLicence(id, { documentUrl: 'https://res.cloudinary.com/x/other.jpg', expiresOn: '2031-01-01' });
    expect(again).toMatchObject({ status: 'verified', alreadyVerified: true });
    const [row] = await q(`SELECT document_url FROM public.driver_licence_verifications WHERE user_id = $1`, [id]);
    expect(row.document_url).toContain('licence.jpg');
  });

  it('creates unique booking links and only shows open, verified trips', async () => {
    const a = await user({ name: 'Tolu' });
    const b = await user({ name: 'Tolu' });
    const la = await links.ensureBookingSlug(a);
    const lb = await links.ensureBookingSlug(b);
    expect(la.slug).toBe('tolu');
    expect(lb.slug).toMatch(/^tolu-[a-z0-9]{1,4}$/);
    expect(await links.ensureBookingSlug(a)).toEqual(la);
    await expect(links.changeBookingSlug(b, 'tolu')).rejects.toMatchObject({ statusCode: 409 });

    await q(`ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS travel_document_verified boolean`);
    await q(`INSERT INTO public.trips (user_id, from_location, to_location, departure_date, available_kg, price_per_kg, currency, status, travel_document_verified)
             VALUES ($1, 'Lagos', 'London', now() + interval '5 days', 10, 12, 'GBP', 'active', true),
                    ($1, 'Lagos', 'Paris',  now() + interval '5 days', 10, 12, 'EUR', 'active', false),
                    ($1, 'Lagos', 'Accra',  now() - interval '5 days', 10, 12, 'GHS', 'active', true)`, [a]);
    const page = await links.getPublicPartner('TOLU');
    expect(page).toMatchObject({ name: 'Tolu', verified: true });
    expect(page.trips.map((t) => t.to)).toEqual(['London']);
    expect(page).not.toHaveProperty('email');
    expect(await links.getPublicPartner('nobody-here')).toBe(null);
  });

  it('keeps the 15% fee until the flag is on, then applies the rule', async () => {
    expect(await fees.resolveServiceFeePercent({ country: 'Nigeria' })).toMatchObject({ percent: 15, source: 'legacy_fixed' });
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key = 'configurable_service_fee' AND country_code = '*'`);
    flags.__resetFeatureFlagCache();
    expect(await fees.resolveServiceFeePercent({ country: 'Nigeria' })).toMatchObject({ percent: 20, source: 'fee_rule' });

    // Market override: flag off for Spain only.
    await flags.setFeatureFlag({ key: 'configurable_service_fee', countryCode: 'Spain', enabled: false });
    expect(await fees.resolveServiceFeePercent({ country: 'Spain' })).toMatchObject({ percent: 15 });
    await q(`DELETE FROM public.feature_flags WHERE country_code = 'ES'`);
  });
});
