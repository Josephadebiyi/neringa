import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

const PG_URL = process.env.BAGO_TEST_PG_URL;
const pool = PG_URL ? new pg.Pool({ connectionString: PG_URL, max: 5 }) : null;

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

const { checkTripRules, routeKind, normalizeTransport, publicTripRules } = await import('../lib/trips/tripRules.js');
const { validateTripInput } = await import('../lib/trips/validateTripInput.js');
const tracking = await import('../services/liveTracking.js');

afterAll(async () => { await pool?.end(); });

const lagos = { fromLocation: 'Lagos', fromCountry: 'Nigeria', toLocation: 'Lagos', toCountry: 'Nigeria' };
const lagosAbuja = { ...lagos, toLocation: 'Abuja' };
const lagosLondon = { ...lagos, toLocation: 'London', toCountry: 'United Kingdom' };

describe('trip kinds and transport rules', () => {
  it('works out the kind from the route', () => {
    expect(routeKind(lagos)).toBe('local');
    expect(routeKind(lagosAbuja)).toBe('intercity');
    expect(routeKind(lagosLondon)).toBe('international');
  });

  it('allows a same-city trip by motorcycle with no trip proof', () => {
    const r = checkTripRules({ tripKind: 'local', travelMeans: 'Motorbike', availableKg: 20, ...lagos });
    expect(r).toMatchObject({ kind: 'local', transport: 'motorcycle', proofRequired: false });
    // and the old same-city block is lifted only for these trips
    const base = { ...lagos, departureDate: '2026-12-01', availableKg: 20, travelMeans: 'motorcycle', pricePerKg: 100, currency: 'NGN' };
    expect(validateTripInput(base).error.body.message).toMatch(/different cities/);
    expect(validateTripInput({ ...base, allowSameCity: true }).error).toBeUndefined();
  });

  it('rejects a kind that does not match the route', () => {
    expect(checkTripRules({ tripKind: 'local', travelMeans: 'car', availableKg: 5, ...lagosAbuja }).error.body.errorType)
      .toBe('TRIP_KIND_MISMATCH');
    expect(checkTripRules({ tripKind: 'intercity', travelMeans: 'car', availableKg: 5, ...lagosLondon }).error.body.errorType)
      .toBe('TRIP_KIND_MISMATCH');
  });

  it('only offers transport that fits the kind of trip', () => {
    expect(checkTripRules({ tripKind: 'local', travelMeans: 'flight', availableKg: 5, ...lagos }).error.body.errorType)
      .toBe('TRANSPORT_NOT_ALLOWED');
    expect(checkTripRules({ tripKind: 'international', travelMeans: 'bicycle', availableKg: 5, ...lagosLondon }).error.body.errorType)
      .toBe('TRANSPORT_NOT_ALLOWED');
    expect(checkTripRules({ tripKind: 'international', travelMeans: 'plane', availableKg: 20, ...lagosLondon }))
      .toMatchObject({ transport: 'flight', proofRequired: true });
  });

  it('caps kg by transport, but not for logistics companies', () => {
    expect(checkTripRules({ tripKind: 'local', travelMeans: 'bicycle', availableKg: 16, ...lagos }).error.body)
      .toMatchObject({ errorType: 'CAPACITY_TOO_HIGH', maxKg: 15 });
    expect(checkTripRules({ tripKind: 'international', travelMeans: 'flight', availableKg: 60, ...lagosLondon }).error.body.maxKg).toBe(46);
    expect(checkTripRules({ tripKind: 'international', travelMeans: 'flight', availableKg: 600, isBusiness: true, ...lagosLondon }).error).toBeUndefined();
  });

  it('understands what older apps send', () => {
    expect(normalizeTransport('Plane')).toBe('flight');
    expect(normalizeTransport('boat')).toBe('ship');
    expect(normalizeTransport('spaceship')).toBe(null);
    expect(publicTripRules().transports.find((t) => t.key === 'walking')).toMatchObject({ kinds: ['local'], maxKg: 5 });
  });
});

describe('route alerts (pure)', () => {
  // Lekki -> Ikeja
  const pickup = { lat: 6.4474, lng: 3.4723 };
  const dropoff = { lat: 6.6018, lng: 3.3515 };
  const t0 = new Date('2026-11-28T10:00:00Z').getTime();
  const at = (min) => new Date(t0 + min * 60_000);
  const lerp = (f) => ({ lat: pickup.lat + (dropoff.lat - pickup.lat) * f, lng: pickup.lng + (dropoff.lng - pickup.lng) * f });

  it('no alerts while heading to the drop-off, with a sensible ETA', () => {
    const points = [0, 1, 2, 3, 4, 5, 6].map((m) => ({ ...lerp(m / 30), at: at(m) }));
    const r = tracking.assessProgress({ pickup, dropoff, points, now: at(6) });
    expect(r.alerts).toEqual([]);
    expect(r.remainingKm).toBeGreaterThan(15);
    expect(r.etaMinutes).toBeGreaterThan(10);
    expect(r.etaMinutes).toBeLessThan(90);
  });

  it('flags going far outside the route corridor', () => {
    const points = [{ ...lerp(0.3), at: at(0) }, { lat: 6.40, lng: 3.65, at: at(1) }]; // toward Ajah, far east
    const r = tracking.assessProgress({ pickup, dropoff, points, now: at(1) });
    expect(r.alerts.map((a) => a.kind)).toContain('off_route');
  });

  it('flags moving away from the drop-off for several minutes', () => {
    const points = [0, 1, 2, 3, 4, 5].map((m) => ({ ...lerp(0.5 - m * 0.04), at: at(m) }));
    const r = tracking.assessProgress({ pickup, dropoff, points, now: at(5) });
    expect(r.alerts.map((a) => a.kind)).toContain('moving_away');
  });

  it('flags a long stop away from pickup and drop-off, but not at them', () => {
    const still = (p) => Array.from({ length: 11 }, (_, m) => ({ ...p, at: at(m) }));
    expect(tracking.assessProgress({ pickup, dropoff, points: still(lerp(0.5)), now: at(10) }).alerts.map((a) => a.kind))
      .toContain('stopped');
    expect(tracking.assessProgress({ pickup, dropoff, points: still(dropoff), now: at(10) }).alerts.map((a) => a.kind))
      .not.toContain('stopped');
  });

  it('flags lost signal', () => {
    const r = tracking.assessProgress({ pickup, dropoff, points: [{ ...lerp(0.2), at: at(0) }], now: at(5) });
    expect(r.alerts.map((a) => a.kind)).toContain('signal_lost');
  });
});

const d = PG_URL ? describe : describe.skip;
d('live tracking session (Postgres)', () => {
  const q = async (t, p) => (await pool.query(t, p)).rows;
  let ids;
  beforeEach(async () => {
    await q(`TRUNCATE public.delivery_tracking_sessions, public.delivery_tracking_points, public.delivery_alerts, public.delivery_reports,
             public.shipment_requests, public.trips, public.profiles CASCADE`);
    const [s] = await q(`INSERT INTO public.profiles (first_name) VALUES ('Ada') RETURNING id`);
    const [t] = await q(`INSERT INTO public.profiles (first_name) VALUES ('Tunde') RETURNING id`);
    const [trip] = await q(`INSERT INTO public.trips (user_id, from_location, to_location, delivery_category, vehicle_snapshot)
      VALUES ($1, 'Lagos', 'Lagos', 'local', '{"vehicleType":"motorcycle","make":"Bajaj","colour":"Red","licencePlate":"LAG-1"}') RETURNING id`, [t.id]);
    const [r] = await q(`INSERT INTO public.shipment_requests (sender_id, traveler_id, trip_id, status, dropoff_lat, dropoff_lng)
      VALUES ($1, $2, $3, 'package_received', 6.6018, 3.3515) RETURNING id`, [s.id, t.id, trip.id]);
    ids = { sender: s.id, traveler: t.id, request: r.id };
  });

  it('runs a delivery: start, positions, alert, report, end', async () => {
    await expect(tracking.startTracking({ requestId: ids.request, userId: ids.sender, lat: 6.45, lng: 3.47 }))
      .rejects.toMatchObject({ statusCode: 403 });
    await tracking.startTracking({ requestId: ids.request, userId: ids.traveler, lat: 6.4474, lng: 3.4723 });
    await tracking.recordPosition({ requestId: ids.request, userId: ids.traveler, lat: 6.48, lng: 3.45, speedKmh: 25 });

    let view = await tracking.getTrackingView({ requestId: ids.request, userId: ids.sender });
    expect(view).toMatchObject({ live: true, isLocal: true, statusLabel: 'Parcel picked up' });
    expect(view.path).toHaveLength(2);
    expect(view.etaMinutes).toBeGreaterThan(0);
    expect(view.traveler.vehicle).toMatchObject({ make: 'Bajaj', licencePlate: 'LAG-1' });
    // The traveller's own view does not need their plate; strangers see nothing.
    expect((await tracking.getTrackingView({ requestId: ids.request, userId: ids.traveler })).traveler.vehicle.licencePlate).toBeUndefined();
    await expect(tracking.getTrackingView({ requestId: ids.request, userId: crypto.randomUUID() })).rejects.toMatchObject({ statusCode: 404 });

    // Way off route -> one open alert, raised once.
    const off = await tracking.recordPosition({ requestId: ids.request, userId: ids.traveler, lat: 6.40, lng: 3.70 });
    expect(off.newAlerts).toContain('off_route');
    const again = await tracking.recordPosition({ requestId: ids.request, userId: ids.traveler, lat: 6.40, lng: 3.71 });
    expect(again.newAlerts).not.toContain('off_route');
    view = await tracking.getTrackingView({ requestId: ids.request, userId: ids.sender });
    expect(view.alerts.filter((a) => a.open).map((a) => a.kind)).toContain('off_route');

    // Back on route -> alert resolves.
    await tracking.recordPosition({ requestId: ids.request, userId: ids.traveler, lat: 6.52, lng: 3.41 });
    view = await tracking.getTrackingView({ requestId: ids.request, userId: ids.sender });
    expect(view.alerts.find((a) => a.kind === 'off_route').open).toBe(false);

    const report = await tracking.reportProblem({ requestId: ids.request, userId: ids.sender, reason: 'off_route', details: 'Went to Ajah' });
    const dup = await tracking.reportProblem({ requestId: ids.request, userId: ids.sender, reason: 'off_route' });
    expect(dup).toMatchObject({ id: report.id, duplicate: true });

    // Inaccurate GPS fixes are ignored.
    expect(await tracking.recordPosition({ requestId: ids.request, userId: ids.traveler, lat: 6.0, lng: 3.0, accuracyM: 2000 }))
      .toEqual({ ignored: true });

    await tracking.stopTracking({ requestId: ids.request, userId: ids.traveler });
    await expect(tracking.recordPosition({ requestId: ids.request, userId: ids.traveler, lat: 6.5, lng: 3.4 }))
      .rejects.toMatchObject({ code: 'NOT_TRACKING' });
  });

  it('refuses tracking for long-distance trips and finished deliveries', async () => {
    await q(`UPDATE public.trips SET delivery_category = 'international'`);
    await expect(tracking.startTracking({ requestId: ids.request, userId: ids.traveler, lat: 6.45, lng: 3.47 }))
      .rejects.toMatchObject({ code: 'NOT_LOCAL' });
    await q(`UPDATE public.trips SET delivery_category = 'local'`);
    await q(`UPDATE public.shipment_requests SET status = 'completed'`);
    await expect(tracking.startTracking({ requestId: ids.request, userId: ids.traveler, lat: 6.45, lng: 3.47 }))
      .rejects.toMatchObject({ code: 'NOT_ACTIVE' });
  });

  it('flags a courier whose phone went quiet, and ends sessions for finished deliveries', async () => {
    await tracking.startTracking({ requestId: ids.request, userId: ids.traveler, lat: 6.4474, lng: 3.4723 });
    await q(`UPDATE public.delivery_tracking_sessions SET last_at = now() - interval '5 minutes'`);
    expect(await tracking.checkSilentDeliveries()).toEqual([ids.request]);
    expect(await tracking.checkSilentDeliveries()).toEqual([]);
    await q(`UPDATE public.shipment_requests SET status = 'completed'`);
    await tracking.checkSilentDeliveries();
    const [s] = await q(`SELECT status FROM public.delivery_tracking_sessions`);
    expect(s.status).toBe('ended');
  });
});
