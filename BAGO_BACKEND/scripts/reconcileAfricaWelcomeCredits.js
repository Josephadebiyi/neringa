// Run after deployment to process the eligible Nov 30 onward KYC approvals.
// Without --apply this is read-only. Uses the normal locked/idempotent grant
// path; emails are queued transactionally, never sent directly by this script.
import 'dotenv/config';
import { getPostgresPool } from '../lib/supabase/client.js';
import { onKycApproved } from '../services/rewardsEngine.js';
import { toCountryCode } from '../services/countryCodes.js';
const pool=getPostgresPool();
try {
 const campaign=(await pool.query("SELECT * FROM public.reward_campaigns WHERE id='ba602026-1202-4000-8000-000000000001' AND status='active'")).rows[0];
 if (!campaign) throw Error('The active Africa launch campaign is missing; deploy its migration first.');
 const markets=new Set([campaign.country_code,...campaign.extra_countries]);
 const users=(await pool.query(`SELECT p.id,p.country FROM public.profiles p WHERE p.kyc_status='approved'
   AND p.first_kyc_approved_at >= $1 AND NOT EXISTS(SELECT 1 FROM public.reward_credit_entries e WHERE e.user_id=p.id AND e.kind='welcome_credit')
   ORDER BY p.first_kyc_approved_at,p.id`,[campaign.eligible_kyc_from])).rows.filter(u=>markets.has(toCountryCode(u.country)));
 console.log(JSON.stringify({mode:process.argv.includes('--apply')?'apply':'preview',eligibleUsers:users.length,welcomeLimit:campaign.welcome_max_users}));
 if(process.argv.includes('--apply')) {
  const results={granted:0,alreadyGranted:0,budgetOrLimitReached:0,skipped:0,failed:0};
  for(const user of users) {
   try {
    const result=await onKycApproved(user.id);
    if(result?.granted)results.granted++;
    else if(result?.reason==='budget_exhausted'){results.budgetOrLimitReached++;break;}
    else if(result?.reason==='already_granted')results.alreadyGranted++;
    else results.skipped++;
   }catch{results.failed++; console.error(JSON.stringify({event:'welcome_reconciliation_failed',userId:user.id}));}
  }
  console.log(JSON.stringify(results));
  if(results.failed)process.exitCode=1;
 }
} catch(error){console.error(error.message);process.exitCode=1;} finally {await pool.end();}
