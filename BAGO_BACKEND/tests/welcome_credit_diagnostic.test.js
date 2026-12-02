import { describe, it, expect, vi } from 'vitest';
vi.mock('../lib/supabase/client.js',()=>({getPostgresPool:vi.fn()}));
import { diagnoseWelcomeCredit } from '../scripts/diagnoseWelcomeCredit.js';
function fixture({kyc='approved',credit=true,emails=[]}={}) {
 const client={query:vi.fn(async(sql)=>({rows:
   sql.includes('FROM public.profiles') ? [{id:'user-id',email:'person@example.com',country:'Nigeria',kyc_status:kyc}] :
   sql.includes('FROM public.reward_credit_entries WHERE') ? (credit?[{id:'credit-id',currency:'NGN',amount:'2000',remaining:'2000'}]:[]) :
   sql.includes('FROM public.reward_email_outbox') ? emails : []
 }))};return client;
}
describe('read-only welcome email diagnosis',()=>{
 it.each([
  [{credit:false,kyc:'pending'},'KYC is not approved'],
  [{credit:false},'no welcome grant exists'],
  [{},'email queue entry is missing'],
  [{emails:[{status:'failed'}]},'exhausted its retries'],
  [{emails:[{status:'pending'}]},'email is pending'],
  [{emails:[{status:'sent'}]},'Acceptance is not inbox delivery'],
 ])('distinguishes missing grants from mail delivery state: %j',async(options,message)=>{
  const client=fixture(options), result=await diagnoseWelcomeCredit(client,'person@example.com');
  expect(result.diagnosis).toContain(message);
  expect(client.query.mock.calls.every(([sql])=>sql.trimStart().startsWith('SELECT'))).toBe(true);
  expect(client.query.mock.calls[0][1]).toEqual(['person@example.com']);
 });
 it('stops without inspecting unrelated accounts when the email is not found',async()=>{
  const client={query:vi.fn().mockResolvedValue({rows:[]})};
  expect(await diagnoseWelcomeCredit(client,'unknown@example.com')).toEqual({result:'Account not found.'});
  expect(client.query).toHaveBeenCalledTimes(1);
 });
});
