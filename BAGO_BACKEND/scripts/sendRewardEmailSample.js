// Sends a labelled preview only. Never grants credit or touches a wallet.
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { resend } from '../services/resendClient.js';
import { welcomeCreditEmail } from '../services/rewardEmailOutbox.js';
import { brandedWelcomeCreditHtml } from '../services/rewardEmailTemplate.js';
const at=process.argv.indexOf('--to');
const to=at>=0?process.argv[at+1]:null;
if(!to||!/^\S+@\S+\.\S+$/.test(to)) {console.error('Usage: node scripts/sendRewardEmailSample.js --to admin@example.com');process.exitCode=1;}
else if(!resend){console.error('RESEND_API_KEY is not configured in this environment. No sample was sent.');process.exitCode=1;}
else {
 const entry={amount:2000,currency:'NGN'};
 const message=welcomeCreditEmail(entry,{});
 const html=brandedWelcomeCreditHtml(entry,{sample:true});
 const key=createHash('sha256').update(to.toLowerCase()+html).digest('hex');
 try {
  const result=await resend.emails.send({from:process.env.RESEND_FROM||'Bago <no-reply@sendwithbago.com>',to,subject:`[SAMPLE] ${message.subject}`,text:`SAMPLE PREVIEW — no credit has been added.\n\n${message.body}`,html},{idempotencyKey:`bago-welcome-sample-${key}`});
  if(result?.error||!result?.data?.id){console.error(JSON.stringify({sent:false,providerError:result?.error?.name||'provider_not_confirmed'}));process.exitCode=1;}
  else console.log(JSON.stringify({acceptedByResend:true,to,emailId:result.data.id,note:'Preview only; no credit was granted. Check Resend delivery status.'}));
 } catch {console.error('Sample send failed. Check Resend logs; no credit was granted.');process.exitCode=1;}
}
