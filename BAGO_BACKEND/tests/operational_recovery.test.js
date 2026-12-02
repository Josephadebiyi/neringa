import { beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ query: vi.fn(), send: vi.fn() }));
vi.mock('../lib/postgres/db.js', () => ({ query: m.query, withTransaction: async (fn) => fn({query:m.query}) }));
vi.mock('../services/resendClient.js', () => ({resend: {emails: {send: m.send}}}));
import { reportIncident, dispatchIncidentNotifications, retryDelayMs } from '../services/operationalIncidents.js';
import { retrySafeOperation, runMonitoredJob } from '../services/operationalJobs.js';
import { welcomeCreditEmail, enqueueWelcomeCreditEmail, dispatchRewardEmails } from '../services/rewardEmailOutbox.js';
import { isRealSpendFunding, referralMilestoneEligible } from '../services/referralEligibility.js';
import { releaseEligibleEscrow } from '../services/escrowAutoRelease.js';

beforeEach(() => { vi.clearAllMocks(); m.query.mockResolvedValue({ rows: [] }); m.send.mockResolvedValue({ data: { id: 'email' } }); });
it('retries only transient explicitly safe operations, with bounded backoff', async () => {
  const fn = vi.fn().mockRejectedValueOnce({statusCode:503}).mockResolvedValue('ok');
  const sleep = vi.fn();
  expect(await retrySafeOperation(fn, {sleep,random:()=>0})).toBe('ok');
  expect(sleep).toHaveBeenCalledWith(250);
  const declined = vi.fn().mockRejectedValue({statusCode:402});
  await expect(retrySafeOperation(declined,{sleep})).rejects.toEqual({statusCode:402});
  expect(declined).toHaveBeenCalledTimes(1);
  const down = vi.fn().mockRejectedValue({code:'ECONNRESET'});
  await expect(retrySafeOperation(down,{sleep})).rejects.toEqual({code:'ECONNRESET'});
  expect(down).toHaveBeenCalledTimes(3);
});
it('deduplicates incidents by stable source/code/entity without customer error data', async () => {
  m.query.mockResolvedValue({rows:[{id:'incident'}]});
  const incident = {source:'refund',code:'uncertain',entityId:'request',summary:'Review required',action:'Reconcile'};
  await reportIncident(incident); await reportIncident(incident);
  expect(m.query.mock.calls[0][1][0]).toBe(m.query.mock.calls[1][1][0]);
  expect(m.query.mock.calls[0][0]).toContain('ON CONFLICT (fingerprint)');
});
it('does not overlap a job when another worker owns its lock', async () => {
  m.query.mockResolvedValueOnce({rows:[{acquired:false}]});
  const work = vi.fn(); await runMonitoredJob('job',work); expect(work).not.toHaveBeenCalled();
});
it('keeps incident notification failed when email retries are exhausted', async () => {
  m.query.mockResolvedValueOnce({rows:[{id:'i',notification_attempts:6}]}).mockResolvedValue({rows:[]});
  m.send.mockResolvedValue({error:{message:'provider failed'}});
  await dispatchIncidentNotifications();
  expect(m.query.mock.calls.some(([,args])=>args?.includes('failed'))).toBe(true);
});
it('marks notifications sent only when the email provider confirms acceptance', async () => {
  m.query.mockResolvedValueOnce({rows:[{id:'i',notification_attempts:1,notification_generation:'g',summary:'Review',action:'Check',source:'job',code:'failed'}]})
    .mockResolvedValueOnce({rows:[{email:'admin@example.test'}]}).mockResolvedValue({rows:[]});
  await dispatchIncidentNotifications();
  expect(m.send).toHaveBeenCalledTimes(1);
  expect(m.send.mock.calls[0][1].idempotencyKey).toBe('bago-incident-i-g');
  expect(m.query.mock.calls.some(([sql])=>sql.includes("notification_status = 'sent'"))).toBe(true);
});
it('bonus email is short and shows actual converted credit, expiry and withdrawal restriction', () => {
  const email = welcomeCreditEmail({amount:1.25,currency:'EUR',expires_at:'2027-01-01'}, {currency:'NGN',welcome_credit:2000,max_redemption_fee_share:0.5});
  for (const text of ['EUR 1.25','2027-01-01','not cash','cannot be withdrawn','The Bago Team']) expect(email.body).toContain(text);
  expect(email.body.split(/\s+/).length).toBeLessThan(80);
  expect(email.body).not.toContain('NGN 2000');
});
it('brands the welcome email with the supplied banner and keeps amounts safely escaped', async () => {
  const {brandedWelcomeCreditHtml}=await import('../services/rewardEmailTemplate.js');
  const html=brandedWelcomeCreditHtml({amount:1.25,currency:'EUR',expires_at:'2027-01-01'});
  expect(html).toContain('EUR 1.25');
  expect(html).toContain('/email-assets/refer-friends-1500.png');
  expect(html).toContain('dashboard?tab=referral');
  expect(html).not.toContain('SAMPLE PREVIEW');
  expect(html).not.toMatch(/budget|2000000|1000000/i);
  expect(brandedWelcomeCreditHtml({amount:1,currency:'<script>'})).not.toContain('<script>');
  expect(brandedWelcomeCreditHtml({amount:2000,currency:'NGN'},{sample:true})).toContain('no credit has been added');
});
it('sends the persisted branded HTML together with its text fallback', async()=>{
  m.query.mockResolvedValueOnce({rows:[{id:'email',idempotency_key:'welcome-credit:email',recipient:'person@example.test',subject:'Welcome',body:'Text fallback',body_html:'<p>Branded</p>',attempts:1}]}).mockResolvedValue({rows:[]});
  await dispatchRewardEmails();
  expect(m.send.mock.calls[0][0]).toMatchObject({text:'Text fallback',html:'<p>Branded</p>'});
});
it('enqueues the email transactionally and only once per granted credit', async () => {
  const client = {query:vi.fn().mockResolvedValueOnce({rows:[{email:'person@example.test'}]}).mockResolvedValue({rows:[]})};
  await enqueueWelcomeCreditEmail(client,{id:'credit',amount:2000,currency:'NGN'}, {currency:'NGN',welcome_credit:2000}, 'user');
  expect(client.query.mock.calls[1][1][0]).toBe('welcome-credit:credit');
  expect(client.query.mock.calls[1][0]).toContain('ON CONFLICT (idempotency_key) DO NOTHING');
  expect(client.query.mock.calls[1][1][4]).toContain('refer-friends-1500.png');
});
it('escalates undeliverable bonus emails after bounded retries', async () => {
  m.query.mockResolvedValueOnce({rows:[{id:'email',attempts:6}]}).mockResolvedValue({rows:[]});
  m.send.mockRejectedValue(new Error('offline'));
  await dispatchRewardEmails();
  expect(m.query.mock.calls.some(([,args])=>args?.includes('failed'))).toBe(true);
  expect(m.query.mock.calls.some(([,args])=>args?.includes('welcome_bonus_email_failed'))).toBe(true);
});
it('credits alone cannot unlock referral cash; a consumed real-money payment can', () => {
  expect(isRealSpendFunding({status:'consumed',credit_amount:2000,wallet_amount:0,charge_amount:0})).toBe(false);
  expect(isRealSpendFunding({status:'pending',charge_amount:100})).toBe(false);
  expect(isRealSpendFunding({status:'consumed',wallet_amount:100})).toBe(true);
  expect(referralMilestoneEligible({key:'kyc_verified'}, {kycApproved:true,appActivity:true})).toBe(true);
  expect(referralMilestoneEligible({key:'first_real_spend'}, {kycApproved:true,realSpend:false})).toBe(false);
  expect(referralMilestoneEligible({key:'first_real_spend'}, {kycApproved:false,realSpend:true})).toBe(false);
  expect(referralMilestoneEligible({key:'first_real_spend'}, {kycApproved:true,realSpend:true})).toBe(true);
});
it('escrow rechecks the locked request and never credits an already released shipment', async () => {
  const client = {query:vi.fn().mockResolvedValue({rows:[{status:'completed',auto_released:true}]})};
  expect(await releaseEligibleEscrow(client,'r')).toBe(false);
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE');
});
it('escrow refuses missing ledger holds instead of manufacturing a payout from shipment price', async () => {
  const client = {query:vi.fn().mockResolvedValueOnce({rows:[{id:'r',traveler_id:'t',status:'completed',sender_proof_url:'proof',updated_at:'2020-01-01'}]})
    .mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{id:'w',currency:'NGN'}]}).mockResolvedValueOnce({rows:[]})};
  await expect(releaseEligibleEscrow(client,'r')).rejects.toThrow('reconciliation');
  expect(client.query.mock.calls.some(([sql])=>sql.includes('available_balance ='))).toBe(false);
});
it('notification delay is bounded', () => {
  expect(retryDelayMs(1,()=>0)).toBe(30000);
  expect(retryDelayMs(100,()=>0)).toBe(3600000);
});

it('escrow releases the total held amount once and writes a matching earning entry', async () => {
  const client = {query: vi.fn().mockResolvedValueOnce({rows:[{id:'r', traveler_id:'t', status:'completed', sender_proof_url:'proof', updated_at:'2020-01-01'}]})
    .mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{id:'w',currency:'NGN'}]})
    .mockResolvedValueOnce({rows:[{currency:'NGN', amount:'1750.50'}]})
    .mockResolvedValueOnce({rows:[{id:'w'}]}).mockResolvedValue({rows:[]})};
  expect(await releaseEligibleEscrow(client, 'r')).toBe(true);
  expect(client.query.mock.calls[3][0]).toContain('SUM(amount)');
  expect(client.query.mock.calls[4][1]).toEqual(['w','1750.50']);
  expect(client.query.mock.calls[5][1]).toEqual(['w','t','r','1750.50','NGN',JSON.stringify({autoRelease:true})]);
});
it('refunded shipments never release escrow', async () => {
  const client = {query:vi.fn().mockResolvedValue({rows:[{id:'r',status:'completed',payment_status:'refunded',sender_proof_url:'proof'}]})};
  expect(await releaseEligibleEscrow(client,'r')).toBe(false);
  expect(client.query).toHaveBeenCalledTimes(1);
});
