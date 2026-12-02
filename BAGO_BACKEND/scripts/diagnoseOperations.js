// Read-only incident snapshot for Render Shell. No sends, retries or resolves.
import 'dotenv/config';
import { rewardUserDetail } from '../services/adminRewardsMonitoring.js';
import { getPostgresPool } from '../lib/supabase/client.js';
const pool=getPostgresPool();
let client;
try {
 client=await pool.connect();
 await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
 await client.query("SET LOCAL statement_timeout='10s'");
 const incidents=(await client.query(`SELECT id,source,code,severity,status,summary,action,occurrences,first_seen_at,last_seen_at,
   notification_status,notification_attempts,next_notification_at,notified_at
   FROM public.operational_incidents WHERE status<>'resolved' ORDER BY last_seen_at DESC LIMIT 50`)).rows;
 const jobs=(await client.query('SELECT * FROM public.operational_job_health ORDER BY name')).rows;
 const emails=(await client.query(`SELECT status,COUNT(*)::int AS count,MIN(created_at) AS oldest,MAX(attempts) AS max_attempts FROM public.reward_email_outbox GROUP BY status ORDER BY status`)).rows;
 let rewardCheck;
 const userArg=process.argv.indexOf('--user-id');
 if(userArg>=0) {
  const id=process.argv[userArg+1];
  if(!/^[a-f0-9-]{36}$/i.test(id||''))throw Error('Invalid user ID.');
  await client.query('SAVEPOINT reward_check');
  try {const detail=await rewardUserDetail(id,{serial:true,query:(sql,params)=>client.query(sql,params)});rewardCheck={ok:true,userId:id,welcomeStatus:detail.welcomeStatus};}
  catch(error) {await client.query('ROLLBACK TO SAVEPOINT reward_check');rewardCheck={ok:false,code:error.code||null,message:String(error.message).replace(/(?:postgres(?:ql)?|https?):\/\/[^\s]+/gi,'[redacted]').slice(0,300)};}
 }
 const admins=(await client.query("SELECT COUNT(*)::int AS count FROM public.admin_users WHERE is_active=true AND role='SUPER_ADMIN' AND email IS NOT NULL")).rows[0];
 const configured=(process.env.OPERATIONS_ALERT_EMAILS||'').split(',').map(s=>s.trim()).filter(Boolean);
 console.log(JSON.stringify({rewardCheck,checkedAt:new Date().toISOString(),emailConfiguration:{apiKeyPresent:Boolean(process.env.RESEND_API_KEY?.trim()),explicitOperationsRecipients:configured.length,databaseFallbackRecipients:admins.count,sender:process.env.OPERATIONS_ALERT_FROM||process.env.RESEND_FROM||'Bago Operations <admin@sendwithbago.com>'},incidents,jobs,rewardEmailQueue:emails,note:'An open incident may be historical. Compare last_seen_at with current worker health; sent means provider acceptance, not confirmed inbox delivery.'},null,2));
 await client.query('ROLLBACK');
} catch {console.error('Read-only operations diagnostic failed. Check database configuration and deployed migrations. No incidents or emails were changed.');process.exitCode=1;}
finally {client?.release();await pool.end();}
