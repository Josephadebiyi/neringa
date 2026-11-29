import { randomUUID } from 'node:crypto';
import { query } from '../lib/postgres/db.js';
import { resend } from './resendClient.js';
import { retryDelayMs, reportIncident } from './operationalIncidents.js';

export function welcomeCreditEmail(entry, campaign) {
  const amount = `${entry.currency} ${Number(entry.amount).toFixed(2)}`;
  const base = `${campaign.currency} ${Number(campaign.welcome_credit).toFixed(2)}`;
  const expiry = entry.expires_at ? new Date(entry.expires_at).toISOString().slice(0, 10) : 'No scheduled expiry';
  return {
    subject: `Your Bago welcome shipping credit: ${amount}`,
    body: `Your welcome shipping credit of ${amount} has been added to your Bago account after identity verification. Campaign base: ${base}.\n\n` +
      `To use it, start a shipment and choose Shipping credits in the payment screen. Credits cover up to ${Number(campaign.max_redemption_fee_share || 0) * 100}% of Bago's service fee, subject to the eligible amount shown at checkout. They do not cover the full delivery charge. Pay any remainder with an available payment method.\n\n` +
      `Expiry: ${expiry}. Shipping credit is promotional value, not cash. It cannot be withdrawn, transferred or exchanged for money. Eligibility, campaign limits and fraud checks apply. Converted credit is recorded at the grant exchange rate; currency previews may change. No cash payout is promised by registration.\n\n` +
      `Referral cash is separate from shipping credits. Check Profile → Bago Rewards for the current milestones and converted amounts. Credit-only payments, cancellations, refunds, disputed transactions, self-referrals and abuse do not qualify for real-spend rewards. Cash rewards remain subject to verification and the holding period.\n\n` +
      `Review your rewards and expiry in Profile → Bago Rewards. ${campaign.terms_url ? `Terms: ${campaign.terms_url}` : 'See the current campaign terms in the app.'} Contact support if the credited amount or eligibility looks incorrect.`,
  };
}

// Runs in the same transaction as the credit grant, so a process crash cannot
// grant credit and silently lose its email, or email a rolled-back grant.
export async function enqueueWelcomeCreditEmail(client, entry, campaign, userId) {
  const profile = (await client.query('SELECT email FROM public.profiles WHERE id = $1', [userId])).rows[0];
  if (!profile?.email) throw new Error('Welcome credit recipient email is missing.');
  const message = welcomeCreditEmail(entry, campaign);
  await client.query(`INSERT INTO public.reward_email_outbox (idempotency_key,recipient,subject,body)
    VALUES ($1,$2,$3,$4) ON CONFLICT (idempotency_key) DO NOTHING`, [`welcome-credit:${entry.id}`, profile.email, message.subject, message.body]);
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
      const response = await resend.emails.send({from: process.env.RESEND_FROM || 'Bago <no-reply@sendwithbago.com>', to: email.recipient, subject: email.subject, text: email.body}, {idempotencyKey: email.idempotency_key});
      if (response?.error || !response?.data?.id) throw Error('Email provider did not confirm acceptance.');
      await query("UPDATE public.reward_email_outbox SET status = 'sent', sent_at = now(), lease_until = NULL WHERE id = $1 AND claim_token = $2", [email.id, token]);
    } catch {
      const exhausted = email.attempts >= 6;
      await query(`UPDATE public.reward_email_outbox SET status = $3, next_attempt_at = now() + ($4 * interval '1 millisecond'), lease_until = NULL WHERE id = $1 AND claim_token = $2`, [email.id, token, exhausted ? 'failed' : 'pending', retryDelayMs(email.attempts)]);
      if (exhausted) await reportIncident({source: 'email', code: 'welcome_bonus_email_failed', entityId: email.id, summary: 'A welcome-bonus email could not be delivered after retries.', action: 'Check email provider configuration and delivery logs; confirm the credit exists and contact the customer through verified support channels.'});
    }
  }
  return due.rows.length;
}
