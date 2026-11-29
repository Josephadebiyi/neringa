import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/postgres/db.js', () => ({ query: vi.fn(), queryOne: vi.fn(), withTransaction: vi.fn() }));

const { classifyDelivery, boundingBox, haversineKm } = await import('../services/geoService.js');
const { pickFeeRule } = await import('../services/feeRules.js');
const { toCountryCode } = await import('../services/countryCodes.js');
const { validateSlug, slugify } = await import('../services/bookingLinks.js');
const { validateVehicleInput } = await import('../services/vehicleService.js');

const LEKKI = { lat: 6.4474, lng: 3.4723, countryCode: 'NG' };
const IKEJA = { lat: 6.6018, lng: 3.3515, countryCode: 'NG' };
const ABUJA = { lat: 9.0765, lng: 7.3986, countryCode: 'NG' };
const ACCRA = { lat: 5.6037, lng: -0.187, countryCode: 'GH' };
const LONDON = { lat: 51.5072, lng: -0.1276, countryCode: 'GB' };
const MADRID = { lat: 40.4168, lng: -3.7038, countryCode: 'ES' };
const GETAFE = { lat: 40.3057, lng: -3.7329, countryCode: 'ES' };
const PARIS = { lat: 48.8566, lng: 2.3522, countryCode: 'FR' };

describe('delivery classification (brief section 4 examples)', () => {
  it.each([
    ['Lekki -> Ikeja', LEKKI, IKEJA, 'local'],
    ['Madrid Centro -> Getafe', MADRID, GETAFE, 'local'],
    ['Lagos -> Abuja', LEKKI, ABUJA, 'intercity'],
    ['Madrid -> Paris', MADRID, PARIS, 'international'],
    ['Nigeria -> Ghana', LEKKI, ACCRA, 'international'],
    ['Lagos -> London', LEKKI, LONDON, 'intercontinental'],
  ])('%s is %s', (_name, from, to, expected) => {
    expect(classifyDelivery(from, to).category).toBe(expected);
  });

  it('falls back to names when there are no coordinates', () => {
    expect(classifyDelivery({ country: 'Nigeria', city: 'Ibadan' }, { country: 'Nigeria', city: 'Ogbomoso' }).category).toBe('intercity');
    expect(classifyDelivery({ country: 'Ghana', city: 'Accra' }, { country: 'Ghana', city: 'accra' }).category).toBe('local');
    expect(classifyDelivery({ country: 'Germany' }, { country: 'United States' }).category).toBe('intercontinental');
  });

  it('Lekki to Ikeja is about 22 km', () => {
    expect(haversineKm(LEKKI, IKEJA)).toBeGreaterThan(20);
    expect(haversineKm(LEKKI, IKEJA)).toBeLessThan(25);
  });

  it('does not turn missing or invalid coordinates into zero-distance locations', () => {
    for (const bad of [{lat: null, lng: null}, {lat: '', lng: ''}, {lat: 91, lng: 0}, {lat: 0, lng: 181}]) {
      expect(haversineKm(bad, LEKKI)).toBeNull();
    }
    expect(haversineKm({lat: 0, lng: 0}, {lat: 0, lng: 1})).toBeCloseTo(111.195, 2);
    expect(haversineKm(LEKKI, LEKKI)).toBe(0);
    expect(haversineKm(LEKKI, IKEJA)).toBeCloseTo(haversineKm(IKEJA, LEKKI), 8);
  });

  it('distinguishes region-level searches from local pickup addresses', () => {
    expect(classifyDelivery({...LEKKI, placeType: 'state', region: 'Lagos'}, {...IKEJA, region: 'Lagos'})).toMatchObject({ category: 'intercity', requiresExactAddress: true });
    expect(classifyDelivery({...LEKKI, region: 'Lagos'}, {...IKEJA, region: 'Ogun'}).category).toBe('intercity');
    expect(classifyDelivery({...LEKKI, placeType: 'suburb', region: 'Lagos'}, {...IKEJA, placeType: 'suburb', region: 'Lagos'}).category).toBe('local');
  });

  it('bounding box covers the radius', () => {
    const box = boundingBox(6.45, 3.47, 3);
    expect(box.maxLat - box.minLat).toBeCloseTo(6 / 111.32, 4);
  });
});

describe('service fee rules', () => {
  const rules = [
    { id: 'global', fee_percent: 20, created_at: '2026-11-01' },
    { id: 'ng', fee_percent: 18, country_code: 'NG', created_at: '2026-11-01' },
    { id: 'ng-gb', fee_percent: 22, route_from_country: 'NG', route_to_country: 'GB', created_at: '2026-11-01' },
    { id: 'partner', fee_percent: 12, partner_id: 'p-1', created_at: '2026-11-01' },
    { id: 'expired', fee_percent: 5, country_code: 'NG', ends_at: '2026-01-01', created_at: '2026-12-01' },
    { id: 'off', fee_percent: 1, is_active: false },
  ];

  it('falls back to the global rule', () => {
    expect(pickFeeRule(rules, { country: 'Spain' }).id).toBe('global');
  });
  it('prefers country, then route, then a partner deal', () => {
    expect(pickFeeRule(rules, { country: 'Nigeria' }).id).toBe('ng');
    expect(pickFeeRule(rules, { country: 'NG', fromCountry: 'Nigeria', toCountry: 'United Kingdom' }).id).toBe('ng-gb');
    expect(pickFeeRule(rules, { country: 'NG', partnerId: 'p-1', fromCountry: 'NG', toCountry: 'GB' }).id).toBe('partner');
  });
  it('ignores expired and inactive rules', () => {
    expect(pickFeeRule(rules, { country: 'NG' }, new Date('2026-11-28')).id).toBe('ng');
  });
  it('the brief example: 20% on top of a 3,000 partner price', () => {
    const rule = pickFeeRule(rules, { country: 'Spain' });
    const fee = 3000 * Number(rule.fee_percent) / 100;
    expect(fee).toBe(600);
    expect(3000 + fee).toBe(3600);
  });
});

describe('small validators', () => {
  it('country names and codes', () => {
    expect(toCountryCode('Nigeria')).toBe('NG');
    expect(toCountryCode('United Kingdom')).toBe('GB');
    expect(toCountryCode('uk')).toBe('GB');
    expect(toCountryCode('es')).toBe('ES');
    expect(toCountryCode('Atlantis')).toBe(null);
  });
  it('booking link names', () => {
    expect(slugify('Tolú Express Logistics!')).toBe('tolu-express-logistics');
    expect(validateSlug('tolu-express')).toBe('tolu-express');
    expect(() => validateSlug('admin')).toThrow('reserved');
    expect(() => validateSlug('-bad')).toThrow();
  });
  it('vehicle input', () => {
    expect(validateVehicleInput({ vehicleType: 'car', make: ' Toyota ', model: 'Corolla', colour: 'Silver', licencePlate: 'lag-123ab' }))
      .toMatchObject({ vehicle_type: 'car', make: 'Toyota', licence_plate: 'LAG-123AB' });
    expect(() => validateVehicleInput({ vehicleType: 'spaceship' })).toThrow();
    expect(() => validateVehicleInput({ vehicleType: 'car', photoUrl: 'http://x' })).toThrow();
  });
});
