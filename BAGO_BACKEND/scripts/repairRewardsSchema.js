// Targeted, repeatable repair. Does not grant credits, send emails, or resolve incidents.
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { getPostgresPool } from '../lib/supabase/client.js';
const pool=getPostgresPool();
let client;
try {
 client=await pool.connect();
 await client.query("SET lock_timeout='10s'");
 await client.query("SET statement_timeout='60s'");
 await client.query("SELECT pg_advisory_lock(hashtext('bago-rewards-schema-repair'))");
 for(const name of ['20261202_rewards_campaign_limits.sql','20261202_z_africa_rewards_launch.sql','20261202_z_reward_email_html.sql']) {
  try {await client.query(await readFile(new URL(`../migrations/${name}`,import.meta.url),'utf8'));console.log(`Applied: ${name}`);}
  catch(error){await client.query('ROLLBACK');throw error;}
 }
 await client.query('SELECT first_kyc_approved_at FROM public.profiles LIMIT 0');
 await client.query('SELECT welcome_budget_total,referral_budget_total,welcome_max_users,eligible_kyc_from FROM public.reward_campaigns LIMIT 0');
 console.log('Reward schema verified. Refresh the admin rewards page. No credits were granted or emails sent.');
} catch(error){console.error(JSON.stringify({event:'reward_schema_repair_failed',code:error.code||null,message:String(error.message).replace(/(?:postgres(?:ql)?|https?):\/\/[^\s]+/gi,'[redacted]').slice(0,300)}));process.exitCode=1;}
finally {if(client){await client.query("SELECT pg_advisory_unlock(hashtext('bago-rewards-schema-repair'))").catch(()=>{});client.release();}await pool.end();}
