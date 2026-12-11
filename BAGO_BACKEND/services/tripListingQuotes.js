import { query } from '../lib/postgres/db.js';
import { buildShipmentCheckoutPreview } from '../controllers/CurrencyController.js';
const pending = new Map();
const keyFor = trip => JSON.stringify([trip.pricePerKg, trip.currency, trip.userId, trip.fromLocation, trip.fromCountry, trip.toCountry, trip.deliveryCategory]);
export async function attachListingQuotes(trips, currency) {
  const code = String(currency || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code) || !trips.length) return trips;
  const cached = await query(`select trip_id, rate_key, quote from public.trip_listing_quotes
    where trip_id = any($1::uuid[]) and currency = $2 and expires_at > now()`, [trips.map(t => t.id), code]);
  const byId = new Map(cached.rows.map(row => [row.trip_id, row]));
  // Limit cold-cache work to four concurrent pricing calculations.
  let cursor = 0;
  await Promise.all(Array.from({length: Math.min(4, trips.length)}, async () => {
    while (cursor < trips.length) {
      const trip = trips[cursor++];
      const key = keyFor(trip);
      const hit = byId.get(trip.id);
      if (hit?.rate_key === key) { trip.senderListingQuote = hit.quote; continue; }
      const pendingKey = `${trip.id}|${code}|${key}`;
      try {
        let task = pending.get(pendingKey);
        if (!task) {
          task = (async () => {
            const quote = await buildShipmentCheckoutPreview({tripId: trip.id, listingTrip: trip,
              weight: 1, senderCurrency: code, declaredValue: 0, insurance: false});
            const summary = {currency: code, amount: quote.shippingAmount};
            await query(`insert into public.trip_listing_quotes (trip_id,currency,rate_key,quote,expires_at)
              values ($1,$2,$3,$4::jsonb,now() + interval '10 minutes')
              on conflict (trip_id,currency) do update set rate_key=excluded.rate_key,
              quote=excluded.quote,expires_at=excluded.expires_at`, [trip.id,code,key,JSON.stringify(summary)]);
            return summary;
          })().finally(() => pending.delete(pendingKey));
          pending.set(pendingKey, task);
        }
        trip.senderListingQuote = await task;
      } catch (error) { console.warn('Listing quote unavailable:', error.message); }
    }
  }));
  return trips;
}
export async function prepareListingQuotes(trips) {
  // Prewarm common sender currencies before approval returns.
  for (const currency of ['EUR', 'GBP', 'USD', 'NGN']) {
    try { await attachListingQuotes(trips, currency); }
    catch (error) { console.warn('Approval quote prewarm failed:', error.message); }
  }
}
