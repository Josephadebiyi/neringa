import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const PUBLIC_URL = 'https://photon.komoot.io/';
const signingKey = process.env.PHOTON_PLACE_SIGNING_KEY || process.env.JWT_SECRET || randomBytes(32).toString('hex');
const cache = new Map();
const inflight = new Map();
let queue = Promise.resolve();
let lastRequest = 0;
let day = '';
let used = 0;
const fail = (message, statusCode = 502) => Object.assign(new Error(message), { statusCode });
const limit = () => Math.max(0, Number(process.env.ADDRESS_SEARCH_DAILY_CAP ?? 1000) || 0);
export const placesUsageToday = () => ({ provider: 'photon', day, used, cap: limit() });
const sign = (text) => createHmac('sha256', signingKey).update(`bago-place:${text}`).digest('base64url');
const identifier = (place) => {
  const payload = Buffer.from(JSON.stringify(place)).toString('base64url');
  return `photon:${payload}.${sign(payload)}`;
};
const clean = (v) => typeof v === 'string' ? v.trim().slice(0, 200) : '';

export function normalizePhoton(feature) {
  const p = feature?.properties || {};
  const [lng, lat] = feature?.geometry?.type === 'Point' ? feature.geometry.coordinates || [] : [];
  if (![lat, lng].every((v) => typeof v === 'number' && Number.isFinite(v)) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const code = clean(p.countrycode).toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  const country = new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
  const placeType = clean(p.type) || (p.osm_key === 'place' || p.osm_value === 'administrative' ? clean(p.osm_value) : '')
    || (p.housenumber ? 'building' : p.street ? 'street' : 'amenity');
  const primary = clean(p.name) || [clean(p.housenumber), clean(p.street)].filter(Boolean).join(' ') || clean(p.city) || clean(p.state) || country;
  const parts = [...new Set([clean(p.locality), clean(p.neighbourhood), clean(p.suburb), clean(p.district), clean(p.city), clean(p.county), clean(p.state), country].filter((v) => v && v.toLowerCase() !== primary.toLowerCase()))];
  const place = {
    primary, secondary: parts.join(', '), description: [primary, ...parts].join(', '),
    formatted: [primary, ...parts].join(', '), lat, lng, countryCode: code, country,
    city: clean(p.city) || (['city', 'town', 'village'].includes(placeType) ? primary : null),
    region: clean(p.state) || (['state', 'region'].includes(placeType) ? primary : null), district: clean(p.district) || clean(p.county) || null, placeType,
    street: clean(p.street) || null, streetNumber: clean(p.housenumber) || null,
    postalCode: clean(p.postcode) || null,
  };
  return { ...place, placeId: identifier(place) };
}

async function search(options, text) {
  const base = new URL(process.env.PHOTON_BASE_URL || PUBLIC_URL);
  if (!['https:', 'http:'].includes(base.protocol)) throw fail('Invalid address search configuration.', 503);
  const url = new URL('api/', base.href.endsWith('/') ? base : `${base.href}/`);
  url.searchParams.set('q', text);
  url.searchParams.set('limit', '20');
  url.searchParams.set('lang', /^[a-z]{2}$/.test(options.language || '') ? options.language : 'en');
  if (/^[a-z]{2}$/i.test(options.countryCode || '')) url.searchParams.set('countrycode', options.countryCode.toUpperCase());
  const { lat, lng } = options;
  if (lat != null && lng != null && String(lat).trim() && String(lng).trim() && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180) {
    url.searchParams.set('lat', String(Number(lat))); url.searchParams.set('lon', String(Number(lng)));
  }
  const cacheKey = url.toString();
  const hit = cache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.result;
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);
  if (inflight.size >= 20) throw fail('Address search is busy. Please try again.', 429);
  const work = queue.catch(() => {}).then(async () => {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) { day = today; used = 0; }
    if (used >= limit()) throw fail('Address search daily limit reached.', 429);
    const configured = Number(process.env.PHOTON_MIN_INTERVAL_MS);
    const minimum = base.hostname === 'photon.komoot.io' ? 1000 : 0;
    const interval = Number.isFinite(configured) ? Math.max(minimum, configured) : minimum;
    const delay = interval - (Date.now() - lastRequest);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    lastRequest = Date.now(); used++;
    let res;
    try { res = await fetch(url, { headers: { 'User-Agent': 'Bago/2.0 (+https://sendwithbago.com)', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) }); }
    catch { throw fail('Address search is temporarily unavailable.'); }
    if (!res.ok) throw fail('Address search is temporarily unavailable.', res.status === 429 ? 429 : 502);
    let data;
    try { data = await res.json(); } catch { throw fail('Invalid address search response.'); }
    // Keep settlement and local-area choices ahead of matching businesses/stations.
    // Dedupe only the same type at the same coordinate; a state and city may share a name.
    const areaTypes = new Set(['country', 'state', 'region', 'county', 'city', 'town', 'village', 'hamlet', 'district', 'suburb', 'quarter', 'neighbourhood', 'neighborhood', 'locality', 'borough', 'municipality', 'city_district', 'isolated_dwelling']);
    const seen = new Set();
    const suggestions = (Array.isArray(data.features) ? data.features : []).map(normalizePhoton).filter(Boolean).filter((p) => {
      const key = [p.countryCode, p.primary.toLowerCase(), p.placeType, p.lat.toFixed(5), p.lng.toFixed(5)].join('|');
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).sort((a, b) => Number(areaTypes.has(b.placeType)) - Number(areaTypes.has(a.placeType)));
    const result = { provider: 'photon', attribution: '© OpenStreetMap contributors', suggestions };
    if (cache.size >= 256) cache.delete(cache.keys().next().value);
    cache.set(cacheKey, { result, expires: Date.now() + 300000 });
    return result;
  });
  queue = work;
  inflight.set(cacheKey, work);
  try { return await work; } finally { inflight.delete(cacheKey); }
}

export async function autocomplete(options = {}) {
  const text = clean(options.input);
  if (text.length < 2) return { provider: 'photon', suggestions: [] };
  return search(options, text);
}

export async function placeDetails({ placeId } = {}) {
  const id = String(placeId || '');
  if (id.length > 7000 || !id.startsWith('photon:')) throw fail('Please search for that place again.', 400);
  const [payload, signature] = id.slice(7).split('.');
  const expected = sign(payload || '');
  if (!signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw fail('Please search for that place again.', 400);
  try { return { ...JSON.parse(Buffer.from(payload, 'base64url').toString()), placeId: id }; }
  catch { throw fail('Please search for that place again.', 400); }
}
