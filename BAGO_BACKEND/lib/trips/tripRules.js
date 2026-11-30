// Bago 2.0 trip rules: what kind of trip this is (same city, another city,
// another country) and what each way of travelling allows.
//
// One source of truth, served to the apps (GET /api/bago/v2/trip-rules) so the
// post-trip form and the server validation always agree.

import { normalizeLocation } from './validateTripInput.js';

export const TRIP_KINDS = ['local', 'intercity', 'international'];

// maxKg is for individual travellers; logistics companies (business accounts)
// carry commercial loads and use BUSINESS_MAX_KG instead.
// role: 'driver' = the person operates the vehicle, 'passenger' = travels on it.
export const TRANSPORT_RULES = {
  walking:    { label: 'Walking',          kinds: ['local'],                                   maxKg: 5,     role: 'self',      vehicle: false },
  bicycle:    { label: 'Bicycle',          kinds: ['local'],                                   maxKg: 15,    role: 'driver',    vehicle: true },
  e_bicycle:  { label: 'Electric bicycle', kinds: ['local'],                                   maxKg: 20,    role: 'driver',    vehicle: true },
  scooter:    { label: 'Scooter',          kinds: ['local'],                                   maxKg: 20,    role: 'driver',    vehicle: true },
  motorcycle: { label: 'Motorcycle',       kinds: ['local', 'intercity'],                      maxKg: 40,    role: 'driver',    vehicle: true },
  car:        { label: 'Car',              kinds: ['local', 'intercity', 'international'],     maxKg: 200,   role: 'driver',    vehicle: true },
  suv:        { label: 'SUV',              kinds: ['local', 'intercity', 'international'],     maxKg: 300,   role: 'driver',    vehicle: true },
  van:        { label: 'Van',              kinds: ['local', 'intercity', 'international'],     maxKg: 1000,  role: 'driver',    vehicle: true },
  truck:      { label: 'Truck',            kinds: ['local', 'intercity', 'international'],     maxKg: 10000, role: 'driver',    vehicle: true },
  bus:        { label: 'Bus',              kinds: ['intercity', 'international'],              maxKg: 30,    role: 'passenger', vehicle: false },
  train:      { label: 'Train',            kinds: ['intercity', 'international'],              maxKg: 30,    role: 'passenger', vehicle: false },
  flight:     { label: 'Airplane',         kinds: ['intercity', 'international'],              maxKg: 46,    role: 'passenger', vehicle: false },
  ship:       { label: 'Ship',             kinds: ['intercity', 'international'],              maxKg: 100,   role: 'passenger', vehicle: false },
  other:      { label: 'Other',            kinds: ['local', 'intercity', 'international'],     maxKg: 30,    role: 'passenger', vehicle: false },
};

export const BUSINESS_MAX_KG = 20000;

// Names older apps send, mapped to the keys above.
const ALIASES = {
  plane: 'flight', air: 'flight', airplane: 'flight', aeroplane: 'flight',
  boat: 'ship', sea: 'ship', ferry: 'ship',
  bike: 'bicycle', 'e-bike': 'e_bicycle', ebike: 'e_bicycle', 'electric bicycle': 'e_bicycle',
  motorbike: 'motorcycle', okada: 'motorcycle', 'on foot': 'walking', walk: 'walking',
  road: 'car', vehicle: 'car', lorry: 'truck',
};

// Value written to trips.travel_means. Flights keep the name existing trips
// and shipped apps use.
export function storedTransport(key) {
  return key === 'flight' ? 'airplane' : key;
}

export function normalizeTransport(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const key = ALIASES[raw] || raw.replace(/[\s-]+/g, '_');
  return TRANSPORT_RULES[key] ? key : null;
}

/** The kind a route actually is, from its cities and countries. */
export function routeKind({ fromLocation, fromCountry, toLocation, toCountry, verifiedKind }) {
  if (TRIP_KINDS.includes(verifiedKind)) return verifiedKind;
  const fc = normalizeLocation(fromCountry);
  const tc = normalizeLocation(toCountry);
  if (fc && tc && fc !== tc) return 'international';
  return normalizeLocation(fromLocation) && normalizeLocation(fromLocation) === normalizeLocation(toLocation)
    ? 'local'
    : 'intercity';
}

/**
 * Checks a new-app trip post against the rules. Returns
 * { error: { status, body } } or { kind, transport, rule, proofRequired }.
 */
export function checkTripRules({ tripKind, travelMeans, availableKg, isBusiness, ...route }) {
  const kind = String(tripKind || '').toLowerCase();
  if (!TRIP_KINDS.includes(kind)) {
    return { error: { status: 400, body: { message: 'Choose the kind of trip.', errorType: 'TRIP_KIND_REQUIRED' } } };
  }
  const actual = routeKind(route);
  if (actual !== kind) {
    const messages = {
      local: 'A trip within a city must start and end in the same city.',
      intercity: 'A trip to another city must stay in the same country and go to a different city.',
      international: 'A trip to another country must end in a different country.',
    };
    return { error: { status: 400, body: { message: messages[kind], errorType: 'TRIP_KIND_MISMATCH', routeKind: actual } } };
  }

  const transport = normalizeTransport(travelMeans);
  if (!transport) {
    return { error: { status: 400, body: { message: 'Choose how you are travelling.', errorType: 'TRANSPORT_REQUIRED' } } };
  }
  const rule = TRANSPORT_RULES[transport];
  if (transport === 'flight' && route.verifiedDistanceKm != null && route.verifiedDistanceKm < 200) {
    return { error: { status: 400, body: { message: 'Airplane is not offered for routes shorter than 200 km. Choose road or rail transport.', errorType: 'TRANSPORT_NOT_ALLOWED' } } };
  }

  if (!rule.kinds.includes(kind)) {
    return {
      error: {
        status: 400,
        body: {
          message: `${rule.label} isn’t available for this kind of trip.`,
          errorType: 'TRANSPORT_NOT_ALLOWED',
          allowed: Object.keys(TRANSPORT_RULES).filter((k) => TRANSPORT_RULES[k].kinds.includes(kind)),
        },
      },
    };
  }

  const maxKg = isBusiness ? BUSINESS_MAX_KG : rule.maxKg;
  const kg = Number(availableKg);
  if (Number.isFinite(kg) && kg > maxKg) {
    return {
      error: {
        status: 400,
        body: { message: `You can offer at most ${maxKg} kg by ${rule.label.toLowerCase()}.`, errorType: 'CAPACITY_TOO_HIGH', maxKg },
      },
    };
  }

  return {
    kind,
    transport,
    rule,
    maxKg,
    // Trips inside one city don't need a travel document; long trips by
    // individuals still do (business accounts are exempt as before).
    proofRequired: requiresTripProof(kind, transport, isBusiness),
  };
}

/** Rules sent to the app so the post-trip form can adapt. */
export function publicTripRules({ isBusiness = false } = {}) {
  return {
    kinds: TRIP_KINDS,
    businessMaxKg: BUSINESS_MAX_KG,
    transports: Object.entries(TRANSPORT_RULES).map(([key, r]) => ({
      key,
      label: r.label,
      kinds: r.kinds,
      maxKg: isBusiness ? BUSINESS_MAX_KG : r.maxKg,
      role: r.role,
      usesVehicle: r.vehicle,
    })),
    proofRequiredFor: isBusiness ? [] : ['international'],
    proofRequiredTransports: isBusiness ? [] : ['flight'],
  };
}

export function requiresTripProof(kind, transport, isBusiness = false) {
  return !isBusiness && (kind === 'international' || normalizeTransport(transport) === 'flight');
}
