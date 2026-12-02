const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const REWARDS_URL='https://sendwithbago.com/dashboard?tab=referral';
export function brandedWelcomeCreditHtml(entry,{sample=false}={}) {
 const amount=escapeHtml(`${entry.currency} ${Number(entry.amount).toLocaleString('en',{minimumFractionDigits:2,maximumFractionDigits:2})}`);
 const expiry=entry.expires_at?` Use by ${escapeHtml(new Date(entry.expires_at).toISOString().slice(0,10))}.`:'';
 return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your Bago welcome bonus</title></head>
<body style="margin:0;background:#f4f2fb;font-family:Arial,Helvetica,sans-serif;color:#17132c"><div style="display:none;max-height:0;overflow:hidden">Your welcome shipping credit is ready. Welcome to Bago!</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f2fb"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#fff;border-radius:20px;overflow:hidden">
<tr><td align="center" style="padding:0;background:#2B0EA8"><a href="https://sendwithbago.com" style="display:block;line-height:0;text-decoration:none"><img src="${escapeHtml(process.env.BAGO_BANNER_URL || 'https://neringa.onrender.com/email-banner.png')}" alt="Bago — Send More. Travel Smarter. Earn Along the Way." width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a></td></tr>
${sample?'<tr><td style="padding:12px 30px;background:#fff7d6;font-size:12px">SAMPLE PREVIEW — no credit has been added.</td></tr>':''}
<tr><td style="padding:30px"><p style="margin:0 0 12px;color:#6b5b8f;font-size:12px;letter-spacing:2px;font-weight:bold">WELCOME TO BAGO</p><h1 style="margin:0 0 20px;font-size:28px;line-height:1.2">Your welcome bonus is here 🎉</h1>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="background:#f0ebff;border-radius:14px;padding:20px"><p style="margin:0 0 6px;font-size:12px;color:#665586">YOUR SHIPPING CREDIT</p><p style="margin:0;font-size:36px;font-weight:bold;color:#5845d8">${amount}</p></td></tr></table>
<p style="font-size:15px;line-height:1.65;margin:20px 0">We've added your welcome credit. Choose <strong>Shipping credits</strong> at checkout to use it toward eligible Bago service fees.</p>
<p style="font-size:12px;line-height:1.6;color:#736c83;margin:0 0 22px">Shipping credit cannot be withdrawn.${expiry}</p>
<a href="${REWARDS_URL}" style="display:inline-block;background:#5845d8;color:#fff;text-decoration:none;font-size:14px;font-weight:bold;padding:14px 22px;border-radius:10px">View my rewards ↗</a>
<p style="font-size:14px;line-height:1.6;margin:24px 0 0">Welcome aboard,<br><strong>The Bago Team</strong></p></td></tr>
<tr><td style="padding:0 18px 22px"><a href="${REWARDS_URL}" style="display:block"><img src="https://neringa.onrender.com/email-assets/refer-friends-1500.png" alt="Refer friends to Bago and earn up to ₦1,500 cash per referral. Terms apply." width="564" style="display:block;border:0;width:100%;max-width:564px;height:auto;border-radius:12px"></a><p style="margin:10px 12px 0;font-size:11px;line-height:1.6;color:#736c83">Referral rewards are converted to your account currency. KYC and paid-activity rules apply. <a href="${REWARDS_URL}" style="color:#5845d8">See how to earn.</a></p></td></tr>
</table><p style="font-size:11px;color:#847c95;margin:18px 0">Bago · Send more. Travel smarter. Earn along the way.</p></td></tr></table></body></html>`;
}
