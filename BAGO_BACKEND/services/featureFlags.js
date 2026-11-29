import { query } from '../lib/postgres/db.js';
import { toCountryCode } from './countryCodes.js';

// Flags live in public.feature_flags so admins can switch features per market
// without a deploy or app release. Several backend instances run in
// production, so the cache is short-lived rather than invalidated.
const CACHE_MS = 10_000;
let cache = { at: 0, rows: new Map() };

async function loadFlags({ force = false } = {}) {
  if (!force && Date.now() - cache.at < CACHE_MS) return cache.rows;
  try {
    const result = await query('SELECT key, country_code, enabled FROM public.feature_flags');
    const rows = new Map();
    for (const row of result.rows) rows.set(`${row.key}:${row.country_code}`, row.enabled === true);
    cache = { at: Date.now(), rows };
  } catch (error) {
    // Table missing (migration not applied yet) or DB hiccup: every new
    // feature stays off, which is the safe default.
    console.warn('featureFlags: could not load flags, treating all as off:', error.message);
    cache = { at: Date.now(), rows: new Map() };
  }
  return cache.rows;
}

/** A country-specific row overrides the global '*' row. Unknown flags are off. */
export async function isFeatureEnabled(key, { country } = {}) {
  const rows = await loadFlags();
  const code = toCountryCode(country);
  if (code && rows.has(`${key}:${code}`)) return rows.get(`${key}:${code}`);
  return rows.get(`${key}:*`) === true;
}

export async function listFeatureFlags() {
  const result = await query(
    'SELECT key, country_code, enabled, description, updated_at FROM public.feature_flags ORDER BY key, country_code',
  );
  return result.rows;
}

export async function setFeatureFlag({ key, countryCode = '*', enabled, adminId = null }) {
  const code = countryCode === '*' ? '*' : toCountryCode(countryCode);
  if (!code) throw Object.assign(new Error('Unknown country.'), { statusCode: 400 });
  const result = await query(
    `INSERT INTO public.feature_flags (key, country_code, enabled, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (key, country_code)
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
     RETURNING key, country_code, enabled, updated_at`,
    [key, code, enabled === true, adminId],
  );
  await loadFlags({ force: true });
  return result.rows[0];
}

export function __resetFeatureFlagCache() {
  cache = { at: 0, rows: new Map() };
}
