import { randomUUID } from 'node:crypto';
import { reportIncident } from '../services/operationalIncidents.js';

export function operationalMonitoring(req, res, next) {
  const requestId = randomUUID();
  res.setHeader('X-Request-Id', requestId);
  res.on('finish', () => {
    if (res.statusCode < 500 || ['/health', '/ready', '/api/health'].includes(req.path)) return;
    const route = `${req.method} ${req.baseUrl || ''}${req.route?.path || '(unmatched)'}`;
    console.error(JSON.stringify({ event: 'http_request_failed', requestId, route, status: res.statusCode }));
    void reportIncident({ source: 'http', code: route,
      summary: 'A backend endpoint is returning server errors.',
      action: 'Use the request ID in server logs to diagnose the failure. Check provider and database status before repeating any payment action.' });
  });
  next();
}
