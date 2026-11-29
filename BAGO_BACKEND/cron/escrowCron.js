import cron from 'node-cron';
import { query, withTransaction } from '../lib/postgres/db.js';
import { releaseEligibleEscrow } from '../services/escrowAutoRelease.js';
import { runMonitoredJob } from '../services/operationalJobs.js';
import { reportIncident } from '../services/operationalIncidents.js';

export const startEscrowAutoRelease = () => {
  cron.schedule('0 * * * *', () => runMonitoredJob('escrow-auto-release', async () => {
    const rows = (await query(`SELECT id FROM public.shipment_requests
      WHERE status = 'completed' AND sender_proof_url IS NOT NULL
        AND coalesce(sender_received,false) = false AND coalesce(auto_released,false) = false
        AND fast_payout_released_at IS NULL AND updated_at < now() - interval '48 hours'
        AND (dispute IS NULL OR dispute->>'status' = 'resolved') ORDER BY updated_at LIMIT 500`)).rows;
    for (const row of rows) {
      try { await withTransaction((client) => releaseEligibleEscrow(client, row.id)); }
      catch {
        await reportIncident({ source: 'escrow', code: 'release_reconciliation_required', entityId: row.id, severity: 'critical',
          summary: 'A delivery escrow release could not be completed safely.',
          action: 'Compare the shipment holds, earnings and wallet currency/balance. Reconcile the ledger; never credit a wallet manually without checking prior releases.' });
      }
    }
  }));
};
