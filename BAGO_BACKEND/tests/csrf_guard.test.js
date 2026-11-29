import { describe, it, expect, vi } from 'vitest';
import { csrfGuard } from '../middleware/csrfGuard.js';

const guard = csrfGuard(new Set(['https://sendwithbago.com']));
function run(overrides = {}) {
  const req = { method: 'POST', headers: {}, cookies: {}, ...overrides };
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  const next = vi.fn();
  guard(req, res, next);
  return { res, next };
}

describe('cookie CSRF protection', () => {
  it.each(['token', 'adminToken'])('rejects cross-site form posts with %s', (cookie) => {
    const { res, next } = run({ cookies: { [cookie]: 'session' }, headers: { origin: 'https://attacker.example' } });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
  it.each([{}, { origin: 'null' }, { referer: 'invalid' }])('rejects unverifiable cookie request origins %j', (headers) => {
    expect(run({ cookies: { token: 'session' }, headers }).res.status).toHaveBeenCalledWith(403);
  });
  it.each([{ origin: 'https://sendwithbago.com' }, { referer: 'https://sendwithbago.com/dashboard' }])('allows trusted browser requests %j', (headers) => {
    expect(run({ cookies: { token: 'session' }, headers }).next).toHaveBeenCalledOnce();
  });
  it('allows native bearer requests without cookies or origin', () => {
    expect(run({ headers: { authorization: 'Bearer session' } }).next).toHaveBeenCalledOnce();
  });
  it('rejects untrusted admin cookies even when a bearer header is present', () => {
    expect(run({ cookies: { adminToken: 'session' }, headers: { authorization: 'Bearer session' } }).res.status).toHaveBeenCalledWith(403);
  });
  it.each(['GET', 'HEAD', 'OPTIONS'])('allows safe %s requests', (method) => {
    expect(run({ method, cookies: { token: 'session' } }).next).toHaveBeenCalledOnce();
  });
});
