// My Vehicles (Bago 2.0). Vehicles are saved once and reused for trips and
// Go Online. Bookings keep a snapshot, so editing or removing a vehicle never
// changes a past booking.

import { query, withTransaction } from '../lib/postgres/db.js';
import { toCountryCode } from './countryCodes.js';

export const VEHICLE_TYPES = ['bicycle', 'e_bicycle', 'motorcycle', 'scooter', 'car', 'suv', 'van', 'truck', 'other'];
// Ways to travel that are not a saved vehicle (the user is a passenger or on foot).
export const OTHER_TRANSPORT = ['walking', 'bus', 'train', 'flight', 'ship', 'other'];
export const PACKAGE_SIZES = ['small', 'medium', 'large', 'extra_large'];
// Types that carry a plate and a make/model.
const MOTORISED = new Set(['motorcycle', 'scooter', 'car', 'suv', 'van', 'truck']);

const clean = (v, max = 80) => {
  if (v == null) return null;
  const s = String(v).trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
};

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function validateVehicleInput(input = {}, { partial = false } = {}) {
  const out = {};
  if (!partial || input.vehicleType !== undefined) {
    const type = String(input.vehicleType || '').toLowerCase();
    if (!VEHICLE_TYPES.includes(type)) throw bad('Choose a vehicle type.');
    out.vehicle_type = type;
  }
  for (const [key, col, max] of [['make', 'make', 60], ['model', 'model', 60], ['colour', 'colour', 30], ['photoUrl', 'photo_url', 500]]) {
    if (input[key] !== undefined) out[col] = clean(input[key], max);
  }
  if (input.licencePlate !== undefined) {
    const plate = clean(input.licencePlate, 16);
    out.licence_plate = plate ? plate.toUpperCase().replace(/[^A-Z0-9 -]/g, '') : null;
  }
  if (input.usualCapacity !== undefined) {
    const sizes = Array.isArray(input.usualCapacity) ? input.usualCapacity.map((s) => String(s).toLowerCase()) : [];
    if (sizes.some((s) => !PACKAGE_SIZES.includes(s))) throw bad('Unknown package size.');
    out.usual_capacity = [...new Set(sizes)];
  }
  if (out.photo_url && !/^https:\/\//i.test(out.photo_url)) throw bad('Vehicle photo must be an uploaded image link.');
  return out;
}

export function toVehicleDto(row) {
  if (!row) return null;
  return {
    id: row.id,
    vehicleType: row.vehicle_type,
    make: row.make,
    model: row.model,
    colour: row.colour,
    licencePlate: row.licence_plate,
    photoUrl: row.photo_url,
    // The app draws an illustration from type + colour when there is no photo,
    // and labels it as an illustration.
    illustration: { type: row.vehicle_type, colour: row.colour || null, isIllustration: !row.photo_url },
    usualCapacity: row.usual_capacity || [],
    isDefault: row.is_default === true,
    verificationStatus: row.verification_status,
    label: [row.make, row.model].filter(Boolean).join(' ') || row.vehicle_type,
  };
}

/** Frozen copy stored on trips and bookings. */
export function vehicleSnapshot(row) {
  if (!row) return null;
  return {
    vehicleId: row.id,
    vehicleType: row.vehicle_type,
    make: row.make,
    model: row.model,
    colour: row.colour,
    licencePlate: row.licence_plate,
    photoUrl: row.photo_url,
    capturedAt: new Date().toISOString(),
  };
}

export async function listVehicles(userId) {
  const result = await query(
    `SELECT * FROM public.vehicles WHERE user_id = $1 AND is_active ORDER BY is_default DESC, created_at`,
    [userId],
  );
  return result.rows.map(toVehicleDto);
}

export async function getVehicle(userId, id) {
  const result = await query('SELECT * FROM public.vehicles WHERE id = $1 AND user_id = $2 AND is_active', [id, userId]);
  return result.rows[0] || null;
}

const MAX_VEHICLES = 10;

export async function addVehicle(userId, input) {
  const v = validateVehicleInput(input);
  if (MOTORISED.has(v.vehicle_type) && !v.make && !v.model) throw bad('Add the make or model of the vehicle.');
  return withTransaction(async (client) => {
    const count = await client.query('SELECT count(*)::int AS n FROM public.vehicles WHERE user_id = $1 AND is_active', [userId]);
    if (count.rows[0].n >= MAX_VEHICLES) throw bad(`You can save up to ${MAX_VEHICLES} vehicles.`);
    const makeDefault = input.isDefault === true || count.rows[0].n === 0;
    if (makeDefault) await client.query('UPDATE public.vehicles SET is_default = FALSE WHERE user_id = $1', [userId]);
    const fields = Object.keys(v);
    const result = await client.query(
      `INSERT INTO public.vehicles (user_id, ${fields.join(', ')}, is_default)
       VALUES ($1, ${fields.map((_, i) => `$${i + 2}`).join(', ')}, $${fields.length + 2}) RETURNING *`,
      [userId, ...fields.map((f) => v[f]), makeDefault],
    );
    return toVehicleDto(result.rows[0]);
  });
}

export async function updateVehicle(userId, id, input) {
  const v = validateVehicleInput(input, { partial: true });
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.vehicles WHERE id = $1 AND user_id = $2 AND is_active FOR UPDATE', [id, userId]);
    if (!current.rows[0]) throw Object.assign(new Error('Vehicle not found.'), { statusCode: 404 });
    if (input.isDefault === true) {
      await client.query('UPDATE public.vehicles SET is_default = FALSE WHERE user_id = $1 AND id <> $2', [userId, id]);
      v.is_default = true;
    }
    // A changed plate, make or model needs checking again.
    if (['licence_plate', 'make', 'model', 'vehicle_type'].some((f) => v[f] !== undefined && v[f] !== current.rows[0][f])) {
      v.verification_status = 'unverified';
    }
    const fields = Object.keys(v);
    if (fields.length === 0) return toVehicleDto(current.rows[0]);
    const result = await client.query(
      `UPDATE public.vehicles SET ${fields.map((f, i) => `${f} = $${i + 3}`).join(', ')}, updated_at = now()
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId, ...fields.map((f) => v[f])],
    );
    return toVehicleDto(result.rows[0]);
  });
}

/** Soft delete: past bookings keep their snapshot; future trips need another choice. */
export async function removeVehicle(userId, id) {
  return withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE public.vehicles SET is_active = FALSE, is_default = FALSE, updated_at = now()
       WHERE id = $1 AND user_id = $2 AND is_active RETURNING id`,
      [id, userId],
    );
    if (!result.rows[0]) throw Object.assign(new Error('Vehicle not found.'), { statusCode: 404 });
    // Promote another vehicle to default so the picker always has one.
    await client.query(
      `UPDATE public.vehicles SET is_default = TRUE WHERE id = (
         SELECT id FROM public.vehicles WHERE user_id = $1 AND is_active ORDER BY created_at LIMIT 1
       ) AND NOT EXISTS (SELECT 1 FROM public.vehicles WHERE user_id = $1 AND is_active AND is_default)`,
      [userId],
    );
    await client.query(
      `UPDATE public.partner_presence SET is_online = FALSE, lat = NULL, lng = NULL WHERE user_id = $1 AND vehicle_id = $2`,
      [userId, id],
    );
    return true;
  });
}

export async function searchVehicleCatalog({ type, q, limit = 20 }) {
  const result = await query(
    `SELECT vehicle_type, make, model FROM public.vehicle_catalog
     WHERE is_active AND ($1::text IS NULL OR vehicle_type = $1)
       AND ($2::text IS NULL OR (make || ' ' || model) ILIKE '%' || $2 || '%')
     ORDER BY make, model LIMIT $3`,
    [type || null, q ? String(q).slice(0, 40) : null, Math.min(Number(limit) || 20, 50)],
  );
  return result.rows;
}

/**
 * Whether this activity needs a verified driving licence. Passengers never
 * do. A verified licence on the account is reused across vehicles and trips.
 */
export async function licenceRequirement(userId, { transportMethod, operatingRole = 'driver', deliveryCategory, country }) {
  if (operatingRole !== 'driver') return { required: false, satisfied: true };
  const code = toCountryCode(country) || '*';
  const rule = await query(
    `SELECT requires_licence FROM public.verification_rules
     WHERE transport_method = $1 AND operating_role = 'driver'
       AND country_code IN ($2, '*') AND delivery_category IN ($3, '*')
     ORDER BY (country_code <> '*')::int + (delivery_category <> '*')::int DESC LIMIT 1`,
    [String(transportMethod || '').toLowerCase(), code, deliveryCategory || '*'],
  );
  if (!rule.rows[0]?.requires_licence) return { required: false, satisfied: true };
  const lic = await query(
    `SELECT status, expires_on FROM public.driver_licence_verifications WHERE user_id = $1`,
    [userId],
  );
  const row = lic.rows[0];
  const valid = row?.status === 'verified' && (!row.expires_on || new Date(row.expires_on) >= new Date());
  return {
    required: true,
    satisfied: valid,
    status: !row ? 'missing' : (row.status === 'verified' && !valid ? 'expired' : row.status),
  };
}

export async function submitDriverLicence(userId, { documentUrl, expiresOn, country }) {
  if (!documentUrl || !/^https:\/\//i.test(documentUrl)) throw bad('Upload a photo of your driving licence.');
  const expiry = expiresOn ? new Date(expiresOn) : null;
  if (expiry && (Number.isNaN(expiry.getTime()) || expiry < new Date())) throw bad('This licence has expired.');
  // A licence that is verified and still valid is reused, never replaced by an
  // unchecked upload. Only missing, rejected or expired licences are resubmitted.
  const result = await query(
    `INSERT INTO public.driver_licence_verifications (user_id, status, country_code, expires_on, document_url)
     VALUES ($1, 'pending', $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET
       status = 'pending', reviewed_by = NULL, reviewed_at = NULL, review_notes = NULL,
       country_code = EXCLUDED.country_code, expires_on = EXCLUDED.expires_on,
       document_url = EXCLUDED.document_url, updated_at = now()
     WHERE NOT (public.driver_licence_verifications.status = 'verified'
                AND (public.driver_licence_verifications.expires_on IS NULL
                     OR public.driver_licence_verifications.expires_on >= current_date))
     RETURNING status, expires_on`,
    [userId, toCountryCode(country), expiry ? expiry.toISOString().slice(0, 10) : null, documentUrl],
  );
  if (result.rows[0]) return result.rows[0];
  const existing = await query('SELECT status, expires_on FROM public.driver_licence_verifications WHERE user_id = $1', [userId]);
  return { ...existing.rows[0], alreadyVerified: true };
}
