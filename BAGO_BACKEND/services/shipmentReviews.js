import { withTransaction } from '../lib/postgres/db.js';
const fail = (message, statusCode) => Object.assign(new Error(message), {statusCode});
export function validateReview(rating, comment) {
  const value = typeof rating === 'number' || (typeof rating === 'string' && rating.trim()) ? Number(rating) : NaN;
  if (!Number.isFinite(value) || value < 1 || value > 5) throw fail('Rating must be between 1 and 5.', 400);
  if (comment != null && (typeof comment !== 'string' || comment.length > 2000)) throw fail('Review comments must be text of 2,000 characters or fewer.', 400);
  return {rating:value,comment:comment?.trim() || null};
}
export async function submitShipmentReview({requestId,userId,rating,comment}) {
  const value = validateReview(rating,comment);
  return withTransaction(async (client) => {
    const row = (await client.query('SELECT id,trip_id,sender_id,traveler_id,status FROM public.shipment_requests WHERE id=$1 FOR UPDATE', [requestId])).rows[0];
    if (!row) throw fail('Shipment not found.',404);
    if (userId !== row.sender_id && userId !== row.traveler_id) throw fail('You can only review your own shipments.',403);
    if (row.status !== 'completed') throw fail('Reviews become available after delivery is completed.',409);
    const sender = userId === row.sender_id;
    const target = sender ? row.traveler_id : row.sender_id;
    if (!target || target === userId) throw fail('This shipment cannot be reviewed.',409);
    const inserted = await client.query(`INSERT INTO public.shipment_reviews(request_id,reviewer_id,target_user_id,reviewer_role,rating,comment)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(request_id,reviewer_id) DO NOTHING RETURNING id`,
    [requestId,userId,target,sender?'sender':'traveler',value.rating,value.comment]);
    if (!inserted.rows[0]) return {alreadySubmitted:true};
    if (sender) await client.query(`INSERT INTO public.trip_reviews(trip_id,user_id,request_id,rating,comment)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(request_id,user_id) WHERE request_id IS NOT NULL DO NOTHING`,
    [row.trip_id,userId,requestId,value.rating,value.comment]);
    return {id:inserted.rows[0].id,alreadySubmitted:false};
  });
}
