// Posting trips with a kind (same city / another city / another country).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  findProfileById: vi.fn(),
  placeDetails: vi.fn(),
  createTripRecord: vi.fn(),
  query: vi.fn(),
  flags: {},
  getVehicle: vi.fn(),
  licenceRequirement: vi.fn(),
}));

vi.mock('../services/placesProxy.js', () => ({ placeDetails: m.placeDetails }));
vi.mock('../lib/postgres/profiles.js', () => ({ findProfileById: m.findProfileById }));
vi.mock('../lib/postgres/trips.js', () => ({
  createTripRecord: m.createTripRecord, listTripsByUserId: vi.fn(), getTripById: vi.fn(), getTripOwnedByUser: vi.fn(),
  updateTripRecord: vi.fn(), deleteTripRecord: vi.fn(), addTripReview: vi.fn(), getReviewsForUser: vi.fn(),
  listActiveAdminEmails: vi.fn().mockResolvedValue([]), userHasCompletedTripRequest: vi.fn(),
}));
vi.mock('../lib/postgres/shipping.js', () => ({ getShipmentRequestById: vi.fn() }));
vi.mock('../services/emailNotifications.js', () => ({ sendNewTripAdminNotification: vi.fn() }));
vi.mock('../lib/postgres/db.js', () => ({ query: m.query, queryOne: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../services/featureFlags.js', () => ({ isFeatureEnabled: async (key) => m.flags[key] === true }));
vi.mock('../services/vehicleService.js', () => ({
  getVehicle: m.getVehicle, licenceRequirement: m.licenceRequirement,
  vehicleSnapshot: (v) => ({ vehicleId: v.id, vehicleType: v.vehicle_type, make: v.make }),
}));
vi.mock('cloudinary', () => ({ default: { v2: { uploader: { upload: vi.fn() } }, config: vi.fn() } }));

const { AddAtrip } = await import('../controllers/AddaTripController.js');

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const post = async (body) => {
  const r = res();
  await AddAtrip({ user: { id: 'u1' }, body: {
    fromLocation: 'Lagos', fromCountry: 'Nigeria', toLocation: 'Lagos', toCountry: 'Nigeria',
    departureDate: '2026-12-01T09:00:00Z', availableKg: 10, pricePerKg: 500, currency: 'NGN', ...body,
  } }, r, (e) => { throw e; });
  return r;
};

describe('posting trips by kind', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.flags = { local_trips: true };
    m.findProfileById.mockResolvedValue({ id: 'u1', preferredCurrency: 'NGN', kycStatus: 'approved', accountType: 'individual', country: 'Nigeria' });
    m.createTripRecord.mockImplementation(async (args) => ({ id: 'trip-1', ...args }));
    m.query.mockResolvedValue({ rows: [] });
    m.licenceRequirement.mockResolvedValue({ required: false, satisfied: true });
  });

  it('old apps (no trip kind) still cannot post a same-city trip', async () => {
    const r = await post({ travelMeans: 'car' });
    expect(r.code).toBe(400);
    expect(r.body.message).toMatch(/different cities/);
  });

  it('a same-city trip needs no travel document and is tagged local', async () => {
    const r = await post({ tripKind: 'local', travelMeans: 'motorbike', landmark: 'Lekki Phase 1' });
    expect(r.code).toBe(201);
    expect(m.createTripRecord.mock.calls[0][0]).toMatchObject({ travelMeans: 'motorcycle', proofExempt: true });
    expect(m.createTripRecord.mock.calls[0][0].status).toBeUndefined(); // still reviewed by admin
    const update = m.query.mock.calls.find(([sql]) => sql.includes('delivery_category'));
    expect(update[1].slice(1, 3)).toEqual(['local', 'driver']);
  });

  it('goes live straight away when the market auto-approves same-city trips', async () => {
    m.flags.local_trips_auto_approve = true;
    const r = await post({ tripKind: 'local', travelMeans: 'bicycle' });
    expect(m.createTripRecord.mock.calls[0][0].status).toBe('active');
    expect(r.body.message).toMatch(/live/);
  });

  it('is refused where same-city trips are switched off', async () => {
    m.flags = {};
    expect((await post({ tripKind: 'local', travelMeans: 'car' })).body.errorType).toBe('LOCAL_TRIPS_DISABLED');
  });

  it('enforces the transport kg limit', async () => {
    const r = await post({ tripKind: 'local', travelMeans: 'bicycle', availableKg: 40 });
    expect(r.code).toBe(400);
    expect(r.body).toMatchObject({ errorType: 'CAPACITY_TOO_HIGH', maxKg: 15 });
    expect(m.createTripRecord).not.toHaveBeenCalled();
  });

  it('domestic road trips do not need proof', async () => {
    await post({ tripKind: 'intercity', toLocation: 'Abuja', travelMeans: 'bus', availableKg: 20 });
    expect(m.createTripRecord.mock.calls[0][0].proofExempt).toBe(true);
  });

  it('domestic flights and international journeys require proof', async () => {
    await post({ tripKind:'intercity',toLocation:'Abuja',travelMeans:'airplane',availableKg:20 });
    expect(m.createTripRecord.mock.calls[0][0].proofExempt).toBe(false);
    m.createTripRecord.mockClear();
    await post({ tripKind:'international',toLocation:'London',toCountry:'United Kingdom',travelMeans:'car',availableKg:20 });
    expect(m.createTripRecord.mock.calls[0][0].proofExempt).toBe(false);
  });

  it('verifies Getafe to Alcobendas from signed place details and removes proof', async () => {
    m.placeDetails.mockImplementation(async ({placeId}) => ({ countryCode:'ES',country:'Spain',region:'Madrid',city:placeId==='from'?'Getafe':'Alcobendas',formatted:placeId==='from'?'Getafe, Madrid, Spain':'Alcobendas, Madrid, Spain',lat:placeId==='from'?40.3083:40.5373,lng:-3.7 }));
    const r = await post({fromPlaceId:'from',toPlaceId:'to',tripKind:'intercity',travelMeans:'car'});
    expect(r.code).toBe(201);
    expect(m.createTripRecord.mock.calls[0][0]).toMatchObject({fromLocation:'Getafe, Madrid, Spain',toLocation:'Alcobendas, Madrid, Spain',proofExempt:true});
  });

  it('asks for a driving licence only to drive between cities', async () => {
    m.flags.vehicles = true;
    m.licenceRequirement.mockResolvedValue({ required: true, satisfied: false, status: 'missing' });
    const r = await post({ tripKind: 'intercity', toLocation: 'Abuja', travelMeans: 'car', availableKg: 50 });
    expect(r.code).toBe(403);
    expect(r.body.errorType).toBe('LICENCE_REQUIRED');
    // Same city by car: no licence check at all.
    m.licenceRequirement.mockClear();
    await post({ tripKind: 'local', travelMeans: 'car', availableKg: 50 });
    expect(m.licenceRequirement).not.toHaveBeenCalled();
  });

  it('uses a saved vehicle and stores its snapshot', async () => {
    m.getVehicle.mockResolvedValue({ id: 'v1', vehicle_type: 'car', make: 'Toyota' });
    await post({ tripKind: 'local', travelMeans: 'car', vehicleId: 'v1' });
    const update = m.query.mock.calls.find(([sql]) => sql.includes('vehicle_snapshot'));
    expect(update[1][3]).toBe('v1');
    expect(update[1][4]).toMatchObject({ vehicleType: 'car', make: 'Toyota' });

    m.getVehicle.mockResolvedValue({ id: 'v2', vehicle_type: 'van' });
    expect((await post({ tripKind: 'local', travelMeans: 'car', vehicleId: 'v2' })).body.errorType).toBe('VEHICLE_MISMATCH');
  });
});
