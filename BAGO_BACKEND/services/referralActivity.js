// A posted trip or an unpaid/cancelled request is not meaningful app use.
// A confirmed paid booking as sender, or a completed paid delivery as carrier,
// qualifies; self-referral/collusive deliveries and open disputes do not.
export async function findReferralActivity(client, userId, referrerId) {
  const result = await client.query(`SELECT sr.id FROM public.shipment_requests sr
    WHERE sr.sender_id IS DISTINCT FROM sr.traveler_id
      AND sr.payment_status IN ('paid','paid_escrow','captured','released')
      AND coalesce(sr.traveler_payout, sr.amount, 0) > 0
      AND (sr.dispute IS NULL OR sr.dispute->>'status' = 'resolved')
      AND ((sr.sender_id = $1 AND sr.traveler_id IS DISTINCT FROM $2::uuid
          AND sr.status NOT IN ('cancelled','rejected','refund_approved','partial_refund_approved'))
        OR (sr.traveler_id = $1 AND sr.sender_id IS DISTINCT FROM $2::uuid AND sr.status = 'completed'))
    ORDER BY sr.created_at LIMIT 1`, [userId, referrerId]);
  return result.rows[0]?.id || null;
}
