// Bago 2.0 admin endpoints, mounted at /api/Adminbaggo/v2. Every change to a
// commercial setting needs a permission and is written to the audit log.

import express from 'express';
import { listIncidents, updateIncident, retryIncidentNotification } from '../services/operationalIncidents.js';
import { adminAuthenticated } from '../Auth/AdminAuthentication.js';
import { auditAdminAction as audit, requireAdminPermission as can } from '../middleware/adminAuthorization.js';
import { listFeatureFlags, setFeatureFlag } from '../services/featureFlags.js';
import { createFeeRule, listFeeRules, updateFeeRule } from '../services/feeRules.js';
import { createCampaign, listCampaigns, reverseReferralReward, updateCampaign } from '../services/rewardsEngine.js';
import { placesUsageToday } from '../services/placesProxy.js';
import { toCountryCode } from '../services/countryCodes.js';
import { query } from '../lib/postgres/db.js';

import { rewardBalances, rewardUsers, rewardUserDetail } from '../services/adminRewardsMonitoring.js';

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const adminId = (req) => req.admin?.id || null;

const handle = (fn) => async (req, res) => {
  try {
    if (req.params.id && !UUID.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid id.' });
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    if (['42703','42P01'].includes(error.code) && req.originalUrl.includes('/rewards-monitoring')) {
      console.error(`bago2 admin reward schema unavailable: ${error.code}`);
      return res.status(409).json({success:false,code:'REWARDS_SCHEMA_NOT_READY',message:'Rewards setup is incomplete. Deploy the latest backend and run the reward schema repair, then refresh this page.'});
    }
    const status = error.statusCode || 500;
    if (status >= 500) console.error(`bago2 admin ${req.method} ${req.originalUrl}:`, error);
    res.status(status).json({ success: false, code: error.code, message: status >= 500 ? 'Something went wrong.' : error.message });
  }
};

router.use(adminAuthenticated);
router.get('/rewards-monitoring', can('finance.withdrawals.manage'), handle(() => rewardBalances()));
router.get('/rewards-monitoring/users', can('finance.withdrawals.manage'), handle(req => rewardUsers(req.query)));
router.get('/rewards-monitoring/users/:id', can('finance.withdrawals.manage'), handle(req => rewardUserDetail(req.params.id)));
router.get('/incidents', can('settings.manage'), handle((req) => {
  const status = req.query.status || 'open';
  if (!['open', 'acknowledged', 'resolved', 'all'].includes(status)) throw Object.assign(new Error('Invalid status.'), { statusCode: 400 });
  return listIncidents(status);
}));
router.patch('/incidents/:id', can('settings.manage'), audit('admin.incident.update', 'operational_incident'), handle((req) => updateIncident(req.params.id, req.body?.status, adminId(req))));

router.post('/incidents/:id/retry-email', can('settings.manage'), audit('admin.incident.retry_email', 'operational_incident'), handle((req) => retryIncidentNotification(req.params.id)));
router.get('/job-health', can('settings.manage'), handle(async () => (await query('SELECT * FROM public.operational_job_health ORDER BY name')).rows));

// Feature flags
router.get('/flags', can('settings.manage'), handle(() => listFeatureFlags()));
router.put('/flags', can('settings.manage'), audit('admin.bago2.flag.set', 'feature_flag'), handle((req) =>
  setFeatureFlag({ key: req.body?.key, countryCode: req.body?.countryCode || '*', enabled: req.body?.enabled === true, adminId: adminId(req) })));

// Service fee rules
router.get('/fee-rules', can('settings.manage'), handle(() => listFeeRules()));
router.post('/fee-rules', can('settings.manage'), audit('admin.bago2.fee_rule.create', 'fee_rule'), handle((req) => createFeeRule(req.body || {}, adminId(req))));
router.patch('/fee-rules/:id', can('settings.manage'), audit('admin.bago2.fee_rule.update', 'fee_rule'), handle((req) => updateFeeRule(req.params.id, req.body || {})));

// Reward campaigns and budgets
router.get('/campaigns', can('promos.manage'), handle(() => listCampaigns()));
router.post('/campaigns', can('promos.manage'), audit('admin.bago2.campaign.create', 'reward_campaign'), handle((req) => createCampaign(req.body || {}, adminId(req))));
router.patch('/campaigns/:id', can('promos.manage'), audit('admin.bago2.campaign.update', 'reward_campaign'), handle((req) => updateCampaign(req.params.id, req.body || {})));

// Referral rewards needing review
router.get('/referral-rewards', can('finance.withdrawals.manage'), handle(async (req) => (await query(
  `SELECT r.*, a.first_name AS referrer_first_name, b.first_name AS referred_first_name
   FROM public.referral_milestone_rewards r
   LEFT JOIN public.profiles a ON a.id = r.referrer_id
   LEFT JOIN public.profiles b ON b.id = r.referred_id
   WHERE ($1::text IS NULL OR r.status = $1)
   ORDER BY r.created_at DESC LIMIT 200`,
  [req.query.status || null],
)).rows));
router.post('/referral-rewards/:id/reverse', can('finance.withdrawals.manage'), audit('admin.bago2.referral_reward.reverse', 'referral_reward'),
  handle(async (req) => reverseReferralReward(req.params.id)));
router.post('/referral-rewards/:id/release', can('finance.withdrawals.manage'), audit('admin.bago2.referral_reward.release', 'referral_reward'),
  handle(async (req) => {
    // Puts a held reward back in the queue; the release job pays it after checks.
    const r = await query(
      `UPDATE public.referral_milestone_rewards SET status = 'pending', available_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'held_for_review' RETURNING id`,
      [req.params.id],
    );
    if (!r.rows[0]) throw Object.assign(new Error('Only held rewards can be released.'), { statusCode: 409 });
    return true;
  }));

// Driving licences
router.get('/licences', can('kyc.review'), handle(async (req) => (await query(
  `SELECT d.*, p.first_name, p.last_name, p.email FROM public.driver_licence_verifications d
   JOIN public.profiles p ON p.id = d.user_id
   WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.updated_at DESC LIMIT 200`,
  [req.query.status || 'pending'],
)).rows));
router.post('/licences/:id/review', can('kyc.review'), audit('admin.bago2.licence.review', 'driver_licence'), handle(async (req) => {
  const status = req.body?.status;
  if (!['verified', 'rejected'].includes(status)) throw Object.assign(new Error('Status must be verified or rejected.'), { statusCode: 400 });
  const r = await query(
    `UPDATE public.driver_licence_verifications
     SET status = $2, review_notes = $3, reviewed_by = $4, reviewed_at = now(), updated_at = now()
     WHERE user_id = $1 RETURNING user_id, status`,
    [req.params.id, status, req.body?.notes ? String(req.body.notes).slice(0, 500) : null, adminId(req)],
  );
  if (!r.rows[0]) throw Object.assign(new Error('Licence not found.'), { statusCode: 404 });
  return r.rows[0];
}));

// Local search radius per market
router.get('/regions', can('settings.manage'), handle(async () => (await query('SELECT * FROM public.service_regions ORDER BY country_code, city')).rows));
router.put('/regions', can('settings.manage'), audit('admin.bago2.region.set', 'service_region'), handle(async (req) => {
  const b = req.body || {};
  const code = b.countryCode === '*' || !b.countryCode ? '*' : toCountryCode(b.countryCode);
  if (!code) throw Object.assign(new Error('Unknown country.'), { statusCode: 400 });
  const def = Number(b.defaultRadiusKm ?? 3);
  const max = Number(b.maxRadiusKm ?? 5);
  const local = Number(b.localMaxKm ?? 60);
  if (!(def > 0) || !(max >= def) || max > 50 || !(local > 0)) {
    throw Object.assign(new Error('Radius must be above 0, max at least the default, and at most 50 km.'), { statusCode: 400 });
  }
  return (await query(
    `INSERT INTO public.service_regions (country_code, city, default_radius_km, max_radius_km, local_max_km, bookings_enabled)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (country_code, city) DO UPDATE SET default_radius_km = EXCLUDED.default_radius_km,
       max_radius_km = EXCLUDED.max_radius_km, local_max_km = EXCLUDED.local_max_km, bookings_enabled = EXCLUDED.bookings_enabled
     RETURNING *`,
    [code, b.city ? String(b.city).trim().slice(0, 80) : '*', def, max, local, b.bookingsEnabled === true],
  )).rows[0];
}));

// Vehicle catalogue
router.post('/vehicle-catalog', can('settings.manage'), audit('admin.bago2.vehicle_catalog.add', 'vehicle_catalog'), handle(async (req) => {
  const { vehicleType, make, model } = req.body || {};
  if (!vehicleType || !make || !model) throw Object.assign(new Error('Type, make and model are required.'), { statusCode: 400 });
  return (await query(
    `INSERT INTO public.vehicle_catalog (vehicle_type, make, model) VALUES ($1, $2, $3)
     ON CONFLICT (vehicle_type, make, model) DO UPDATE SET is_active = TRUE RETURNING *`,
    [String(vehicleType).toLowerCase(), String(make).trim().slice(0, 60), String(model).trim().slice(0, 60)],
  )).rows[0];
}));

// Live tracking: problems reported by senders, and open route alerts
router.get('/delivery-reports', can('disputes.manage'), handle(async (req) => (await query(
  `SELECT r.*, sr.tracking_number, sr.sender_id, sr.traveler_id,
          s.last_lat, s.last_lng, s.last_at,
          (SELECT json_agg(a ORDER BY a.created_at DESC) FROM public.delivery_alerts a
            WHERE a.request_id = r.request_id AND a.resolved_at IS NULL) AS open_alerts
   FROM public.delivery_reports r
   JOIN public.shipment_requests sr ON sr.id = r.request_id
   LEFT JOIN public.delivery_tracking_sessions s ON s.request_id = r.request_id
   WHERE ($1::text IS NULL OR r.status = $1)
   ORDER BY r.created_at DESC LIMIT 200`,
  [req.query.status || null],
)).rows));
router.patch('/delivery-reports/:id', can('disputes.manage'), audit('admin.bago2.delivery_report.update', 'delivery_report'), handle(async (req) => {
  const status = req.body?.status;
  if (!['reviewing', 'resolved'].includes(status)) throw Object.assign(new Error('Status must be reviewing or resolved.'), { statusCode: 400 });
  const r = await query(`UPDATE public.delivery_reports SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`, [req.params.id, status]);
  if (!r.rows[0]) throw Object.assign(new Error('Report not found.'), { statusCode: 404 });
  return r.rows[0];
}));
router.get('/delivery-alerts', can('disputes.manage'), handle(async () => (await query(
  `SELECT a.*, sr.tracking_number FROM public.delivery_alerts a
   JOIN public.shipment_requests sr ON sr.id = a.request_id
   WHERE a.resolved_at IS NULL ORDER BY a.created_at DESC LIMIT 200`,
)).rows));

// Link and Maps usage
router.get('/link-stats', can('settings.manage'), handle(async () => (await query(
  `SELECT link_type, event, count(*)::int AS n FROM public.link_events
   WHERE created_at > now() - interval '30 days' GROUP BY link_type, event ORDER BY link_type, event`,
)).rows));
router.get('/places-usage', can('settings.manage'), handle(async () => placesUsageToday()));

export default router;
