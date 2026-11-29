import cron from 'node-cron';
import { dispatchRewardEmails } from './rewardEmailOutbox.js';
import { query, withTransaction } from '../lib/postgres/db.js';
import { reportIncident, dispatchIncidentNotifications } from './operationalIncidents.js';

// Only explicitly repeatable reads/idempotent syncs may use this helper.
// Never wrap a charge, payout, refund, booking or reward grant in retries.
export async function retrySafeOperation(fn, { attempts = 3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = Math.random } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (error) {
      const status = Number(error.statusCode || error.response?.status || error.status);
      const transient = status === 429 || status >= 500 || ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','ENOTFOUND','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT'].includes(error.code);
      if (!transient || attempt >= attempts) throw error;
      await sleep(Math.min(5000, 250 * 2 ** (attempt - 1)) + Math.floor(random() * 250));
    }
  }
}

export async function runMonitoredJob(name, fn) {
  try {
    // Transaction-scoped advisory lock is released even when a worker dies.
    return await withTransaction(async (client) => {
      const lock = await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [`bago-job:${name}`]);
      if (!lock.rows[0]?.acquired) return;
      await client.query(`INSERT INTO public.operational_job_health(name,last_started_at) VALUES($1,now()) ON CONFLICT(name) DO UPDATE SET last_started_at=now()`, [name]);
      const result = await fn();
      await client.query(`UPDATE public.operational_job_health SET last_succeeded_at=now(), consecutive_failures=0 WHERE name=$1`, [name]);
      return result;
    });
  } catch {
    await query(`INSERT INTO public.operational_job_health(name,last_failed_at,consecutive_failures) VALUES($1,now(),1) ON CONFLICT(name) DO UPDATE SET last_failed_at=now(), consecutive_failures=operational_job_health.consecutive_failures+1`, [name]).catch(() => {});
    await reportIncident({ source: 'background_job', code: name,
      summary: `Background job failed: ${name}.`,
      action: 'Check worker and database logs, resolve the cause, then verify the next scheduled run. Do not manually repeat financial operations without checking their ledger.' });
  }
}

export function startOperationalMonitoring() {
  cron.schedule('* * * * *', () => runMonitoredJob('admin-alert-delivery', dispatchIncidentNotifications));
  cron.schedule('* * * * *', () => runMonitoredJob('reward-email-delivery', dispatchRewardEmails));
  // Persisted reconciliation states survive restarts and remain visible even
  // when the original request handler crashed before recording an incident.
  cron.schedule('*/5 * * * *', () => runMonitoredJob('reconciliation-monitor', async () => {
    const result = await query(`SELECT request_id AS id FROM public.shipment_refund_attempts
      WHERE refund_info->>'status' = 'reconciliation_required' LIMIT 100`);
    for (const row of result.rows) await reportIncident({ source: 'refund', code: 'reconciliation_required', entityId: row.id,
      summary: 'A refund has an uncertain processor outcome.',
      action: 'Compare the processor refund reference with the shipment ledger. Reconcile the existing attempt; never send a second refund blindly.' });
  }));
}
