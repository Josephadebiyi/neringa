// HTTP-level test of the Bago 2.0 routers against Postgres. Runs only with
// BAGO_TEST_PG_URL. Auth is replaced by a header so the test can act as any user.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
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
vi.mock('../Auth/UserAuthentication.js', () => ({
  isAuthenticated: async (req, res, next) => {
    const id = req.get('x-test-user');
    if (!id) return res.status(401).json({ success: false });
    const row = (await pool.query('SELECT * FROM public.profiles WHERE id = $1', [id])).rows[0];
    req.user = { id: row.id, country: row.country, kycStatus: row.kyc_status };
    return next();
  },
}));
vi.mock('../Auth/AdminAuthentication.js', () => ({
  adminAuthenticated: (req, res, next) => {
    const role = req.get('x-test-admin');
    if (!role) return res.status(401).json({ success: false });
    req.admin = { id: crypto.randomUUID(), role, permissions: role === 'super' ? ['settings.manage', 'promos.manage'] : [] };
    return next();
  },
}));
vi.mock('../services/supportAutomationService.js', () => ({
  adminHasPermission: (admin, permission) => admin.permissions.includes(permission),
}));
vi.mock('../services/placesProxy.js', () => ({ autocomplete: async () => ({suggestions:[]}), placeDetails: async () => ({country:'Spain',countryCode:'ES',lat:40,lng:-3}) }));
vi.mock('../lib/postgres/audit.js', () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/currencyConverter.js', () => ({ convertCurrency: async (a) => a }));

const flags = await import('../services/featureFlags.js');
const d = PG_URL ? describe : describe.skip;
const q = async (t, p) => (await pool.query(t, p)).rows;

let server;
let base;

d('Bago 2.0 routes', () => {
  beforeAll(async () => {
    const { default: router } = await import('../routers/bago2Router.js');
    const { default: adminRouter } = await import('../AdminRouter/bago2AdminRouter.js');
    const app = express();
    app.use(express.json());
    app.use('/api/bago/v2', router);
    app.use('/api/Adminbaggo/v2', adminRouter);
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { server?.close(); await pool?.end(); });
  beforeEach(async () => {
    await q(`TRUNCATE public.vehicles, public.partner_presence, public.link_events, public.profiles CASCADE`);
    await q(`UPDATE public.feature_flags SET enabled = FALSE`);
    await q(`DELETE FROM public.feature_flags WHERE country_code <> '*'`);
    flags.__resetFeatureFlagCache();
  });

  const call = (path, { user, admin, method = 'GET', body } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}), ...(admin ? { 'x-test-admin': admin } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: r.status === 204 ? null : await r.json() }));

  async function user(kyc = 'approved') {
    return (await q(`INSERT INTO public.profiles (first_name, country, kyc_status) VALUES ('Ada', 'Nigeria', $1) RETURNING id`, [kyc]))[0].id;
  }

  it('allows rate-limited public address lookup while private account routes stay protected', async () => {
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key = 'places_autocomplete'`);
    flags.__resetFeatureFlagCache();
    expect((await call('/api/bago/v2/places/autocomplete?input=Getafe')).status).toBe(200);
    expect((await call('/api/bago/v2/places/details?placeId=test')).status).toBe(200);
    expect((await call('/api/bago/v2/vehicles')).status).toBe(401);
  });

  it('hides every feature until its flag is on', async () => {
    const id = await user();
    const r = await call('/api/bago/v2/vehicles', { user: id });
    expect(r).toMatchObject({ status: 404, body: { code: 'FEATURE_DISABLED' } });
    expect((await call('/api/bago/v2/features', { user: id })).body.data).toMatchObject({ vehicles: false, rewards_v2: false });
    expect((await call('/api/bago/v2/vehicles')).status).toBe(401);
  });

  it('switches on per market from the admin API, with permission checks', async () => {
    const id = await user();
    expect((await call('/api/Adminbaggo/v2/flags', { admin: 'viewer', method: 'PUT', body: { key: 'vehicles', enabled: true } })).status).toBe(403);
    const ok = await call('/api/Adminbaggo/v2/flags', { admin: 'super', method: 'PUT', body: { key: 'vehicles', countryCode: 'Nigeria', enabled: true } });
    expect(ok.body.data).toMatchObject({ key: 'vehicles', country_code: 'NG', enabled: true });

    const add = await call('/api/bago/v2/vehicles', { user: id, method: 'POST', body: { vehicleType: 'car', make: 'Toyota', model: 'Corolla', colour: 'Silver' } });
    expect(add.status).toBe(200);
    expect(add.body.data).toMatchObject({ label: 'Toyota Corolla', isDefault: true });
    expect((await call('/api/bago/v2/vehicles', { user: id, method: 'POST', body: { vehicleType: 'rocket' } })).status).toBe(400);
    expect((await call('/api/bago/v2/vehicles/not-a-uuid', { user: id, method: 'DELETE' })).status).toBe(400);
  });

  it('only lets verified users go online', async () => {
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key = 'go_online' AND country_code = '*'`);
    flags.__resetFeatureFlagCache();
    const pending = await user('pending');
    const r = await call('/api/bago/v2/presence', { user: pending, method: 'POST', body: { online: true, lat: 6.45, lng: 3.47 } });
    expect(r).toMatchObject({ status: 403, body: { code: 'KYC_REQUIRED' } });
    const ok = await user();
    expect((await call('/api/bago/v2/presence', { user: ok, method: 'POST', body: { online: true, lat: 6.45, lng: 3.47 } })).status).toBe(200);
    const near = await call('/api/bago/v2/nearby?lat=6.4501&lng=3.4701', { user: pending });
    expect(near.body.data.partners).toHaveLength(1);
    expect(near.body.data).toMatchObject({ defaultRadiusKm: 3, maxRadiusKm: 5 });
  });

  it('serves public booking pages without login only when the flag is on', async () => {
    const id = await user();
    await q(`UPDATE public.profiles SET booking_slug = 'ada-sends' WHERE id = $1`, [id]);
    expect((await call('/api/bago/v2/public/book/ada-sends')).status).toBe(404);
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key = 'booking_links'`);
    flags.__resetFeatureFlagCache();
    const page = await call('/api/bago/v2/public/book/ada-sends');
    expect(page.body.data).toMatchObject({ name: 'Ada', verified: true });
    // The visit is recorded in the background so the page never waits on it.
    let n = 0;
    for (let i = 0; i < 20 && n === 0; i += 1) {
      [{ n }] = await q(`SELECT count(*)::int AS n FROM public.link_events WHERE target_id = 'ada-sends' AND event = 'visit'`);
      if (n === 0) await new Promise((r) => setTimeout(r, 25));
    }
    expect(n).toBe(1);
  });

  it('classifies a search and returns the local radius', async () => {
    await q(`UPDATE public.feature_flags SET enabled = TRUE WHERE key = 'global_search'`);
    flags.__resetFeatureFlagCache();
    const id = await user();
    const r = await call('/api/bago/v2/search/classify', {
      user: id, method: 'POST',
      body: { from: { lat: 6.4474, lng: 3.4723, countryCode: 'NG' }, to: { lat: 6.6018, lng: 3.3515, countryCode: 'NG' } },
    });
    expect(r.body.data).toMatchObject({ category: 'local', local: { defaultRadiusKm: 3, maxRadiusKm: 5 } });
  });
});
