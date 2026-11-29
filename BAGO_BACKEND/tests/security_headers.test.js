import { describe, it, expect } from 'vitest';
import express from 'express';
import { securityHeaders } from '../middleware/securityHeaders.js';

describe('HTTP response security', () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(securityHeaders);
  app.get('/ok', (_req, res) => res.json({ ok: true }));
  app.get('/redirect', (_req, res) => res.redirect('/ok'));
  app.get('/error', (_req, res) => res.status(500).json({ error: true }));

  it.each(['/ok', '/redirect', '/missing', '/error'])('protects %s behind the TLS proxy', async (path) => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        headers: { 'X-Forwarded-Proto': 'https' }, redirect: 'manual',
      });
      expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      // Express finalhandler replaces CSP on its own 404 page with default-src none.
      // X-Frame-Options still denies framing on every response.
      expect(response.headers.get('Content-Security-Policy')).toBe(
        path === '/missing' ? "default-src 'none'" : "base-uri 'self'; object-src 'none'; frame-ancestors 'none'",
      );
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
  it('does not advertise HSTS over plaintext HTTP', () => {
    const headers = {};
    securityHeaders({ secure: false }, { setHeader: (key, value) => { headers[key] = value; } }, () => {});
    expect(headers['Strict-Transport-Security']).toBeUndefined();
  });
});
