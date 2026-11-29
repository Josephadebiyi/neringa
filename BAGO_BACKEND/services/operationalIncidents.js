import { createHash, randomUUID } from 'node:crypto';
import { query } from '../lib/postgres/db.js';
import { resend } from './resendClient.js';

// Callers supply fixed, safe descriptions. Raw provider errors, headers and
// customer data must never enter alerts or the admin incident feed.
export async function reportIncident({ source, code, summary, action, entityId = null, severity = 'error' }) {
  const fingerprint = createHash('sha256').update(JSON.stringify([source, code, entityId])).digest('hex');
  try {
    const result = await query(`INSERT INTO public.operational_incidents
      (fingerprint,source,code,summary,action,entity_id,severity) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (fingerprint) DO UPDATE SET
        occurrences = operational_incidents.occurrences + 1, last_seen_at = now(),
        status = CASE WHEN operational_incidents.status = 'resolved' THEN 'open' ELSE operational_incidents.status END,
        notification_status = CASE WHEN operational_incidents.status = 'resolved' THEN 'pending' ELSE operational_incidents.notification_status END,
        notification_attempts = CASE WHEN operational_incidents.status = 'resolved' THEN 0 ELSE operational_incidents.notification_attempts END,
        next_notification_at = CASE WHEN operational_incidents.status = 'resolved' THEN now() ELSE operational_incidents.next_notification_at END,
        notification_generation = CASE WHEN operational_incidents.status = 'resolved' THEN gen_random_uuid() ELSE operational_incidents.notification_generation END,
        resolved_at = NULL, resolved_by = NULL RETURNING id`,
    [fingerprint, source, code, summary, action, entityId, severity]);
    return result.rows[0]?.id;
  } catch {
    console.error(JSON.stringify({ event: 'operational_incident_persistence_failed', source, code, severity }));
    const recipients = (process.env.OPERATIONS_ALERT_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (resend && recipients.length) {
      try {
        const result = await resend.emails.send({ from: process.env.OPERATIONS_ALERT_FROM || process.env.RESEND_FROM || 'Bago Operations <admin@sendwithbago.com>',
          to: recipients.slice(0, 50), subject: 'Bago infrastructure requires attention',
          text: `Incident storage is unavailable. Source: ${source}. Code: ${code}. Check the database and server logs immediately.` },
        { idempotencyKey: `bago-db-fallback-${fingerprint}-${Math.floor(Date.now() / 1800000)}` });
        if (result?.error || !result?.data?.id) throw Error('Fallback email was not accepted.');
      } catch { console.error(JSON.stringify({ event: 'operational_incident_fallback_email_failed', source, code })); }
    }
    return null;
  }
}

export function retryDelayMs(attempt, random = Math.random) {
  return Math.min(3600000, 30000 * 2 ** Math.max(0, attempt - 1)) + Math.floor(random() * 10000);
}

export async function dispatchIncidentNotifications() {
  // Claims are durable and expire after crashes. SKIP LOCKED prevents two
  // server instances sending the same item; the provider key handles ambiguity.
  const token = randomUUID();
  const result = await query(`WITH due AS (
    SELECT id FROM public.operational_incidents WHERE notification_status = 'pending'
      AND status <> 'resolved' AND next_notification_at <= now()
      AND (notification_lease_until IS NULL OR notification_lease_until < now())
    ORDER BY next_notification_at LIMIT 10 FOR UPDATE SKIP LOCKED
  ) UPDATE public.operational_incidents i SET notification_lease_until = now() + interval '5 minutes',
      notification_token = $1, notification_attempts = notification_attempts + 1
    FROM due WHERE i.id = due.id RETURNING i.*`, [token]);
  for (const incident of result.rows) {
    try {
      const configured = (process.env.OPERATIONS_ALERT_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);
      const admins = configured.length ? configured : (await query("SELECT email FROM public.admin_users WHERE is_active = true AND role = 'SUPER_ADMIN' AND email IS NOT NULL")).rows.map((r) => r.email);
      if (!resend || !admins.length) throw new Error('Alert delivery is not configured.');
      const response = await resend.emails.send({
        from: process.env.OPERATIONS_ALERT_FROM || process.env.RESEND_FROM || 'Bago Operations <admin@sendwithbago.com>',
        to: [...new Set(admins)].slice(0, 50),
        subject: `Bago: action required — ${incident.code}`,
        text: `${incident.summary}\n\nAction: ${incident.action}\nIncident: ${incident.id}\nSource: ${incident.source}\nOpen the admin Operations incidents page to acknowledge or resolve.`,
      }, { idempotencyKey: `bago-incident-${incident.id}-${incident.notification_generation}` });
      if (response?.error || !response?.data?.id) throw new Error('Provider did not confirm delivery.');
      await query(`UPDATE public.operational_incidents SET notification_status = 'sent', notified_at = now(),
        notification_lease_until = NULL WHERE id = $1 AND notification_token = $2`, [incident.id, token]);
    } catch {
      const exhausted = incident.notification_attempts >= 6;
      await query(`UPDATE public.operational_incidents SET notification_status = $3,
        next_notification_at = now() + ($4 * interval '1 millisecond'), notification_lease_until = NULL
        WHERE id = $1 AND notification_token = $2`,
      [incident.id, token, exhausted ? 'failed' : 'pending', retryDelayMs(incident.notification_attempts)]);
      console.error(JSON.stringify({ event: exhausted ? 'admin_alert_delivery_exhausted' : 'admin_alert_delivery_retry', incidentId: incident.id }));
    }
  }
  return result.rows.length;
}

export async function listIncidents(status = 'open') {
  return (await query(`SELECT * FROM public.operational_incidents WHERE ($1::text IS NULL OR status = $1)
    ORDER BY last_seen_at DESC LIMIT 200`, [status === 'all' ? null : status])).rows;
}

export async function updateIncident(id, status, adminId) {
  if (!['acknowledged', 'resolved'].includes(status)) throw Object.assign(new Error('Choose acknowledged or resolved.'), { statusCode: 400 });
  const result = await query(`UPDATE public.operational_incidents SET status = $2,
    resolved_at = CASE WHEN $2 = 'resolved' THEN now() ELSE NULL END,
    resolved_by = CASE WHEN $2 = 'resolved' THEN $3::uuid ELSE NULL END
    WHERE id = $1 RETURNING *`, [id, status, adminId]);
  if (!result.rows[0]) throw Object.assign(new Error('Incident not found.'), { statusCode: 404 });
  return result.rows[0];
}

export async function retryIncidentNotification(id) {
  return (await query(`UPDATE public.operational_incidents SET notification_status='pending', notification_attempts=0,
    next_notification_at=now(), notification_lease_until=NULL WHERE id=$1 AND notification_status='failed' RETURNING id`, [id])).rows[0];
}
