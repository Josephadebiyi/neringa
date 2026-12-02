// Stable app API. Photon is key-free; explicitly chosen paid providers may
// fall back to Photon on an outage, never on a quota/rate-limit response.
import * as photon from './photonPlaces.js';
import * as paid from './geoapifyPlacesProxy.js';
export { normalizePlace } from './geoapifyPlacesProxy.js';
const service = () => {
  const provider = process.env.ADDRESS_SEARCH_PROVIDER || 'photon';
  if (provider === 'photon') return photon;
  if (provider === 'geoapify' || provider === 'google') return paid;
  throw Object.assign(new Error('Unknown address provider.'), { statusCode: 503 });
};
export async function autocomplete(options) {
 const primary=service();
 try{return await primary.autocomplete(options);}
 catch(error){
  if(primary===photon || ![502,503,504].includes(error.statusCode))throw error;
  console.warn(JSON.stringify({event:'address_provider_fallback',provider:process.env.ADDRESS_SEARCH_PROVIDER,status:error.statusCode,fallback:'photon'}));
  return photon.autocomplete(options);
 }
}
// Tokens identify their issuer, including when a fallback produced the result.
export const placeDetails = options => String(options?.placeId || '').startsWith('photon:')
 ? photon.placeDetails(options) : service().placeDetails(options);
export const placesUsageToday = () => service().placesUsageToday();
