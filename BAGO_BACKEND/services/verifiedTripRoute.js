import { placeDetails } from './placesProxy.js';
const norm = value => String(value || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
export function classifyPlaces(from, to) {
  const fc = norm(from?.countryCode), tc = norm(to?.countryCode);
  if (!fc || !tc) return null;
  if (fc !== tc) return 'international';
  const region = norm(from.region), otherRegion = norm(to.region);
  // Region boundaries take priority over repeated city names.
  if (region && otherRegion && region !== otherRegion) return 'intercity';
  const city = norm(from.city), otherCity = norm(to.city);
  if ((region && region === otherRegion) || (city && city === otherCity)) return 'local';
  return 'intercity';
}
export async function resolveTripRoute(fromPlaceId, toPlaceId) {
  if (!fromPlaceId || !toPlaceId) throw Object.assign(new Error('Select both route locations from address search.'), { statusCode: 400 });
  const [from, to] = await Promise.all([placeDetails({ placeId: fromPlaceId }), placeDetails({ placeId: toPlaceId })]);
  const kind = classifyPlaces(from, to);
  if (!kind) throw Object.assign(new Error('Choose locations with complete country information.'), { statusCode: 400 });
  return { kind, from, to };
}

export function routeDistanceKm(from, to) {
  const values = [from?.lat, from?.lng, to?.lat, to?.lng];
  if (!values.every(v => typeof v === 'number' && Number.isFinite(v)) || Math.abs(values[0]) > 90 || Math.abs(values[2]) > 90 || Math.abs(values[1]) > 180 || Math.abs(values[3]) > 180) return null;
  const [a,b,c,d] = values.map(v => v * Math.PI / 180);
  const h = Math.sin((c-a)/2)**2 + Math.cos(a)*Math.cos(c)*Math.sin((d-b)/2)**2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1,h))));
}
