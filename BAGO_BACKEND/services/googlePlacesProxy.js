// Google Places proxy (Bago 2.0). The app never holds the Maps key; it calls
// these endpoints, which add the server key, pass the autocomplete session
// token through (so a whole typing session is billed as one), and stop at a
// daily cap so a bug or abuse cannot run up the bill.
//
// Env:
//   GOOGLE_MAPS_SERVER_KEY     server key restricted to Places API (New) and this server's IPs
//   GOOGLE_PLACES_DAILY_CAP    max Places requests per day across all users (default 20000)

const API = 'https://places.googleapis.com/v1';
let day = '';
let used = 0;

function key() {
  const k = process.env.GOOGLE_MAPS_SERVER_KEY;
  if (!k) throw Object.assign(new Error('Address search is not configured.'), { statusCode: 503 });
  return k;
}

function spend() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; used = 0; }
  const cap = Number(process.env.GOOGLE_PLACES_DAILY_CAP || 20000);
  if (used >= cap) throw Object.assign(new Error('Address search is busy. Type the address instead.'), { statusCode: 429 });
  used += 1;
}

export function placesUsageToday() {
  return { day, used, cap: Number(process.env.GOOGLE_PLACES_DAILY_CAP || 20000) };
}

const cleanToken = (t) => (typeof t === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(t) ? t : undefined);

export async function autocomplete({ input, sessionToken, lat, lng, countryCode, language = 'en' }) {
  const text = String(input || '').trim().slice(0, 120);
  if (text.length < 2) return { suggestions: [] };
  spend();
  const body = {
    input: text,
    sessionToken: cleanToken(sessionToken),
    languageCode: String(language).slice(0, 5),
  };
  if (/^[A-Za-z]{2}$/.test(countryCode || '')) body.includedRegionCodes = [countryCode.toLowerCase()];
  if (lat != null && lng != null && String(lat).trim() !== '' && String(lng).trim() !== ''
      && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
      && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180) {
    body.locationBias = { circle: { center: { latitude: Number(lat), longitude: Number(lng) }, radius: 50000 } };
  }
  const res = await fetch(`${API}/places:autocomplete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key() },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Object.assign(new Error('Address search failed.'), { statusCode: 502 });
  const data = await res.json();
  return {
    suggestions: (data.suggestions || [])
      .map((s) => s.placePrediction)
      .filter(Boolean)
      .map((p) => ({
        placeId: p.placeId,
        primary: p.structuredFormat?.mainText?.text || p.text?.text,
        secondary: p.structuredFormat?.secondaryText?.text || '',
        description: p.text?.text,
      })),
  };
}

export async function placeDetails({ placeId, sessionToken, language = 'en' }) {
  if (!/^[A-Za-z0-9_-]{10,300}$/.test(String(placeId || ''))) {
    throw Object.assign(new Error('Unknown place.'), { statusCode: 400 });
  }
  spend();
  const params = new URLSearchParams({ languageCode: String(language).slice(0, 5) });
  const token = cleanToken(sessionToken);
  if (token) params.set('sessionToken', token); // closes the billing session
  const res = await fetch(`${API}/places/${encodeURIComponent(placeId)}?${params}`, {
    headers: {
      'X-Goog-Api-Key': key(),
      // Only the fields needed; extra fields move the request into a dearer SKU.
      'X-Goog-FieldMask': 'id,formattedAddress,location,addressComponents',
    },
  });
  if (!res.ok) throw Object.assign(new Error('Could not load that address.'), { statusCode: 502 });
  const p = await res.json();
  const comp = (type) => p.addressComponents?.find((c) => c.types?.includes(type));
  return {
    placeId: p.id,
    formatted: p.formattedAddress,
    lat: p.location?.latitude ?? null,
    lng: p.location?.longitude ?? null,
    countryCode: comp('country')?.shortText || null,
    country: comp('country')?.longText || null,
    city: comp('locality')?.longText || comp('postal_town')?.longText || comp('administrative_area_level_2')?.longText || null,
    region: comp('administrative_area_level_1')?.longText || null,
    streetNumber: comp('street_number')?.longText || null,
    street: comp('route')?.longText || null,
    postalCode: comp('postal_code')?.longText || null,
  };
}
