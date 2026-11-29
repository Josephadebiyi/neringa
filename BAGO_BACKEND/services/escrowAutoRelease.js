// Called inside a transaction. Lock and recheck before changing any balance.
export async function releaseEligibleEscrow(client, requestId) {
  const row = (await client.query(`SELECT * FROM public.shipment_requests WHERE id = $1 FOR UPDATE`, [requestId])).rows[0];
  if (!row || ['refunded', 'refund_pending', 'partially_refunded', 'refund_failed', 'payment_reuse_blocked'].includes(row.payment_status) || row.status !== 'completed' || !row.sender_proof_url || row.sender_received || row.auto_released || row.fast_payout_released_at || (row.dispute && row.dispute.status !== 'resolved')) return false;
  const updated = new Date(row.updated_at).getTime();
  if (!Number.isFinite(updated) || Date.now() - updated < 48 * 3600000) return false;
  if ((await client.query("SELECT 1 FROM public.wallet_transactions WHERE request_id = $1 AND user_id = $2 AND type = 'earning' LIMIT 1", [row.id, row.traveler_id])).rows.length) return false;
  const wallet = (await client.query('SELECT id, currency FROM public.wallet_accounts WHERE user_id = $1 FOR UPDATE', [row.traveler_id])).rows[0];
  if (!wallet) throw new Error('Escrow wallet is missing.');
  const holds = (await client.query(`SELECT currency, SUM(amount) AS amount FROM public.wallet_transactions
    WHERE request_id = $1 AND user_id = $2 AND type = 'escrow_hold' AND status = 'completed' GROUP BY currency`, [row.id, row.traveler_id])).rows;
  if (holds.length !== 1 || holds[0].currency !== wallet.currency) throw new Error('Escrow currency reconciliation required.');
  const amount = Number(holds[0].amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Escrow ledger reconciliation required.');
  const moved = await client.query(`UPDATE public.wallet_accounts SET escrow_balance = escrow_balance - $2,
    available_balance = available_balance + $2, updated_at = now()
    WHERE id = $1 AND escrow_balance >= $2 RETURNING id`, [wallet.id, holds[0].amount]);
  if (!moved.rows.length) throw new Error('Escrow balance reconciliation required.');
  await client.query(`INSERT INTO public.wallet_transactions (wallet_id,user_id,request_id,type,amount,currency,status,description,metadata)
    VALUES ($1,$2,$3,'earning',$4,$5,'completed','Delivery escrow auto-release',$6)`,
  [wallet.id,row.traveler_id,row.id,holds[0].amount,wallet.currency,JSON.stringify({ autoRelease: true })]);
  await client.query('UPDATE public.shipment_requests SET auto_released = true, updated_at = now() WHERE id = $1', [row.id]);
  return true;
}
