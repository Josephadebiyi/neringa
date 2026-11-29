import { query } from '../lib/postgres/db.js';
import { isFeatureEnabled } from './featureFlags.js';
import { toCountryCode } from './countryCodes.js';

// The fee Bago charged before Bago 2.0. It stays in force until the
// `configurable_service_fee` flag is switched on for a market.
export const LEGACY_SERVICE_FEE_PERCENT = 15;

// How much each matching field counts towards "most specific". A partner deal
// beats a campaign, which beats a route, and so on down to the global default.
const WEIGHTS = {
  partner_id: 64,
  campaign_id: 32,
  route: 16,
  delivery_category: 8,
  city: 4,
  currency: 2,
  country_code: 1,
};

const norm = (v) => (v == null || v === '' ? null : String(v).trim().toUpperCase());

/**
 * Picks the rule that applies to a booking. A rule matches when each field it
 * sets equals the booking's value; empty fields match anything. Pure so it can
 * be tested without a database.
 */
export function pickFeeRule(rules, context = {}, now = new Date()) {
  const ctx = {
    partner_id: context.partnerId || null,
    campaign_id: context.campaignId || null,
    country_code: toCountryCode(context.country),
    currency: norm(context.currency),
    city: norm(context.city),
    route_from_country: toCountryCode(context.fromCountry),
    route_to_country: toCountryCode(context.toCountry),
    delivery_category: norm(context.deliveryCategory),
  };

  let best = null;
  let bestScore = -1;
  for (const rule of rules) {
    if (rule.is_active === false) continue;
    if (rule.starts_at && new Date(rule.starts_at) > now) continue;
    if (rule.ends_at && new Date(rule.ends_at) <= now) continue;

    let score = 0;
    let matches = true;
    const check = (field, ruleValue, ctxValue, weight, normalize = norm) => {
      if (ruleValue == null || ruleValue === '') return;
      if (normalize(ruleValue) !== ctxValue) { matches = false; return; }
      score += weight;
    };

    check('partner_id', rule.partner_id, ctx.partner_id, WEIGHTS.partner_id, (v) => v);
    check('campaign_id', rule.campaign_id, ctx.campaign_id, WEIGHTS.campaign_id, (v) => v);
    check('route_from', rule.route_from_country, ctx.route_from_country, WEIGHTS.route / 2, toCountryCode);
    check('route_to', rule.route_to_country, ctx.route_to_country, WEIGHTS.route / 2, toCountryCode);
    check('delivery_category', rule.delivery_category, ctx.delivery_category, WEIGHTS.delivery_category);
    check('city', rule.city, ctx.city, WEIGHTS.city);
    check('currency', rule.currency, ctx.currency, WEIGHTS.currency);
    check('country_code', rule.country_code, ctx.country_code, WEIGHTS.country_code, toCountryCode);

    if (!matches) continue;
    // Ties go to the newest rule so an admin's latest change wins.
    const newer = best && new Date(rule.created_at || 0) > new Date(best.created_at || 0);
    if (score > bestScore || (score === bestScore && newer)) {
      best = rule;
      bestScore = score;
    }
  }
  return best;
}

/** Returns { percent, ruleId, source } for a booking context. */
export async function resolveServiceFeePercent(context = {}) {
  const enabled = await isFeatureEnabled('configurable_service_fee', { country: context.country });
  if (!enabled) return { percent: LEGACY_SERVICE_FEE_PERCENT, ruleId: null, source: 'legacy_fixed' };

  try {
    const result = await query(
      `SELECT * FROM public.fee_rules WHERE is_active = TRUE`,
    );
    const rule = pickFeeRule(result.rows, context);
    if (rule) return { percent: Number(rule.fee_percent), ruleId: rule.id, source: 'fee_rule' };
  } catch (error) {
    console.warn('feeRules: lookup failed, using legacy fee:', error.message);
  }
  return { percent: LEGACY_SERVICE_FEE_PERCENT, ruleId: null, source: 'legacy_fallback' };
}

export async function listFeeRules() {
  const result = await query('SELECT * FROM public.fee_rules ORDER BY is_active DESC, created_at DESC');
  return result.rows;
}

const RULE_FIELDS = [
  'name', 'fee_percent', 'country_code', 'currency', 'city', 'route_from_country', 'route_to_country',
  'delivery_category', 'partner_id', 'campaign_id', 'starts_at', 'ends_at', 'is_active',
];

function cleanRule(input = {}) {
  const out = {};
  for (const field of RULE_FIELDS) {
    if (input[field] === undefined) continue;
    out[field] = input[field] === '' ? null : input[field];
  }
  if (out.fee_percent !== undefined) {
    const pct = Number(out.fee_percent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw Object.assign(new Error('Fee percent must be between 0 and 100.'), { statusCode: 400 });
    }
    out.fee_percent = pct;
  }
  for (const f of ['country_code', 'route_from_country', 'route_to_country']) {
    if (out[f]) {
      const code = toCountryCode(out[f]);
      if (!code) throw Object.assign(new Error(`Unknown country in ${f}.`), { statusCode: 400 });
      out[f] = code;
    }
  }
  if (out.currency) out.currency = norm(out.currency);
  if (out.delivery_category) out.delivery_category = String(out.delivery_category).toLowerCase();
  return out;
}

export async function createFeeRule(input, adminId = null) {
  const rule = cleanRule(input);
  if (!rule.name || rule.fee_percent === undefined) {
    throw Object.assign(new Error('Name and fee percent are required.'), { statusCode: 400 });
  }
  const fields = Object.keys(rule);
  const result = await query(
    `INSERT INTO public.fee_rules (${fields.join(', ')}, created_by)
     VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')}, $${fields.length + 1})
     RETURNING *`,
    [...fields.map((f) => rule[f]), adminId],
  );
  return result.rows[0];
}

export async function updateFeeRule(id, input) {
  const rule = cleanRule(input);
  const fields = Object.keys(rule);
  if (fields.length === 0) throw Object.assign(new Error('Nothing to update.'), { statusCode: 400 });
  const result = await query(
    `UPDATE public.fee_rules
     SET ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')}, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, ...fields.map((f) => rule[f])],
  );
  if (!result.rows[0]) throw Object.assign(new Error('Fee rule not found.'), { statusCode: 404 });
  return result.rows[0];
}
