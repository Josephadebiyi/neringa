// Bago 2.0 app endpoints, mounted at /api/bago/v2. Every feature is behind a
// feature flag checked per user's market, so shipped apps (which never call
// these routes) are unaffected and new features stay dark until switched on.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { isAuthenticated } from '../Auth/UserAuthentication.js';
import { isFeatureEnabled } from '../services/featureFlags.js';
import { classifyDelivery, findNearbyPartners, getRegionSettings, pingPresence, setPresence } from '../services/geoService.js';
import {
  addVehicle, licenceRequirement, listVehicles, OTHER_TRANSPORT, PACKAGE_SIZES, removeVehicle,
  searchVehicleCatalog, submitDriverLicence, updateVehicle, VEHICLE_TYPES,
} from '../services/vehicleService.js';
import { getReferralDashboard, getRewardsSummary, quoteCreditRedemption } from '../services/rewardsEngine.js';
import { changeBookingSlug, ensureBookingSlug, getLinkStats, getPublicPartner, recordLinkEvent } from '../services/bookingLinks.js';
import { autocomplete, placeDetails } from '../services/placesProxy.js';
import { query } from '../lib/postgres/db.js';
import { getFundingOptions } from '../services/checkoutFunding.js';
import { publicTripRules } from '../lib/trips/tripRules.js';
import {
  getTrackingView, recordPosition, reportProblem, setDestination, startTracking, stopTracking,
} from '../services/liveTracking.js';
import { sendPushNotification } from '../services/pushNotificationService.js';
import { buildShipmentCheckoutPreview } from '../controllers/CurrencyController.js';

const router = express.Router();
const uid = (req) => req.user?.id || req.user?._id;
const country = (req) => req.user?.country || null;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const keyByUser = (req) => String(uid(req) || req.ip);
const pingLimiter = rateLimit({ windowMs: 60_000, limit: 6, keyGenerator: keyByUser, standardHeaders: true, legacyHeaders: false });
const trackingPingLimiter = rateLimit({ windowMs: 60_000, limit: 20, keyGenerator: keyByUser, standardHeaders: true, legacyHeaders: false });
const placesLimiter = rateLimit({ windowMs: 60_000, limit: 60, keyGenerator: keyByUser, standardHeaders: true, legacyHeaders: false });
const publicLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false });

// Wraps a handler: consistent JSON errors, and 404 when the flag is off.
const handle = (flag, fn) => async (req, res) => {
  try {
    if (flag && !(await isFeatureEnabled(flag, { country: country(req) }))) {
      return res.status(404).json({ success: false, code: 'FEATURE_DISABLED', message: 'This feature is not available yet.' });
    }
    const data = await fn(req, res);
    if (!res.headersSent) res.json({ success: true, data });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status >= 500) console.error(`bago2 ${req.method} ${req.originalUrl}:`, error);
    res.status(status).json({ success: false, code: error.code, message: status >= 500 ? 'Something went wrong. Please try again.' : error.message });
  }
};

const uuidParam = (name) => (req, res, next) =>
  (UUID.test(req.params[name] || '') ? next() : res.status(400).json({ success: false, message: 'Invalid id.' }));

// --- Which Bago 2.0 features are on for this user ------------------------
router.get('/features', isAuthenticated, handle(null, async (req) => {
  const keys = ['configurable_service_fee', 'rewards_v2', 'vehicles', 'go_online', 'global_search', 'places_autocomplete', 'booking_links'];
  const entries = await Promise.all(keys.map(async (k) => [k, await isFeatureEnabled(k, { country: country(req) })]));
  return Object.fromEntries(entries);
}));

// --- Addresses and classification ---------------------------------------
router.get('/places/autocomplete', isAuthenticated, placesLimiter, handle('places_autocomplete', (req) => autocomplete({
  input: req.query.input, sessionToken: req.query.sessionToken, lat: req.query.lat, lng: req.query.lng,
  countryCode: req.query.country, language: req.query.lang,
})));
router.get('/places/details', isAuthenticated, placesLimiter, handle('places_autocomplete', (req) => placeDetails({
  placeId: req.query.placeId, sessionToken: req.query.sessionToken, language: req.query.lang,
})));

router.post('/search/classify', isAuthenticated, handle('global_search', async (req) => {
  const { from, to } = req.body || {};
  const region = await getRegionSettings({ countryCode: from?.countryCode || from?.country, city: from?.city });
  const result = classifyDelivery(from, to, { localMaxKm: region.local_max_km });
  return {
    ...result,
    local: result.category === 'local'
      ? { defaultRadiusKm: region.default_radius_km, maxRadiusKm: region.max_radius_km }
      : null,
  };
}));

router.get('/addresses', isAuthenticated, handle('global_search', async (req) =>
  (await query('SELECT * FROM public.saved_addresses WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50', [uid(req)])).rows));

router.post('/addresses', isAuthenticated, handle('global_search', async (req) => {
  const b = req.body || {};
  const formatted = String(b.formatted || '').trim().slice(0, 300);
  if (!formatted) throw Object.assign(new Error('Enter an address.'), { statusCode: 400 });
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  const t = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);
  const count = (await query('SELECT count(*)::int AS n FROM public.saved_addresses WHERE user_id = $1', [uid(req)])).rows[0].n;
  if (count >= 50) throw Object.assign(new Error('You can save up to 50 addresses.'), { statusCode: 400 });
  return (await query(
    `INSERT INTO public.saved_addresses (user_id, label, formatted, place_id, lat, lng, country_code, city, building, landmark, instructions)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [uid(req), t(b.label, 40), formatted, t(b.placeId, 300), num(b.lat), num(b.lng), t(b.countryCode, 2)?.toUpperCase() || null,
      t(b.city, 80), t(b.building, 80), t(b.landmark, 120), t(b.instructions, 300)],
  )).rows[0];
}));

router.delete('/addresses/:id', isAuthenticated, uuidParam('id'), handle('global_search', async (req) => {
  const r = await query('DELETE FROM public.saved_addresses WHERE id = $1 AND user_id = $2', [req.params.id, uid(req)]);
  if (!r.rowCount) throw Object.assign(new Error('Address not found.'), { statusCode: 404 });
  return true;
}));

// --- Nearby partners and Go Online --------------------------------------
router.get('/nearby', isAuthenticated, handle('go_online', async (req) => {
  const region = await getRegionSettings({ countryCode: req.query.country, city: req.query.city });
  const requested = Number(req.query.radiusKm) || region.default_radius_km;
  return findNearbyPartners({
    lat: req.query.lat, lng: req.query.lng,
    radiusKm: requested, maxRadiusKm: region.max_radius_km,
    sort: req.query.sort, packageSize: req.query.size || null, excludeUserId: uid(req),
  }).then((r) => ({ ...r, defaultRadiusKm: region.default_radius_km, maxRadiusKm: region.max_radius_km }));
}));

router.post('/presence', isAuthenticated, handle('go_online', async (req) => {
  const b = req.body || {};
  if (b.online && req.user?.kycStatus !== 'approved' && req.user?.kyc_status !== 'approved') {
    throw Object.assign(new Error('Verify your identity before going online.'), { statusCode: 403, code: 'KYC_REQUIRED' });
  }
  const sizes = Array.isArray(b.packageSizes) ? b.packageSizes.filter((s) => PACKAGE_SIZES.includes(s)) : [];
  const price = b.basePrice == null || b.basePrice === '' ? null : Number(b.basePrice);
  if (price != null && !(price > 0)) throw Object.assign(new Error('Enter a price above zero, or choose quote on request.'), { statusCode: 400 });
  return setPresence(uid(req), {
    online: b.online === true, lat: b.lat, lng: b.lng, vehicleId: b.vehicleId || null,
    transportMethod: b.transportMethod || null, packageSizes: sizes, basePrice: price,
    priceCurrency: b.priceCurrency || null, quoteOnly: b.quoteOnly === true || price == null,
  });
}));

router.post('/presence/ping', isAuthenticated, pingLimiter, handle('go_online', (req) => pingPresence(uid(req), req.body || {})));

// --- My Vehicles --------------------------------------------------------
router.get('/vehicles/options', isAuthenticated, handle('vehicles', async () => ({
  vehicleTypes: VEHICLE_TYPES, otherTransport: OTHER_TRANSPORT, packageSizes: PACKAGE_SIZES,
})));
router.get('/vehicles/catalog', isAuthenticated, handle('vehicles', (req) => searchVehicleCatalog({ type: req.query.type, q: req.query.q })));
router.get('/vehicles', isAuthenticated, handle('vehicles', (req) => listVehicles(uid(req))));
router.post('/vehicles', isAuthenticated, handle('vehicles', (req) => addVehicle(uid(req), req.body || {})));
router.patch('/vehicles/:id', isAuthenticated, uuidParam('id'), handle('vehicles', (req) => updateVehicle(uid(req), req.params.id, req.body || {})));
router.delete('/vehicles/:id', isAuthenticated, uuidParam('id'), handle('vehicles', (req) => removeVehicle(uid(req), req.params.id)));

router.get('/licence/requirement', isAuthenticated, handle('vehicles', (req) => licenceRequirement(uid(req), {
  transportMethod: req.query.transportMethod, operatingRole: req.query.role || 'driver',
  deliveryCategory: req.query.category, country: country(req),
})));
router.post('/licence', isAuthenticated, handle('vehicles', (req) => submitDriverLicence(uid(req), { ...(req.body || {}), country: country(req) })));

// --- Rewards and referrals ----------------------------------------------
router.get('/rewards', isAuthenticated, handle(null, (req) => getRewardsSummary(uid(req))));
router.get('/rewards/referrals', isAuthenticated, handle(null, (req) => getReferralDashboard(uid(req))));
router.get('/rewards/redemption-quote', isAuthenticated, handle('rewards_v2', (req) => quoteCreditRedemption({
  userId: uid(req), serviceFee: req.query.serviceFee, currency: req.query.currency,
})));
router.put('/rewards/name-consent', isAuthenticated, handle(null, async (req) => {
  await query('UPDATE public.profiles SET referral_name_consent = $2 WHERE id = $1', [uid(req), req.body?.consent === true]);
  return { consent: req.body?.consent === true };
}));

// --- Checkout: what credits / wallet would cover ------------------------
// Read-only preview for the payment screen. The real split is recalculated
// and held when Flutterwave or Stripe checkout starts.
router.post('/checkout/funding-options', isAuthenticated, handle(null, async (req) => {
  const { tripId, packageId, insurance = false, useCredits = true, useWallet = true, walletAmount = null } = req.body || {};
  if (!UUID.test(String(tripId || '')) || !UUID.test(String(packageId || ''))) {
    throw Object.assign(new Error('Trip and package are required.'), { statusCode: 400 });
  }
  const pkg = (await query(
    'SELECT package_weight, declared_value FROM public.packages WHERE id = $1 AND user_id = $2', [packageId, uid(req)],
  )).rows[0];
  if (!pkg) throw Object.assign(new Error('Package not found.'), { statusCode: 404 });
  const profile = (await query(
    'SELECT preferred_currency, earning_currency FROM public.profiles WHERE id = $1', [uid(req)],
  )).rows[0];
  const currency = String(profile?.preferred_currency || profile?.earning_currency || 'USD').toUpperCase();
  const quote = await buildShipmentCheckoutPreview({
    tripId, weight: pkg.package_weight, senderCurrency: currency, declaredValue: pkg.declared_value || 0, insurance: insurance === true,
  });
  const options = await getFundingOptions({ userId: uid(req), quote, useCredits: useCredits !== false, useWallet: useWallet !== false, walletLimit: walletAmount });
  return { quote, ...options };
}));

// --- Trip rules: kinds of trip, transport modes, kg limits -------------
router.get('/trip-rules', isAuthenticated, handle(null, async (req) => ({
  ...publicTripRules({ isBusiness: req.user?.accountType === 'company' }),
  localTripsEnabled: await isFeatureEnabled('local_trips', { country: country(req) }),
})));

// --- Live tracking for same-city deliveries -----------------------------
const ALERT_PUSH = {
  off_route: 'Your courier seems to be off route',
  moving_away: 'Your courier is moving away from the drop-off',
  stopped: 'Your courier has not moved for a while',
  signal_lost: 'We lost your courier’s location',
};

async function pushTracking(req, requestId, newAlerts = []) {
  const view = await getTrackingView({ requestId, userId: null, asSystem: true }).catch(() => null);
  if (!view) return;
  const io = req.app?.get?.('io');
  const senderId = view.senderId;
  if (io && senderId) io.to(String(senderId)).emit('delivery_tracking', view.publicView);
  for (const kind of newAlerts) {
    if (!ALERT_PUSH[kind] || !senderId) continue;
    sendPushNotification(senderId, ALERT_PUSH[kind], 'Open live tracking to see where they are, or report a problem.',
      { type: 'delivery_alert', requestId, kind }).catch(() => {});
  }
}

router.get('/tracking/:id', isAuthenticated, uuidParam('id'), handle('live_tracking', (req) =>
  getTrackingView({ requestId: req.params.id, userId: uid(req) })));
router.post('/tracking/:id/start', isAuthenticated, uuidParam('id'), handle('live_tracking', async (req) => {
  const out = await startTracking({ requestId: req.params.id, userId: uid(req), lat: req.body?.lat, lng: req.body?.lng });
  await pushTracking(req, req.params.id, out.newAlerts);
  return out;
}));
router.post('/tracking/:id/ping', isAuthenticated, trackingPingLimiter, uuidParam('id'), handle('live_tracking', async (req) => {
  const b = req.body || {};
  const out = await recordPosition({
    requestId: req.params.id, userId: uid(req), lat: b.lat, lng: b.lng,
    speedKmh: b.speedKmh ?? null, heading: b.heading ?? null, accuracyM: b.accuracy ?? null,
  });
  if (!out.ignored) await pushTracking(req, req.params.id, out.newAlerts);
  return out;
}));
router.post('/tracking/:id/stop', isAuthenticated, uuidParam('id'), handle('live_tracking', (req) =>
  stopTracking({ requestId: req.params.id, userId: uid(req) })));
router.put('/tracking/:id/destination', isAuthenticated, uuidParam('id'), handle('live_tracking', (req) =>
  setDestination({ requestId: req.params.id, userId: uid(req), lat: req.body?.lat, lng: req.body?.lng, address: req.body?.address })));
router.post('/tracking/:id/report', isAuthenticated, uuidParam('id'), handle('live_tracking', async (req) => {
  const out = await reportProblem({ requestId: req.params.id, userId: uid(req), reason: req.body?.reason, details: req.body?.details });
  return { id: out.id, duplicate: out.duplicate === true };
}));

// --- Share & Book Me ----------------------------------------------------
router.get('/booking-link', isAuthenticated, handle('booking_links', async (req) => ({
  ...(await ensureBookingSlug(uid(req))),
  stats: await getLinkStats(uid(req)),
})));
router.put('/booking-link', isAuthenticated, handle('booking_links', (req) => changeBookingSlug(uid(req), req.body?.slug)));

// Public: no login. Used by the web page at /book/{slug} and by the app.
router.get('/public/book/:slug', publicLimiter, async (req, res) => {
  try {
    const partner = await getPublicPartner(req.params.slug);
    if (!partner || !(await isFeatureEnabled('booking_links', { country: partner.country }))) {
      return res.status(404).json({ success: false, message: 'This booking link does not exist.' });
    }
    recordLinkEvent({ linkType: 'partner', targetId: partner.slug, event: 'visit', channel: req.query.ch });
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ success: true, data: partner });
  } catch (error) {
    console.error('public booking page failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
});

router.post('/public/link-visit', publicLimiter, async (req, res) => {
  const { linkType, targetId, channel } = req.body || {};
  if (linkType === 'trip' && UUID.test(String(targetId || ''))) {
    await recordLinkEvent({ linkType: 'trip', targetId, event: 'visit', channel });
  }
  res.status(204).end();
});

export default router;
