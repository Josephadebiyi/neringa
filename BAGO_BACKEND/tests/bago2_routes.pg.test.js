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
    req.admin = { id: crypto.randomUUID(), role, permissions: role === 'super' ? ['settings.manage', 'promos.manage', 'finance.withdrawals.manage'] : [] };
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
    await q(`TRUNCATE public.reward_credit_entries, public.referral_milestone_rewards, public.checkout_fundings, public.wallet_accounts, public.wallet_transactions, public.vehicles, public.partner_presence, public.link_events, public.profiles CASCADE`);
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

  it('acknowledges and resolves incidents with admin permissions and persists resolution metadata',async()=>{
    const id=(await q(`INSERT INTO public.operational_incidents(fingerprint,source,code,summary,action) VALUES(gen_random_uuid()::text,'test','test','Fixture incident','Verify resolution') RETURNING id`))[0].id;
    const path=`/api/Adminbaggo/v2/incidents/${id}`;
    try {
      expect((await call(path,{method:'PATCH',body:{status:'resolved'}})).status).toBe(401);
      expect((await call(path,{admin:'support',method:'PATCH',body:{status:'resolved'}})).status).toBe(403);
      expect((await call(path,{admin:'super',method:'PATCH',body:{status:'completed'}})).status).toBe(400);
      expect((await call(path,{admin:'super',method:'PATCH',body:{status:'acknowledged'}})).body.data.status).toBe('acknowledged');
      const resolved=await call(path,{admin:'super',method:'PATCH',body:{status:'resolved'}});
      expect(resolved.status).toBe(200);expect(resolved.body.data.status).toBe('resolved');
      expect(resolved.body.data.resolved_at).toBeTruthy();expect(resolved.body.data.resolved_by).toBeTruthy();
      expect((await q('SELECT status FROM public.operational_incidents WHERE id=$1',[id]))[0].status).toBe('resolved');
    }finally{await q('DELETE FROM public.operational_incidents WHERE id=$1',[id]);}
  });

  it('protects reward monitoring and rejects invalid or missing users', async () => {
    const path = '/api/Adminbaggo/v2/rewards-monitoring';
    expect((await call(path)).status).toBe(401);
    expect((await call(path, {admin:'support'})).status).toBe(403);
    expect((await call(`${path}/users/not-a-uuid`, {admin:'super'})).status).toBe(400);
    expect((await call(`${path}/users/${crypto.randomUUID()}`, {admin:'super'})).status).toBe(404);
  });

  it('reports real credit balances separately by currency, excluding expired and used grants', async () => {
    const id = await user();
    await q(`INSERT INTO public.reward_credit_entries(user_id,kind,amount,remaining,currency,status,expires_at,idempotency_key) VALUES
      ($1,'welcome_credit',2,1.25,'EUR','available',now()+interval '1 day','monitor:welcome'),
      ($1,'welcome_credit',2000,2000,'NGN','available',now()-interval '1 day','monitor:expired'),
      ($1,'promo_credit',5,0,'EUR','used',NULL,'monitor:promo'),
      ($1,'redemption',-6,0,'EUR','used',NULL,'monitor:redeem'),
      ($1,'redemption_reversal',0.25,0,'EUR','used',NULL,'monitor:refund')`, [id]);
    await q(`INSERT INTO public.wallet_accounts(user_id,available_balance,escrow_balance,currency) VALUES($1,9,3,'EUR')`, [id]);
    const path = '/api/Adminbaggo/v2/rewards-monitoring';
    const res = await call(`${path}/users/${id}`, {admin:'super'});
    expect(res.status).toBe(200);
    expect(res.body.data.credits.find(r=>r.currency==='EUR')).toMatchObject({available:'1.25',welcome_remaining:'1.25',issued:'7.00',redeemed:'6.00',restored:'0.25'});
    expect(Number(res.body.data.credits.find(r=>r.currency==='NGN').available)).toBe(0);
    expect(res.body.data.wallet[0]).toMatchObject({currency:'EUR'});
    expect(Number(res.body.data.wallet[0].available_balance)).toBe(9);
    expect(res.body.data.entries).toHaveLength(5);
    expect((await call(path, {admin:'super'})).body.data.credits).toHaveLength(2);
  });

  it('separates referral cash statuses from cash balance and retains checkout funding states', async () => {
    const id=await user(), friend=await user();
    const campaign=(await q(`INSERT INTO public.reward_campaigns(name,country_code,currency,status,budget_total) VALUES('Monitor test','NG','NGN','draft',10000) RETURNING id`))[0].id;
    await q(`UPDATE public.profiles SET referred_by=$1 WHERE id=$2`,[id,friend]);
    await q(`INSERT INTO public.referral_milestone_rewards(campaign_id,referrer_id,referred_id,milestone_key,amount,currency,status) VALUES
      ($1,$2,$3,'activity',1,'EUR','available'),($1,$2,$3,'spend',0.5,'EUR','pending'),($1,$2,$3,'review',500,'NGN','held_for_review')`,[campaign,id,friend]);
    await q(`INSERT INTO public.checkout_fundings(checkout_ref,user_id,trip_id,package_id,traveler_id,currency,total_amount,credit_amount,provider,quote,status,expires_at)
      SELECT 'monitor:'||s,$1,gen_random_uuid(),gen_random_uuid(),$2,'EUR',1,1,'bago_wallet','{}',s,now()+interval '1 hour' FROM unnest(ARRAY['held','consumed','refunded']) s`,[id,friend]);
    const res=await call(`/api/Adminbaggo/v2/rewards-monitoring/users/${id}`,{admin:'super'});
    expect(res.status).toBe(200);
    expect(res.body.data.referrals).toHaveLength(3);
    expect(res.body.data.referrals.find(r=>r.status==='available')).toMatchObject({currency:'EUR',amount:'1.00'});
    expect(res.body.data.checkouts.map(r=>r.status).sort()).toEqual(['consumed','held','refunded']);
    expect(res.body.data.wallet).toEqual([]);
    expect(res.body.data.friends.map(r=>r.id)).toEqual([friend]);
  });

  it('searches and paginates users without interpreting wildcards', async () => {
    const id = await user();
    await q(`UPDATE public.profiles SET email='reward%literal@example.test', referral_code='REFSAFE' WHERE id=$1`, [id]);
    const path='/api/Adminbaggo/v2/rewards-monitoring/users';
    expect((await call(`${path}?search=REFSAFE`, {admin:'super'})).body.data.users.map(u=>u.id)).toEqual([id]);
    expect((await call(`${path}?search=missing%25`, {admin:'super'})).body.data.users).toEqual([]);
    expect((await call(`${path}?search=%25literal`, {admin:'super'})).body.data.total).toBe(1);
    expect((await call(`${path}?page=-4`, {admin:'super'})).body.data.page).toBe(1);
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
