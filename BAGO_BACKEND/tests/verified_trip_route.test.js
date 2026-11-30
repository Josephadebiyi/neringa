import { describe, expect, it } from 'vitest';
import { classifyPlaces, routeDistanceKm, resolveTripRoute } from '../services/verifiedTripRoute.js';
import { checkTripRules } from '../lib/trips/tripRules.js';
const getafe = { countryCode:'ES', country:'Spain', city:'Getafe', region:'Comunidad de Madrid',lat:40.3083,lng:-3.7327 };
const alcobendas = { ...getafe, city:'Alcobendas',lat:40.5373,lng:-3.6372 };
describe('verified route decisions', () => {
  it('classifies Getafe to Alcobendas as local within Madrid with no proof and no flight', () => {
    expect(classifyPlaces(getafe,alcobendas)).toBe('local');
    expect(routeDistanceKm(getafe,alcobendas)).toBeGreaterThan(20);
    expect(routeDistanceKm(getafe,alcobendas)).toBeLessThan(35);
    expect(checkTripRules({tripKind:'local',verifiedKind:classifyPlaces(getafe,alcobendas),travelMeans:'car',availableKg:5})).toMatchObject({proofRequired:false});
    expect(checkTripRules({tripKind:'local',verifiedKind:'local',travelMeans:'airplane',availableKg:5}).error).toBeTruthy();
  });
  it('requires proof for international routes but not domestic road journeys', () => {
    expect(classifyPlaces(getafe,{...alcobendas,region:'Catalonia'})).toBe('intercity');
    expect(classifyPlaces(getafe,{...alcobendas,countryCode:'PT'})).toBe('international');
    expect(checkTripRules({tripKind:'intercity',verifiedKind:'intercity',travelMeans:'car',availableKg:5})).toMatchObject({proofRequired:false});
    expect(checkTripRules({tripKind:'international',verifiedKind:'international',travelMeans:'car',availableKg:5})).toMatchObject({proofRequired:true});
    expect(checkTripRules({tripKind:'intercity',verifiedKind:'intercity',verifiedDistanceKm:530,travelMeans:'flight',availableKg:5})).toMatchObject({proofRequired:true});
  });
  it('does not offer flights on short cross-region routes', () => {
    expect(checkTripRules({tripKind:'intercity',verifiedKind:'intercity',verifiedDistanceKm:40,travelMeans:'flight',availableKg:5}).error.body.errorType).toBe('TRANSPORT_NOT_ALLOWED');
  });
  it('does not infer local routes when city and region information is missing', () => {
    expect(classifyPlaces({countryCode:'NG'},{countryCode:'NG'})).toBe('intercity');
  });
  it('rejects forged location identifiers instead of trusting submitted region names', async () => {
    await expect(resolveTripRoute('photon:forged.signature','photon:forged.signature')).rejects.toThrow();
  });
});
