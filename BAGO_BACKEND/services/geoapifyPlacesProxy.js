// Provider-neutral address API. Geoapify is the default; explicitly select
// ADDRESS_SEARCH_PROVIDER=google only for a staged rollback to the old provider.
import * as google from './googlePlacesProxy.js';

const API = 'https://api.geoapify.com';
let day = '';
let used = 0;
const provider = () => process.env.ADDRESS_SEARCH_PROVIDER || 'geoapify';
const cap = () => {
  const value = Number(process.env.ADDRESS_SEARCH_DAILY_CAP || 20000);
  return Number.isFinite(value) && value >= 0 ? value : 20000;
};
const error = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const languageCode = (value) => /^[a-z]{2}(-[A-Za-z]{2})?$/.test(value || '') ? value : 'en';

async function request(path, parameters) {
  if (provider() !== 'geoapify') throw error('Unknown address provider configuration.', 503);
  const key = process.env.GEOAPIFY_API_KEY;
  if (!key) throw error('Address search is not configured.', 503);
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; used = 0; }
  if (used >= cap()) throw error('Address search is busy. Please try again later.', 429);
  used++;
  const url = new URL(path, API);
  for (const [name, value] of Object.entries(parameters)) {
    if (value != null && value !== '') url.searchParams.set(name, String(value));
  }
  url.searchParams.set('apiKey', key);
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  } catch {
    // Never log provider URLs: their query contains the server API key.
    throw error('Address search is temporarily unavailable.', 502);
  }
  if (!response.ok) throw error('Address search is temporarily unavailable.', response.status === 429 ? 429 : 502);
  try { return await response.json(); }
  catch { throw error('Invalid address provider response.', 502); }
}

export function placesUsageToday() {
  if (provider() === 'google') return { provider: 'google', ...google.placesUsageToday() };
  return { provider: provider(), day, used, cap: cap() };
}

export function normalizePlace(p) {
  const code = /^[a-z]{2}$/i.test(p.country_code || '') ? p.country_code.toUpperCase() : null;
  const country = code ? new Intl.DisplayNames(['en'], { type: 'region' }).of(code) : p.country || null;
  return {
    placeId: p.place_id ? `geoapify:${p.place_id}` : null,
    formatted: p.formatted || [p.address_line1, p.address_line2].filter(Boolean).join(', '),
    lat: p.lat ?? null, lng: p.lon ?? null,
    countryCode: code, country,
    city: p.city || p.town || p.village || p.municipality || p.county || null,
    region: p.state || p.region || null,
    district: p.suburb || p.district || p.quarter || null,
    placeType: p.result_type || p.type || null,
    streetNumber: p.housenumber || null, street: p.street || null,
    postalCode: p.postcode || null,
  };
}

export async function autocomplete(options = {}) {
  if (provider() === 'google') return google.autocomplete(options);
  const text = String(options.input || '').trim().slice(0, 200);
  if (text.length < 2) return { provider: 'geoapify', suggestions: [] };
  const params = { text, format: 'json', limit: 8, lang: languageCode(options.language) };
  if (/^[a-z]{2}$/i.test(options.countryCode || '')) params.filter = `countrycode:${options.countryCode.toLowerCase()}`;
  const { lat, lng } = options;
  if (lat != null && lng != null && String(lat).trim() !== '' && String(lng).trim() !== ''
      && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
      && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180) {
    params.bias = `proximity:${Number(lng)},${Number(lat)}`;
  }
  const data = await request('/v1/geocode/autocomplete', params);
  return {
    provider: 'geoapify', attribution: 'Powered by Geoapify',
    suggestions: (data.results || []).map((p) => ({
      ...normalizePlace(p),
      primary: p.address_line1 || p.name || p.formatted,
      secondary: p.address_line2 || '',
      description: p.formatted,
    })).filter((p) => p.placeId && p.primary),
  };
}

export async function placeDetails(options = {}) {
  if (provider() === 'google' && !String(options.placeId).startsWith('geoapify:')) return google.placeDetails(options);
  const id = String(options.placeId || '');
  if (!/^geoapify:[A-Za-z0-9_-]{10,2048}$/.test(id)) throw error('Please search for that place again.', 400);
  const data = await request('/v2/place-details', {
    id: id.slice('geoapify:'.length), features: 'details', lang: languageCode(options.language),
  });
  const p = data.features?.[0]?.properties;
  if (!p) throw error('Could not find that address. Please search again.', 404);
  return { ...normalizePlace(p), placeId: id };
}
