// Live tracking for same-city deliveries (Bago 2.0).
//
// The traveller's phone sends its position every few seconds while the parcel
// is on the move. The sender sees it on a map with the status and an arrival
// estimate. The server watches for trouble and raises alerts:
//   off_route    far outside the corridor between pickup and drop-off
//   moving_away  clearly heading away from the drop-off for several minutes
//   stopped      hardly moved for a long time, away from pickup and drop-off
//   signal_lost  no position received for a few minutes
// The sender can report a problem at any time.
//
// Privacy: positions are only recorded while a delivery is active, only the
// sender and traveller of that delivery can see them, and old points are purged.

import { query, queryOne, withTransaction } from '../lib/postgres/db.js';
import { haversineKm } from './geoService.js';

export const TRACKABLE_STATUSES = ['accepted', 'package_received', 'delivery_started', 'intransit', 'delivering'];
const STATUS_LABELS = {
  accepted: 'Heading to pickup',
  package_received: 'Parcel picked up',
  delivery_started: 'On the way',
  intransit: 'On the way',
  delivering: 'Arriving',
  completed: 'Delivered',
};

export const ALERT_RULES = {
  corridorMinKm: 1.5,         // allowed distance from the direct line...
  corridorShare: 0.35,        // ...or this share of the trip length, whichever is larger
  movingAwayKm: 1.0,          // net increase in distance to drop-off...
  movingAwayWindowMin: 5,     // ...over this many minutes
  stoppedMinutes: 10,         // hardly moved for this long
  stoppedRadiusKm: 0.1,
  nearStopKm: 0.3,            // stops this close to pickup / drop-off are normal
  signalLostMinutes: 3,
  defaultCitySpeedKmh: 20,
  retentionDays: 30,
};

const err = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });
const pt = (lat, lng) => (lat == null || lng == null ? null : { lat: Number(lat), lng: Number(lng) });

/** Shortest distance (km) from point p to the segment a-b, on a local flat projection. */
export function distanceToSegmentKm(p, a, b) {
  const kx = 111.32 * Math.cos((a.lat * Math.PI) / 180);
  const ky = 110.574;
  const ax = 0; const ay = 0;
  const bx = (b.lng - a.lng) * kx; const by = (b.lat - a.lat) * ky;
  const px = (p.lng - a.lng) * kx; const py = (p.lat - a.lat) * ky;
  const len2 = bx * bx + by * by;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / len2));
  const dx = px - t * bx; const dy = py - t * by;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Pure assessment of a delivery's progress.
 * points: newest last, each { lat, lng, at: Date|string, speedKmh? }.
 * Returns { remainingKm, etaMinutes, alerts: [{ kind, details }] }.
 */
export function assessProgress({ pickup, dropoff, points, now = new Date(), rules = ALERT_RULES }) {
  const alerts = [];
  const last = points[points.length - 1];
  const nowMs = new Date(now).getTime();
  if (!last) return { remainingKm: null, etaMinutes: null, alerts };
  const lastMs = new Date(last.at).getTime();

  if (nowMs - lastMs > rules.signalLostMinutes * 60_000) {
    alerts.push({ kind: 'signal_lost', details: { minutesSinceLastUpdate: Math.round((nowMs - lastMs) / 60_000) } });
  }

  const remainingKm = dropoff ? haversineKm(last, dropoff) : null;

  if (pickup && dropoff) {
    const tripKm = haversineKm(pickup, dropoff);
    const allowed = Math.max(rules.corridorMinKm, tripKm * rules.corridorShare);
    const offBy = distanceToSegmentKm(last, pickup, dropoff);
    if (offBy > allowed) {
      alerts.push({ kind: 'off_route', details: { kmFromRoute: round1(offBy), allowedKm: round1(allowed) } });
    }
  }

  if (dropoff) {
    const windowStart = lastMs - rules.movingAwayWindowMin * 60_000;
    const inWindow = points.filter((p) => new Date(p.at).getTime() >= windowStart);
    if (inWindow.length >= 2 && new Date(inWindow[0].at).getTime() <= lastMs - (rules.movingAwayWindowMin - 1) * 60_000) {
      const closest = Math.min(...inWindow.map((p) => haversineKm(p, dropoff)));
      if (remainingKm - closest > rules.movingAwayKm) {
        alerts.push({ kind: 'moving_away', details: { kmFurtherThanBefore: round1(remainingKm - closest) } });
      }
    }
  }

  const stopStart = lastMs - rules.stoppedMinutes * 60_000;
  const recent = points.filter((p) => new Date(p.at).getTime() >= stopStart);
  const coversWindow = recent.length >= 2 && new Date(recent[0].at).getTime() <= stopStart + 60_000;
  if (coversWindow) {
    const spread = Math.max(...recent.map((p) => haversineKm(p, last)));
    const nearPickup = pickup && haversineKm(last, pickup) < rules.nearStopKm;
    const nearDropoff = dropoff && haversineKm(last, dropoff) < rules.nearStopKm;
    if (spread < rules.stoppedRadiusKm && !nearPickup && !nearDropoff) {
      alerts.push({ kind: 'stopped', details: { minutes: rules.stoppedMinutes } });
    }
  }

  // Arrival estimate from recent movement, with a sensible city default.
  let speed = Number(last.speedKmh);
  if (!(speed > 3)) {
    const prev = points.length > 1 ? points[Math.max(0, points.length - 6)] : null;
    const hours = prev ? (lastMs - new Date(prev.at).getTime()) / 3_600_000 : 0;
    const moved = prev ? haversineKm(prev, last) : 0;
    speed = hours > 0 && moved / hours > 3 ? moved / hours : rules.defaultCitySpeedKmh;
  }
  // Roads are longer than straight lines: allow about 30% extra.
  const etaMinutes = remainingKm == null ? null : Math.max(1, Math.round(((remainingKm * 1.3) / speed) * 60));

  return { remainingKm: remainingKm == null ? null : round1(remainingKm), etaMinutes, alerts };
}

const round1 = (n) => Math.round(Number(n) * 10) / 10;

// ---------------------------------------------------------------------------

async function loadRequest(requestId) {
  return queryOne(
    `SELECT sr.id, sr.sender_id, sr.traveler_id, sr.status, sr.tracking_number,
            sr.pickup_lat, sr.pickup_lng, sr.dropoff_lat, sr.dropoff_lng, sr.dropoff_address,
            t.delivery_category, t.travel_means, t.vehicle_snapshot, t.from_location, t.to_location,
            p.first_name AS traveler_first_name, p.image_url AS traveler_image_url, p.selected_avatar AS traveler_avatar,
            p.rating AS traveler_rating
     FROM public.shipment_requests sr
     LEFT JOIN public.trips t ON t.id = sr.trip_id
     LEFT JOIN public.profiles p ON p.id = sr.traveler_id
     WHERE sr.id = $1`,
    [requestId],
  );
}

function assertParty(request, userId) {
  if (!request) throw err('Delivery not found.', 404);
  if (request.sender_id !== userId && request.traveler_id !== userId) throw err('Delivery not found.', 404);
}

const validCoord = (lat, lng) => lat != null && lng != null
  && String(lat).trim() !== '' && String(lng).trim() !== '' && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
  && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180;

/** Sender sets (or corrects) where the parcel goes. */
export async function setDestination({ requestId, userId, lat, lng, address }) {
  const request = await loadRequest(requestId);
  assertParty(request, userId);
  if (request.sender_id !== userId) throw err('Only the sender can set the drop-off.', 403);
  if (!validCoord(lat, lng)) throw err('Choose the drop-off on the map.', 400);
  await query(
    `UPDATE public.shipment_requests SET dropoff_lat = $2, dropoff_lng = $3, dropoff_address = COALESCE($4, dropoff_address), updated_at = now() WHERE id = $1`,
    [requestId, Number(lat), Number(lng), address ? String(address).slice(0, 300) : null],
  );
  await query(
    `UPDATE public.delivery_tracking_sessions SET dropoff_lat = $2, dropoff_lng = $3, updated_at = now() WHERE request_id = $1`,
    [requestId, Number(lat), Number(lng)],
  );
  return { lat: Number(lat), lng: Number(lng) };
}

/** Traveller starts sharing their location for this delivery. */
export async function startTracking({ requestId, userId, lat, lng }) {
  const request = await loadRequest(requestId);
  assertParty(request, userId);
  if (request.traveler_id !== userId) throw err('Only the traveller can share their location.', 403);
  if (request.delivery_category !== 'local') throw err('Live tracking is for deliveries within a city.', 400, 'NOT_LOCAL');
  if (!TRACKABLE_STATUSES.includes(request.status)) throw err('This delivery is not on the move.', 409, 'NOT_ACTIVE');
  if (!validCoord(lat, lng)) throw err('Your current location is needed.', 400);

  await query(
    `INSERT INTO public.delivery_tracking_sessions
       (request_id, traveler_id, sender_id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, last_lat, last_lng, last_at)
     VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (request_id) DO UPDATE SET status = 'active', ended_at = NULL,
       dropoff_lat = COALESCE(EXCLUDED.dropoff_lat, public.delivery_tracking_sessions.dropoff_lat),
       dropoff_lng = COALESCE(EXCLUDED.dropoff_lng, public.delivery_tracking_sessions.dropoff_lng),
       updated_at = now()`,
    [requestId, request.traveler_id, request.sender_id,
      request.pickup_lat ?? Number(lat), request.pickup_lng ?? Number(lng),
      request.dropoff_lat, request.dropoff_lng, Number(lat), Number(lng)],
  );
  return recordPosition({ requestId, userId, lat, lng });
}

/**
 * Stores one position, updates the session, and opens / resolves alerts.
 * Returns the public tracking view, ready to push to the sender.
 */
export async function recordPosition({ requestId, userId, lat, lng, speedKmh = null, heading = null, accuracyM = null }) {
  if (!validCoord(lat, lng)) throw err('Invalid location.', 400);
  // Ignore very inaccurate fixes; they cause false "off route" alerts.
  if (accuracyM != null && Number(accuracyM) > 500) return { ignored: true };

  return withTransaction(async (client) => {
    const s = (await client.query(
      `SELECT * FROM public.delivery_tracking_sessions WHERE request_id = $1 AND status = 'active' FOR UPDATE`,
      [requestId],
    )).rows[0];
    if (!s) throw err('Live tracking has not started for this delivery.', 409, 'NOT_TRACKING');
    if (s.traveler_id !== userId) throw err('Only the traveller can share their location.', 403);

    await client.query(
      `INSERT INTO public.delivery_tracking_points (request_id, lat, lng, speed_kmh, heading, accuracy_m) VALUES ($1,$2,$3,$4,$5,$6)`,
      [requestId, Number(lat), Number(lng), speedKmh, heading, accuracyM],
    );
    const recent = (await client.query(
      `SELECT lat, lng, speed_kmh, recorded_at FROM public.delivery_tracking_points
       WHERE request_id = $1 AND recorded_at > now() - interval '15 minutes'
       ORDER BY recorded_at`,
      [requestId],
    )).rows.map((r) => ({ lat: r.lat, lng: r.lng, speedKmh: r.speed_kmh, at: r.recorded_at }));

    const result = assessProgress({ pickup: pt(s.pickup_lat, s.pickup_lng), dropoff: pt(s.dropoff_lat, s.dropoff_lng), points: recent });
    await client.query(
      `UPDATE public.delivery_tracking_sessions
       SET last_lat = $2, last_lng = $3, last_speed_kmh = $4, last_heading = $5, last_at = now(),
           remaining_km = $6, eta_minutes = $7, updated_at = now()
       WHERE request_id = $1`,
      [requestId, Number(lat), Number(lng), speedKmh, heading, result.remainingKm, result.etaMinutes],
    );
    const opened = await syncAlerts(client, requestId, result.alerts.filter((a) => a.kind !== 'signal_lost'), { lat, lng },
      ['off_route', 'moving_away', 'stopped', 'signal_lost']);
    return { ...result, newAlerts: opened };
  });
}

/**
 * Opens alerts that newly apply and resolves the ones that no longer do.
 * `managed` lists the kinds this call is responsible for.
 */
async function syncAlerts(client, requestId, alerts, where, managed) {
  const active = new Set(alerts.map((a) => a.kind));
  const opened = [];
  for (const a of alerts) {
    const r = await client.query(
      `INSERT INTO public.delivery_alerts (request_id, kind, details, lat, lng)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (request_id, kind) WHERE resolved_at IS NULL DO NOTHING RETURNING id`,
      [requestId, a.kind, a.details || {}, where?.lat ?? null, where?.lng ?? null],
    );
    if (r.rows[0]) opened.push(a.kind);
  }
  const clear = managed.filter((k) => !active.has(k));
  if (clear.length) {
    await client.query(
      `UPDATE public.delivery_alerts SET resolved_at = now() WHERE request_id = $1 AND resolved_at IS NULL AND kind = ANY($2)`,
      [requestId, clear],
    );
  }
  return opened;
}

export async function stopTracking({ requestId, userId }) {
  const request = await loadRequest(requestId);
  assertParty(request, userId);
  await query(
    `UPDATE public.delivery_tracking_sessions SET status = 'ended', ended_at = now(), updated_at = now() WHERE request_id = $1`,
    [requestId],
  );
  await query(`UPDATE public.delivery_alerts SET resolved_at = now() WHERE request_id = $1 AND resolved_at IS NULL`, [requestId]);
  return true;
}

/** What the sender (or traveller) sees on the live map. */
export async function getTrackingView({ requestId, userId, asSystem = false }) {
  const request = await loadRequest(requestId);
  if (asSystem) {
    // Server-side push to the sender: build the sender's view.
    if (!request) return null;
    const publicView = await getTrackingView({ requestId, userId: request.sender_id });
    return { senderId: request.sender_id, publicView };
  }
  assertParty(request, userId);
  const s = await queryOne('SELECT * FROM public.delivery_tracking_sessions WHERE request_id = $1', [requestId]);
  const path = s
    ? (await query(
      `SELECT lat, lng, recorded_at FROM (
         SELECT lat, lng, recorded_at FROM public.delivery_tracking_points
         WHERE request_id = $1 ORDER BY recorded_at DESC LIMIT 300) x ORDER BY recorded_at`,
      [requestId],
    )).rows.map((r) => ({ lat: r.lat, lng: r.lng, at: r.recorded_at }))
    : [];
  const alerts = (await query(
    `SELECT id, kind, details, created_at, resolved_at FROM public.delivery_alerts
     WHERE request_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [requestId],
  )).rows;
  const vehicle = request.vehicle_snapshot || null;

  return {
    requestId,
    trackingNumber: request.tracking_number,
    status: request.status,
    statusLabel: STATUS_LABELS[request.status] || request.status,
    isLocal: request.delivery_category === 'local',
    live: s?.status === 'active',
    traveler: {
      firstName: request.traveler_first_name,
      avatarUrl: request.traveler_image_url || request.traveler_avatar || null,
      rating: request.traveler_rating == null ? null : Number(request.traveler_rating),
      transport: request.travel_means,
      vehicle: vehicle ? {
        type: vehicle.vehicleType, make: vehicle.make, model: vehicle.model, colour: vehicle.colour,
        // Plate only for the sender of this delivery, to identify the right vehicle.
        licencePlate: request.sender_id === userId ? vehicle.licencePlate : undefined,
      } : null,
    },
    pickup: pt(s?.pickup_lat ?? request.pickup_lat, s?.pickup_lng ?? request.pickup_lng),
    dropoff: pt(s?.dropoff_lat ?? request.dropoff_lat, s?.dropoff_lng ?? request.dropoff_lng),
    dropoffAddress: request.dropoff_address,
    current: s?.last_lat != null ? {
      lat: s.last_lat, lng: s.last_lng, heading: s.last_heading, speedKmh: s.last_speed_kmh, at: s.last_at,
    } : null,
    remainingKm: s?.remaining_km ?? null,
    etaMinutes: s?.eta_minutes ?? null,
    path,
    alerts: alerts.map((a) => ({ id: a.id, kind: a.kind, details: a.details, at: a.created_at, open: !a.resolved_at })),
  };
}

const REPORT_REASONS = ['off_route', 'not_moving', 'unreachable', 'unsafe', 'package_issue', 'other'];

export async function reportProblem({ requestId, userId, reason, details }) {
  const request = await loadRequest(requestId);
  assertParty(request, userId);
  if (!REPORT_REASONS.includes(reason)) throw err('Choose what went wrong.', 400);
  const s = await queryOne('SELECT last_lat, last_lng FROM public.delivery_tracking_sessions WHERE request_id = $1', [requestId]);
  const recentDup = await queryOne(
    `SELECT id FROM public.delivery_reports WHERE request_id = $1 AND reporter_id = $2 AND reason = $3
       AND created_at > now() - interval '10 minutes'`,
    [requestId, userId, reason],
  );
  if (recentDup) return { id: recentDup.id, duplicate: true };
  const row = await queryOne(
    `INSERT INTO public.delivery_reports (request_id, reporter_id, reason, details, lat, lng)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
    [requestId, userId, reason, details ? String(details).slice(0, 1000) : null, s?.last_lat ?? null, s?.last_lng ?? null],
  );
  return { id: row.id, createdAt: row.created_at, travelerId: request.traveler_id, senderId: request.sender_id };
}

/** Cron: flag deliveries whose phone stopped reporting; purge old points. */
export async function checkSilentDeliveries() {
  const silent = await query(
    `SELECT request_id, last_lat, last_lng, last_at FROM public.delivery_tracking_sessions
     WHERE status = 'active' AND last_at < now() - make_interval(mins => $1)`,
    [ALERT_RULES.signalLostMinutes],
  );
  const opened = [];
  for (const s of silent.rows) {
    const r = await query(
      `INSERT INTO public.delivery_alerts (request_id, kind, details, lat, lng)
       VALUES ($1, 'signal_lost', $2, $3, $4)
       ON CONFLICT (request_id, kind) WHERE resolved_at IS NULL DO NOTHING RETURNING request_id`,
      [s.request_id, { lastSeen: s.last_at }, s.last_lat, s.last_lng],
    );
    if (r.rows[0]) opened.push(s.request_id);
  }
  // Resolve signal_lost once positions arrive again.
  await query(
    `UPDATE public.delivery_alerts a SET resolved_at = now()
     FROM public.delivery_tracking_sessions s
     WHERE a.request_id = s.request_id AND a.kind = 'signal_lost' AND a.resolved_at IS NULL
       AND (s.status = 'ended' OR s.last_at >= now() - make_interval(mins => $1))`,
    [ALERT_RULES.signalLostMinutes],
  );
  // End sessions for deliveries that are no longer on the move.
  await query(
    `UPDATE public.delivery_tracking_sessions s SET status = 'ended', ended_at = now(), updated_at = now()
     FROM public.shipment_requests sr
     WHERE sr.id = s.request_id AND s.status = 'active' AND NOT (sr.status::text = ANY($1))`,
    [TRACKABLE_STATUSES],
  );
  await query(
    `DELETE FROM public.delivery_tracking_points WHERE recorded_at < now() - make_interval(days => $1)`,
    [ALERT_RULES.retentionDays],
  );
  return opened;
}
