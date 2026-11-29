// The existing app API stays stable while hosting/providers can be changed.
// Photon + OSM is the key-free default. Paid providers are explicit opt-ins.
import * as photon from './photonPlaces.js';
import * as paid from './geoapifyPlacesProxy.js';
export { normalizePlace } from './geoapifyPlacesProxy.js';
const service = () => {
  const provider = process.env.ADDRESS_SEARCH_PROVIDER || 'photon';
  if (provider === 'photon') return photon;
  if (provider === 'geoapify' || provider === 'google') return paid;
  throw Object.assign(new Error('Unknown address provider.'), { statusCode: 503 });
};
export const autocomplete = (options) => service().autocomplete(options);
export const placeDetails = (options) => service().placeDetails(options);
export const placesUsageToday = () => service().placesUsageToday();
