import { expect, it } from 'vitest';
import { checkConfiguration } from '../scripts/checkConfiguration.js';
const env = { JWT_SECRET: 'a', JWT_REFRESH_SECRET: 'b', ADMIN_SECRET_KEY: 'c', SUPABASE_URL: 'https://example.test', SUPABASE_PUBLISHABLE_KEY: 'public', SUPABASE_DB_URL: 'postgres://test' };
it('accepts required configuration with key-free default maps', () => {
  expect(checkConfiguration(env)).toMatchObject({ ok: true, addressProvider: 'photon' });
});
it('reports missing settings without exposing any values', () => {
  const report = checkConfiguration({ JWT_SECRET: 'private-secret' });
  expect(report.ok).toBe(false);
  expect(JSON.stringify(report)).not.toContain('private-secret');
});
it('rejects reused auth secrets and invalid address providers', () => {
  expect(checkConfiguration({ ...env, ADMIN_SECRET_KEY: env.JWT_SECRET }).ok).toBe(false);
  expect(checkConfiguration({ ...env, ADDRESS_SEARCH_PROVIDER: 'unknown' }).ok).toBe(false);
});
