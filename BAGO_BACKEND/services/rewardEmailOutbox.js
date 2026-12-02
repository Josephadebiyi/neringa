import { brandedWelcomeCreditHtml } from './rewardEmailTemplate.js';
import { randomUUID } from 'node:crypto';
import { query } from '../lib/postgres/db.js';
import { resend } from './resendClient.js';
import { retryDelayMs, reportIncident } from './operationalIncidents.js';

export function welcomeCreditEmail(entry, campaign) {
  const amount = `${entry.currency} ${Number(entry.amount).toFixed(2)}`;
  const expiry = entry.expires_at ? ` Use by ${new Date(entry.expires_at).toISOString().slice(0,10)}.` : '';
  return {
    subject: `Your Bago welcome bonus is here: ${amount}`,
    html: brandedWelcomeCreditHtml(entry),
    body: `Welcome to Bago! 🎉\n\nWe've added ${amount} in shipping credit to your account. Choose Shipping credits at checkout to use it toward eligible Bago service fees.${expiry}\n\nThis bonus is not cash and cannot be withdrawn.\n\nWelcome aboard,\nThe Bago Team`,
  };
}

// Runs in the same transaction as the credit grant, so a process crash cannot
// grant credit and silently lose its email, or email a rolled-back grant.
export async function enqueueWelcomeCreditEmail(client, entry, campaign, userId) {
  const profile = (await client.query('SELECT email FROM public.profiles WHERE id = $1', [userId])).rows[0];
  if (!profile?.email) throw new Error('Welcome credit recipient email is missing.');
  const message = welcomeCreditEmail(entry, campaign);
  await client.query(`INSERT INTO public.reward_email_outbox (idempotency_key,recipient,subject,body,body_html)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (idempotency_key) DO NOTHING`, [`welcome-credit:${entry.id}`, profile.email, message.subject, message.body, message.html]);
}

// One email per user, campaign and paused bonus type; never mention funding.
export async function enqueueBonusPausedEmail(client,campaign,userId,kind) {
  const profile=(await client.query('SELECT email FROM public.profiles WHERE id=$1',[userId])).rows[0];
  if(!profile?.email)return;
  const label=kind==='welcome_credit'?'welcome':'referral';
  await client.query(`INSERT INTO public.reward_email_outbox(idempotency_key,recipient,subject,body)
    VALUES($1,$2,$3,$4) ON CONFLICT(idempotency_key) DO NOTHING`,[
    `bonus-paused:${campaign.id}:${kind}:${userId}`,profile.email,`Bago ${label} bonus is currently paused`,
    `Hi there,\n\nOur ${label} bonus is currently paused. Rewards you've already earned remain subject to their existing terms.\n\nThank you for being part of Bago.\nThe Bago Team`,
  ]);
}

export async function dispatchRewardEmails() {
  const token = randomUUID();
  const due = await query(`WITH due AS (SELECT id FROM public.reward_email_outbox
    WHERE status = 'pending' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
    ORDER BY next_attempt_at LIMIT 10 FOR UPDATE SKIP LOCKED)
    UPDATE public.reward_email_outbox o SET lease_until = now() + interval '5 minutes', claim_token = $1, attempts = attempts + 1
    FROM due WHERE o.id = due.id RETURNING o.*`, [token]);
  for (const email of due.rows) {
    try {
      if (!resend) throw Error('Email is not configured.');
      const response = await resend.emails.send({from: process.env.RESEND_FROM || 'Bago <no-reply@sendwithbago.com>', to: email.recipient, subject: email.subject, text: email.body, ...(email.body_html ? {html:email.body_html} : {})}, {idempotencyKey: email.idempotency_key});
      if (response?.error || !response?.data?.id) throw Error('Email provider did not confirm acceptance.');
      await query("UPDATE public.reward_email_outbox SET status = 'sent', sent_at = now(), lease_until = NULL WHERE id = $1 AND claim_token = $2", [email.id, token]);
    } catch {
      const exhausted = email.attempts >= 6;
      await query(`UPDATE public.reward_email_outbox SET status = $3, next_attempt_at = now() + ($4 * interval '1 millisecond'), lease_until = NULL WHERE id = $1 AND claim_token = $2`, [email.id, token, exhausted ? 'failed' : 'pending', retryDelayMs(email.attempts)]);
      if (exhausted) {
        const paused = email.idempotency_key?.startsWith('bonus-paused:');
        await reportIncident({source:'email',code:paused?'bonus_pause_email_failed':'welcome_bonus_email_failed',entityId:email.id,
          summary:paused?'A bonus-status email could not be delivered after retries.':'A welcome-bonus email could not be delivered after retries.',
          action:paused?'Check email provider configuration, delivery logs and the queued bonus-status email.':'Check email provider configuration and delivery logs; confirm the credit exists and contact the customer through verified support channels.'});
      }
    }
  }
  return due.rows.length;
}
