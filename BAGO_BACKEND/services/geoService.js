// Location logic for Bago 2.0: delivery category classification, local
// search radius per market, and nearby online partners.
//
// Distance work happens in Postgres with plain lat/lng columns: an indexed
// bounding box narrows the rows, then the haversine formula gives the exact
// distance. No Google API call is made for nearby search.

import { query } from '../lib/postgres/db.js';
import { toCountryCode } from './countryCodes.js';

const EARTH_KM = 6371.0088;
export const PRESENCE_STALE_MINUTES = 10;

// Continent per ISO country code, used to tell international from
// intercontinental. Unlisted codes fall back to "international".
const CONTINENT = {};
const add = (continent, codes) => codes.split(' ').forEach((c) => { CONTINENT[c] = continent; });
add('AF', 'DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW');
add('EU', 'AL AD AT BY BE BA BG HR CY CZ DK EE FI FR DE GR HU IS IE IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB VA');
add('AS', 'AF AM AZ BH BD BT BN KH CN GE IN ID IR IQ IL JP JO KZ KW KG LA LB MY MV MN MM NP KP OM PK PS PH QA SA SG KR LK SY TW TJ TH TL TR TM AE UZ VN YE HK MO');
add('NA', 'AG BS BB BZ CA CR CU DM DO SV GD GT HT HN JM MX NI PA KN LC VC TT US PR');
add('SA', 'AR BO BR CL CO EC GY PY PE SR UY VE');
add('OC', 'AU FJ KI MH FM NR NZ PW PG WS SB TO TV VU');

export function continentOf(countryCode) {
  return CONTINENT[toCountryCode(countryCode)] || null;
}

const rad = (d) => (d * Math.PI) / 180;

export function haversineKm(a, b) {
  const valid = (p) => p?.lat != null && p?.lng != null
    && String(p.lat).trim() !== '' && String(p.lng).trim() !== ''
    && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))
    && Math.abs(Number(p.lat)) <= 90 && Math.abs(Number(p.lng)) <= 180;
  if (!valid(a) || !valid(b)) return null;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * local            same city / metro area (short distance, same country)
 * intercity        same country, different city (Lagos -> Abuja)
 * international    different country, same continent (Lagos -> Accra)
 * intercontinental different continent (Lagos -> London)
 *
 * Each point is { lat, lng, countryCode, city }. Coordinates are preferred;
 * city/country names are used when coordinates are missing.
 */
export function classifyDelivery(from, to, { localMaxKm = 60 } = {}) {
  const fromCountry = toCountryCode(from?.countryCode || from?.country);
  const toCountry = toCountryCode(to?.countryCode || to?.country);
  const distanceKm = haversineKm(from, to);

  if (fromCountry && toCountry && fromCountry !== toCountry) {
    const fc = continentOf(fromCountry);
    const tc = continentOf(toCountry);
    return {
      category: fc && tc && fc !== tc ? 'intercontinental' : 'international',
      distanceKm: distanceKm == null ? null : Math.round(distanceKm * 10) / 10,
    };
  }

  // State/region selections are valid for broad search, but are not exact
  // pickup addresses. Never classify two region centroids as a local job.
  const broad = (point) => ['country', 'state', 'region', 'county'].includes(point?.placeType);
  const differentRegions = from?.region && to?.region
    && String(from.region).trim().toLowerCase() !== String(to.region).trim().toLowerCase();
  if (broad(from) || broad(to) || differentRegions) {
    return { category: 'intercity', distanceKm: distanceKm == null ? null : Math.round(distanceKm * 10) / 10,
      requiresExactAddress: Boolean(broad(from) || broad(to)) };
  }

  if (distanceKm != null) {
    return {
      category: distanceKm <= localMaxKm ? 'local' : 'intercity',
      distanceKm: Math.round(distanceKm * 10) / 10,
    };
  }

  const sameCity = from?.city && to?.city
    && String(from.city).trim().toLowerCase() === String(to.city).trim().toLowerCase();
  return { category: sameCity ? 'local' : 'intercity', distanceKm: null };
}

/** Radius settings for a market; most specific row wins, then the '*' row. */
export async function getRegionSettings({ countryCode, city } = {}) {
  const code = toCountryCode(countryCode) || '*';
  const cityKey = city ? String(city).trim() : '*';
  const fallback = { default_radius_km: 3, max_radius_km: 5, local_max_km: 60, bookings_enabled: false };
  try {
    const result = await query(
      `SELECT * FROM public.service_regions
       WHERE country_code IN ($1, '*') AND (lower(city) = lower($2) OR city = '*')
       ORDER BY (country_code <> '*')::int * 2 + (city <> '*')::int DESC
       LIMIT 1`,
      [code, cityKey],
    );
    const row = result.rows[0];
    if (!row) return fallback;
    return {
      default_radius_km: Number(row.default_radius_km),
      max_radius_km: Number(row.max_radius_km),
      local_max_km: Number(row.local_max_km),
      bookings_enabled: row.bookings_enabled === true,
    };
  } catch {
    return fallback;
  }
}

/** Degrees of latitude/longitude that cover `km` around a point. */
export function boundingBox(lat, lng, km) {
  const dLat = km / 111.32;
  const dLng = km / (111.32 * Math.max(0.01, Math.cos(rad(lat))));
  return { minLat: lat - dLat, maxLat: lat + dLat, minLng: lng - dLng, maxLng: lng + dLng };
}

const GRID_DEG = 0.002; // ~220 m of latitude
export const snapToGrid = (v) => Math.round(Number(v) / GRID_DEG) * GRID_DEG;

const SORTS = {
  distance: 'distance_km ASC',
  price: 'pp.base_price ASC NULLS LAST, distance_km ASC',
  rating: 'p.rating DESC NULLS LAST, distance_km ASC',
  availability: 'pp.location_updated_at DESC, distance_km ASC',
};

/**
 * Online partners near a pickup point. Offline partners and anyone whose
 * last location is older than PRESENCE_STALE_MINUTES are excluded. Exact
 * partner coordinates are never returned, only a rounded distance.
 */
export async function findNearbyPartners({ lat, lng, radiusKm, maxRadiusKm = 5, sort = 'distance', packageSize = null, excludeUserId = null, limit = 50 }) {
  if (lat == null || lng == null || String(lat).trim() === '' || String(lng).trim() === '') {
    throw Object.assign(new Error('A valid pickup location is required.'), { statusCode: 400 });
  }
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
    throw Object.assign(new Error('A valid pickup location is required.'), { statusCode: 400 });
  }
  const radius = Math.min(Math.max(Number(radiusKm) || 3, 0.1), maxRadiusKm);
  const box = boundingBox(la, ln, radius);
  const orderBy = SORTS[sort] || SORTS.distance;

  const result = await query(
    `SELECT * FROM (
       SELECT pp.user_id, pp.lat AS raw_lat, pp.lng AS raw_lng, pp.transport_method, pp.package_sizes, pp.base_price, pp.price_currency, pp.quote_only,
              pp.location_updated_at, pp.vehicle_id,
              p.first_name, p.account_type, p.company_name, p.trading_name, p.image_url, p.selected_avatar,
              p.rating, p.kyc_status,
              v.vehicle_type, v.make, v.model, v.colour, v.photo_url AS vehicle_photo_url,
              (SELECT count(*)::int FROM public.shipment_requests sr
                 WHERE sr.traveler_id = pp.user_id AND sr.status = 'completed') AS completed_deliveries,
              ${2 * EARTH_KM} * asin(sqrt(LEAST(1.0, GREATEST(0.0,
                power(sin(radians(pp.lat - $1) / 2), 2) +
                cos(radians($1)) * cos(radians(pp.lat)) * power(sin(radians(pp.lng - $2) / 2), 2)
              )))) AS distance_km
       FROM public.partner_presence pp
       JOIN public.profiles p ON p.id = pp.user_id
       LEFT JOIN public.vehicles v ON v.id = pp.vehicle_id AND v.is_active
       WHERE pp.is_online
         AND pp.location_updated_at > now() - make_interval(mins => $3)
         AND pp.lat BETWEEN $4 AND $5 AND pp.lng BETWEEN $6 AND $7
         AND p.kyc_status = 'approved'
         AND ($8::uuid IS NULL OR pp.user_id <> $8::uuid)
         AND ($9::text IS NULL OR $9 = ANY(pp.package_sizes) OR cardinality(pp.package_sizes) = 0)
     ) x
     WHERE distance_km <= $10
     ORDER BY ${orderBy.replace(/pp\.|p\./g, '')}
     LIMIT $11`,
    [la, ln, PRESENCE_STALE_MINUTES, box.minLat, box.maxLat, box.minLng, box.maxLng,
      excludeUserId, packageSize, radius, Math.min(Number(limit) || 50, 100)],
  );

  return {
    radiusKm: radius,
    partners: result.rows.map((r) => ({
      id: r.user_id,
      name: r.account_type === 'company' ? (r.trading_name || r.company_name) : r.first_name,
      isBusiness: r.account_type === 'company',
      avatarUrl: r.image_url || r.selected_avatar || null,
      verified: r.kyc_status === 'approved',
      rating: r.rating == null ? null : Number(r.rating),
      completedDeliveries: r.completed_deliveries,
      transportMethod: r.transport_method || r.vehicle_type || null,
      vehicle: r.vehicle_type ? {
        type: r.vehicle_type, make: r.make, model: r.model, colour: r.colour,
        photoUrl: r.vehicle_photo_url || null,
        isIllustration: !r.vehicle_photo_url,
      } : null,
      packageSizes: r.package_sizes || [],
      price: r.quote_only || r.base_price == null ? null : { amount: Number(r.base_price), currency: r.price_currency },
      quoteOnly: r.quote_only === true || r.base_price == null,
      distanceKm: Math.round(Number(r.distance_km) * 10) / 10,
      // Position snapped to a ~200 m grid: enough to place a map marker,
      // never the courier's exact location.
      approx: { lat: snapToGrid(r.raw_lat), lng: snapToGrid(r.raw_lng) },
      lastSeenAt: r.location_updated_at,
    })),
  };
}

export async function setPresence(userId, { online, lat, lng, vehicleId = null, transportMethod = null, packageSizes = [], basePrice = null, priceCurrency = null, quoteOnly = false }) {
  if (online) {
    const la = Number(lat);
    const ln = Number(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
      throw Object.assign(new Error('Your current location is needed to go online.'), { statusCode: 400 });
    }
    if (vehicleId) {
      const owns = await query('SELECT 1 FROM public.vehicles WHERE id = $1 AND user_id = $2 AND is_active', [vehicleId, userId]);
      if (!owns.rows[0]) throw Object.assign(new Error('Vehicle not found.'), { statusCode: 404 });
    }
    const result = await query(
      `INSERT INTO public.partner_presence
         (user_id, is_online, lat, lng, vehicle_id, transport_method, package_sizes, base_price, price_currency, quote_only,
          location_updated_at, went_online_at, updated_at)
       VALUES ($1, TRUE, $2, $3, $4, $5, $6, $7, $8, $9, now(), now(), now())
       ON CONFLICT (user_id) DO UPDATE SET
         is_online = TRUE, lat = EXCLUDED.lat, lng = EXCLUDED.lng, vehicle_id = EXCLUDED.vehicle_id,
         transport_method = EXCLUDED.transport_method, package_sizes = EXCLUDED.package_sizes,
         base_price = EXCLUDED.base_price, price_currency = EXCLUDED.price_currency, quote_only = EXCLUDED.quote_only,
         location_updated_at = EXCLUDED.location_updated_at,
         went_online_at = CASE WHEN public.partner_presence.is_online THEN public.partner_presence.went_online_at ELSE EXCLUDED.went_online_at END,
         updated_at = EXCLUDED.updated_at
       RETURNING is_online, vehicle_id, transport_method, package_sizes, base_price, price_currency, quote_only, went_online_at`,
      [userId, la, ln, vehicleId, transportMethod, packageSizes, basePrice, priceCurrency ? String(priceCurrency).toUpperCase() : null, quoteOnly === true],
    );
    return result.rows[0];
  }
  // Going offline clears the stored location.
  await query(
    `UPDATE public.partner_presence SET is_online = FALSE, lat = NULL, lng = NULL, updated_at = now() WHERE user_id = $1`,
    [userId],
  );
  return { is_online: false };
}

/** Location ping while online. Rate-limited by the route; ignored when offline. */
export async function pingPresence(userId, { lat, lng }) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) throw Object.assign(new Error('Invalid location.'), { statusCode: 400 });
  const result = await query(
    `UPDATE public.partner_presence SET lat = $2, lng = $3, location_updated_at = now(), updated_at = now()
     WHERE user_id = $1 AND is_online RETURNING is_online`,
    [userId, la, ln],
  );
  return { online: Boolean(result.rows[0]) };
}

/** Cron: take partners offline whose location has gone stale. */
export async function expireStalePresence() {
  const result = await query(
    `UPDATE public.partner_presence SET is_online = FALSE, lat = NULL, lng = NULL, updated_at = now()
     WHERE is_online AND location_updated_at < now() - interval '30 minutes'`,
  );
  return result.rowCount;
}
