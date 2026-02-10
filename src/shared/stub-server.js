/**
 * Stub HTTP Server for Phase 2
 * All services use this until business logic is implemented.
 * Provides: /health, /metrics, /ready
 */

import { createServer } from 'http';

const SERVICE_NAME = process.env.SERVICE_NAME || 'unknown';
const SERVICE_VERSION = process.env.SERVICE_VERSION || '0.1.0';
const PORT = parseInt(process.env.PORT || '8080', 10);

// Metrics
let requestsTotal = 0;
let errorsTotal = 0;
const startTime = Date.now();

function getUptimeSeconds() {
  return Math.floor((Date.now() - startTime) / 1000);
}

function handleRequest(req, res) {
  requestsTotal++;

  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      uptime: getUptimeSeconds()
    }));
    return;
  }

  if (url.pathname === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ready: true }));
    return;
  }

  if (url.pathname === '/metrics') {
    const metrics = [
      '# HELP requests_total Total number of HTTP requests',
      '# TYPE requests_total counter',
      `requests_total{service="${SERVICE_NAME}"} ${requestsTotal}`,
      '',
      '# HELP errors_total Total number of errors',
      '# TYPE errors_total counter',
      `errors_total{service="${SERVICE_NAME}"} ${errorsTotal}`,
      '',
      '# HELP uptime_seconds Service uptime in seconds',
      '# TYPE uptime_seconds gauge',
      `uptime_seconds{service="${SERVICE_NAME}"} ${getUptimeSeconds()}`,
      '',
      '# HELP service_info Service information',
      '# TYPE service_info gauge',
      `service_info{service="${SERVICE_NAME}",version="${SERVICE_VERSION}"} 1`,
      ''
    ].join('\n');

    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(metrics);
    return;
  }

  // 404 for everything else
  errorsTotal++;
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found', path: url.pathname }));
}

const server = createServer(handleRequest);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[${SERVICE_NAME}] Stub server listening on port ${PORT}`);
  console.log(`[${SERVICE_NAME}] Health: http://localhost:${PORT}/health`);
  console.log(`[${SERVICE_NAME}] Metrics: http://localhost:${PORT}/metrics`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log(`[${SERVICE_NAME}] SIGTERM received, shutting down...`);
  server.close(() => process.exit(0));
});

process.on('SIGINT', () => {
  console.log(`[${SERVICE_NAME}] SIGINT received, shutting down...`);
  server.close(() => process.exit(0));
});
