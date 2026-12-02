// Read-only production support diagnostic. Never grants credit or sends email.
import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { getPostgresPool } from '../lib/supabase/client.js';
import { toCountryCode } from '../services/countryCodes.js';

export async function diagnoseWelcomeCredit(client, email) {
  const profile = (await client.query(`SELECT id, email, country, kyc_status, first_kyc_approved_at FROM public.profiles WHERE lower(email)=lower($1) LIMIT 2`, [email])).rows;
  if (profile.length !== 1) return { result: profile.length ? 'Multiple matching profiles; investigate account records.' : 'Account not found.' };
  const user = profile[0];
  const country = toCountryCode(user.country);
  const credits = (await client.query(`SELECT id, kind, amount, remaining, currency, status, expires_at, created_at FROM public.reward_credit_entries WHERE user_id=$1 AND kind='welcome_credit' ORDER BY created_at DESC`, [user.id])).rows;
  const emails = (await client.query(`SELECT o.id, o.status, o.attempts, o.created_at, o.sent_at, o.next_attempt_at, o.lease_until, (lower(o.recipient)=lower($2)) AS recipient_matches_current_email FROM public.reward_email_outbox o JOIN public.reward_credit_entries e ON o.idempotency_key='welcome-credit:' || e.id::text WHERE e.user_id=$1 ORDER BY o.created_at DESC`, [user.id, user.email])).rows;
  const worker = (await client.query(`SELECT name,last_started_at,last_succeeded_at,last_failed_at,consecutive_failures FROM public.operational_job_health WHERE name='reward-email-delivery'`)).rows;
  const campaigns = (await client.query(`SELECT c.id,c.name,c.status,c.currency,c.welcome_credit,c.budget_total,c.welcome_budget_total,c.referral_budget_total,c.welcome_max_users,c.eligible_kyc_from,c.starts_at,c.ends_at,
      COALESCE((SELECT SUM(r.amount) FROM public.campaign_reservations r WHERE r.campaign_id=c.id AND r.status IN ('reserved','spent')),0) AS committed_budget
    FROM public.reward_campaigns c WHERE c.country_code=$1 OR $1=ANY(c.extra_countries) OR '*'=ANY(c.extra_countries) ORDER BY c.created_at DESC LIMIT 10`, [country])).rows;
  const flags = (await client.query(`SELECT key,country_code,enabled FROM public.feature_flags WHERE key='rewards_v2' AND country_code IN ('*',$1)`, [country])).rows;
  const grantFailures = (await client.query(`SELECT code,status,occurrences,last_seen_at FROM public.operational_incidents WHERE entity_id=$1 AND source='rewards' ORDER BY last_seen_at DESC LIMIT 10`, [user.id])).rows;
  let diagnosis;
  if (!credits.length) diagnosis = user.kyc_status !== 'approved' ? 'No welcome grant: KYC is not approved.' : 'KYC approved, but no welcome grant exists. No credit email can be queued until the campaign/flag/budget/rate and KYC reward processing are verified.';
  else if (!emails.length) diagnosis = 'Welcome credit exists, but its email queue entry is missing. This may predate the transactional email outbox; reconcile the existing grant without granting again.';
  else if (emails.some(e=>e.status==='failed')) diagnosis = 'Welcome email exhausted its retries. Check Resend logs for this recipient and sender, then retry the existing email record without granting credit again.';
  else if (emails.some(e=>e.status==='pending')) diagnosis = 'Welcome email is pending. Check next_attempt_at, lease_until and reward-email-delivery worker health.';
  else diagnosis = 'Resend accepted the welcome email. Acceptance is not inbox delivery: inspect Resend delivery/bounce/suppression events for this recipient.';
  return { user, diagnosis, credits, emails, worker, campaigns, flags, grantFailures,
    emailConfiguration: { apiKeyPresent: Boolean(process.env.RESEND_API_KEY?.trim()), sender: process.env.RESEND_FROM || 'Bago <no-reply@sendwithbago.com>' } };
}

async function main() {
  const email = process.argv[process.argv.indexOf('--email') + 1];
  if (!process.argv.includes('--email') || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Error('Usage: node scripts/diagnoseWelcomeCredit.js --email user@example.com');
  const pool = getPostgresPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='10s'");
    console.log(JSON.stringify(await diagnoseWelcomeCredit(client,email),null,2));
    await client.query('ROLLBACK');
  } finally { client.release(); await pool.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(()=>{ console.error('Diagnostic failed. Verify the database configuration and deployed migrations; no balances or email records were changed.');process.exitCode=1; });
}
