import 'dotenv/config';
import { pathToFileURL } from 'node:url';

// Reports variable names only. Never print credentials, connection URLs or tokens.
export function checkConfiguration(env = process.env) {
  const present = (key) => Boolean(env[key]?.trim());
  const groups = {
    authentication: ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ADMIN_SECRET_KEY'],
    database: ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_DB_URL'],
    uploads: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    stripe: ['STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET'],
    flutterwave: ['FLUTTERWAVE_SECRET_KEY', 'FLUTTERWAVE_WEBHOOK_SECRET_HASH'],
    email: ['RESEND_API_KEY'],
    operationsFallback: ['OPERATIONS_ALERT_EMAILS'],
    iosPush: ['APNS_TEAM_ID', 'APNS_KEY_ID', 'APNS_BUNDLE_ID'],
  };
  const services = Object.fromEntries(Object.entries(groups).map(([name, keys]) => [name, { missing: keys.filter((key) => !present(key)) }]));
  if (!present('APNS_PRIVATE_KEY') && !present('APNS_PRIVATE_KEY_PATH')) services.iosPush.missing.push('APNS_PRIVATE_KEY or APNS_PRIVATE_KEY_PATH');
  const errors = [];
  for (const name of ['authentication', 'database']) {
    if (services[name].missing.length) errors.push(`${name}: missing ${services[name].missing.join(', ')}`);
  }
  const secrets = groups.authentication.map((key) => env[key]?.trim()).filter(Boolean);
  if (new Set(secrets).size !== secrets.length) errors.push('Authentication secrets must be distinct.');
  const provider = (env.ADDRESS_SEARCH_PROVIDER || 'photon').trim();
  if (!['photon', 'geoapify', 'google'].includes(provider)) errors.push('Unknown ADDRESS_SEARCH_PROVIDER.');
  if (provider === 'geoapify' && !present('GEOAPIFY_API_KEY')) errors.push('Geoapify requires GEOAPIFY_API_KEY.');
  if (provider === 'google' && !present('GOOGLE_MAPS_SERVER_KEY')) errors.push('Google requires GOOGLE_MAPS_SERVER_KEY.');
  for (const key of ['SUPABASE_URL', 'API_PUBLIC_URL', 'PHOTON_BASE_URL']) {
    if (!present(key)) continue;
    try { if (!['https:', 'http:'].includes(new URL(env[key]).protocol)) throw Error(); }
    catch { errors.push(`${key} must be an HTTP(S) URL.`); }
  }
  return { ok: !errors.length, addressProvider: provider, services, errors, note: 'Presence checks only; provider connectivity, database migrations and feature flags require live validation.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkConfiguration();
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
