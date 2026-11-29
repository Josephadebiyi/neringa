// Share & Book Me (Bago 2.0): permanent personal links
// (sendwithbago.com/book/{slug}) plus link conversion tracking. Trip links
// (/trip/{id}) already exist and are tracked here too.

import { query } from '../lib/postgres/db.js';

const RESERVED = new Set([
  'admin', 'api', 'app', 'book', 'trip', 'trips', 'login', 'signup', 'support', 'help', 'bago', 'sendwithbago',
  'dashboard', 'settings', 'search', 'about', 'terms', 'privacy', 'track', 'business',
]);

export function slugify(value) {
  return String(value || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 30);
}

export function validateSlug(slug) {
  const s = String(slug || '').toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/.test(s)) {
    throw Object.assign(new Error('Use 3 to 30 letters, numbers or dashes.'), { statusCode: 400 });
  }
  if (RESERVED.has(s)) throw Object.assign(new Error('That link name is reserved.'), { statusCode: 400 });
  return s;
}

export function bookingUrl(slug) {
  const base = (process.env.PUBLIC_WEB_URL || 'https://sendwithbago.com').replace(/\/+$/, '');
  return `${base}/book/${slug}`;
}

/** Returns the user's slug, creating one from their name on first use. */
export async function ensureBookingSlug(userId) {
  const row = (await query(
    'SELECT booking_slug, first_name, account_type, trading_name, company_name FROM public.profiles WHERE id = $1',
    [userId],
  )).rows[0];
  if (!row) throw Object.assign(new Error('Profile not found.'), { statusCode: 404 });
  if (row.booking_slug) return { slug: row.booking_slug, url: bookingUrl(row.booking_slug) };

  const baseName = row.account_type === 'company' ? (row.trading_name || row.company_name) : row.first_name;
  const base = slugify(baseName) || 'bago';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${Math.random().toString(36).slice(2, 6)}`;
    const candidate = `${base.slice(0, 30 - suffix.length)}${suffix}`;
    if (candidate.length < 3 || RESERVED.has(candidate)) continue;
    try {
      const updated = await query(
        `UPDATE public.profiles SET booking_slug = $2 WHERE id = $1 AND booking_slug IS NULL RETURNING booking_slug`,
        [userId, candidate],
      );
      if (updated.rows[0]) return { slug: candidate, url: bookingUrl(candidate) };
      const again = (await query('SELECT booking_slug FROM public.profiles WHERE id = $1', [userId])).rows[0];
      if (again?.booking_slug) return { slug: again.booking_slug, url: bookingUrl(again.booking_slug) };
    } catch (error) {
      if (error.code !== '23505') throw error; // unique violation -> try another suffix
    }
  }
  throw Object.assign(new Error('Could not create a link name. Choose one yourself.'), { statusCode: 409 });
}

export async function changeBookingSlug(userId, slug) {
  const s = validateSlug(slug);
  try {
    await query('UPDATE public.profiles SET booking_slug = $2 WHERE id = $1', [userId, s]);
  } catch (error) {
    if (error.code === '23505') throw Object.assign(new Error('That link name is taken.'), { statusCode: 409 });
    throw error;
  }
  return { slug: s, url: bookingUrl(s) };
}

/** Public data for a /book/{slug} page. No contact details or private data. */
export async function getPublicPartner(slug) {
  const s = String(slug || '').toLowerCase();
  if (!/^[a-z0-9-]{3,30}$/.test(s)) return null;
  const p = (await query(
    `SELECT p.id, p.first_name, p.account_type, p.trading_name, p.company_name, p.image_url, p.selected_avatar,
            p.rating, p.kyc_status, p.country,
            (SELECT count(*)::int FROM public.shipment_requests sr WHERE sr.traveler_id = p.id AND sr.status = 'completed') AS completed_deliveries
     FROM public.profiles p WHERE lower(p.booking_slug) = $1`,
    [s],
  )).rows[0];
  if (!p) return null;
  const trips = (await query(
    `SELECT id, from_location, from_country, to_location, to_country, departure_date, arrival_date,
            available_kg, price_per_kg, currency, travel_means
     FROM public.trips
     -- Same visibility rule as public trip search.
     WHERE user_id = $1 AND status::text IN ('verified', 'active', 'approved', 'live')
       AND COALESCE(travel_document_verified, false) = true
       AND (departure_date IS NULL OR departure_date >= now() - interval '1 day')
       AND COALESCE(available_kg, 0) > 0
     ORDER BY departure_date NULLS LAST LIMIT 20`,
    [p.id],
  )).rows;
  return {
    id: p.id,
    slug: s,
    name: p.account_type === 'company' ? (p.trading_name || p.company_name) : p.first_name,
    isBusiness: p.account_type === 'company',
    avatarUrl: p.image_url || p.selected_avatar || null,
    verified: p.kyc_status === 'approved',
    rating: p.rating == null ? null : Number(p.rating),
    completedDeliveries: p.completed_deliveries,
    country: p.country,
    url: bookingUrl(s),
    trips: trips.map((t) => ({
      id: t.id,
      from: t.from_location, fromCountry: t.from_country,
      to: t.to_location, toCountry: t.to_country,
      departureDate: t.departure_date, arrivalDate: t.arrival_date,
      availableKg: Number(t.available_kg), pricePerKg: Number(t.price_per_kg), currency: t.currency,
      transportMethod: t.travel_means,
    })),
  };
}

const EVENTS = new Set(['visit', 'signup', 'booking', 'completed']);
const TYPES = new Set(['trip', 'partner', 'referral']);

export async function recordLinkEvent({ linkType, targetId, event, userId = null, requestId = null, channel = null }) {
  if (!TYPES.has(linkType) || !EVENTS.has(event) || !targetId) return;
  await query(
    `INSERT INTO public.link_events (link_type, target_id, event, user_id, request_id, channel)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [linkType, String(targetId).slice(0, 80), event, userId, requestId, channel ? String(channel).slice(0, 20) : null],
  ).catch((error) => console.warn('link event not recorded:', error.message));
}

export async function getLinkStats(userId) {
  const profile = (await query('SELECT booking_slug FROM public.profiles WHERE id = $1', [userId])).rows[0];
  const tripIds = (await query('SELECT id::text FROM public.trips WHERE user_id = $1', [userId])).rows.map((r) => r.id);
  const targets = [...tripIds.map((id) => ['trip', id]), ...(profile?.booking_slug ? [['partner', profile.booking_slug]] : [])];
  if (targets.length === 0) return { visits: 0, signups: 0, bookings: 0, completed: 0 };
  const result = await query(
    `SELECT event, count(*)::int AS n FROM public.link_events
     WHERE (link_type = 'trip' AND target_id = ANY($1)) OR (link_type = 'partner' AND target_id = $2)
     GROUP BY event`,
    [tripIds, profile?.booking_slug || null],
  );
  const counts = Object.fromEntries(result.rows.map((r) => [r.event, r.n]));
  return { visits: counts.visit || 0, signups: counts.signup || 0, bookings: counts.booking || 0, completed: counts.completed || 0 };
}
