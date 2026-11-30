import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import pg from 'pg';
const pool=process.env.BAGO_TEST_PG_URL?new pg.Pool({connectionString:process.env.BAGO_TEST_PG_URL}):null;
vi.mock('../lib/postgres/db.js',()=>({query:(q,p)=>pool.query(q,p),queryOne:async(q,p)=>(await pool.query(q,p)).rows[0]}));
vi.mock('../lib/postgres/trips.js',()=>({updateTripRecord:vi.fn(),ensureTripBatchColumn:vi.fn()}));
vi.mock('../services/pushNotificationService.js',()=>({sendPushNotification:vi.fn()}));
vi.mock('../services/emailNotifications.js',()=>({sendTripApprovedEmail:vi.fn(),sendTripDeclinedEmail:vi.fn()}));
vi.mock('../lib/cloudinaryDocuments.js',()=>({getViewableDocumentUrl:v=>v}));
const {downloadTripProof}=await import('../controllers/AdminControllers/TripManagement.js');
const d=pool?describe:describe.skip;
const response=()=>({code:200,headers:{},status(n){this.code=n;return this;},json(v){this.body=v;return this;},send(v){this.body=v;return this;},setHeader(k,v){this.headers[k]=v;}});
afterAll(async()=>{await pool?.end();});
d('proof lookup with real posting and trip IDs',()=>{
 let batch,early,owner;
 beforeAll(async()=>{await pool.query('ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS batch_id uuid, ADD COLUMN IF NOT EXISTS travel_document_url text, ADD COLUMN IF NOT EXISTS travel_document_uploaded_at timestamptz');});
 beforeEach(async()=>{
  await pool.query('TRUNCATE public.trips CASCADE');batch=crypto.randomUUID();early=crypto.randomUUID();owner=crypto.randomUUID();
  const doc=`data:application/pdf;base64,${Buffer.from('%PDF-1.7\nboarding pass').toString('base64')}`;
  await pool.query('INSERT INTO public.trips(id,batch_id,travel_document_url) VALUES($1,$3,NULL),($2,$3,$4)',[early,owner,batch,doc]);
 });
 it('previews the actual file when the admin sends the grouped posting ID',async()=>{
  const res=response();await downloadTripProof({params:{id:batch},query:{preview:'1'}},res);
  expect(res.code).toBe(200);expect(res.headers['Content-Type']).toBe('application/pdf');expect(res.body.toString()).toContain('boarding pass');
 });
 it('also supports a single-date posting addressed by its posting ID',async()=>{
  await pool.query('DELETE FROM public.trips WHERE id=$1',[early]);
  const res=response();await downloadTripProof({params:{id:batch}},res);expect(res.code).toBe(200);expect(res.headers['Content-Type']).toBe('application/pdf');
 });
 it('resolves the same explicit posting when the selected date has no document',async()=>{
  const res=response();await downloadTripProof({params:{id:early}},res);expect(res.code).toBe(200);
 });
 it('does not borrow a document from a different posting',async()=>{
  const other=crypto.randomUUID();await pool.query('INSERT INTO public.trips(id,batch_id) VALUES($1,$2)',[other,crypto.randomUUID()]);
  const res=response();await downloadTripProof({params:{id:other}},res);expect(res.code).toBe(404);
 });
});
