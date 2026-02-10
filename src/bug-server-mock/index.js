/**
 * Bug Server Mock
 * 
 * Minimal mock of the Unified Bug Report Server for testing.
 * Provides:
 * - GET /api/reports/top?window=24h&limit=200
 * - GET /api/reports/recent?limit=500
 * - GET /api/correlations/:trace_id
 * - POST /api/reports (to seed test data)
 */

import express from 'express';
import { randomUUID } from 'crypto';

const PORT = parseInt(process.env.PORT || '3000');
const API_KEY = process.env.BUG_SERVER_TOKEN || 'test_token';

// In-memory storage
const reports = [];
const correlations = new Map();

// Report categories
const ERROR_CODES = [
  'DNS_TIMEOUT',
  'DNS_NXDOMAIN',
  'PROTOCOL_ERROR',
  'CONNECTION_REFUSED',
  'TLS_ERROR',
  'KEY_MISMATCH',
  'PAYMENT_FAILED',
  'PAYMENT_TIMEOUT',
  'AGENT_UNAVAILABLE',
  'MCP_PROBE_FAILED',
];

const SOURCES = ['dns', 'marketplace', 'agenium'];

// Seed some initial test data
function seedTestData() {
  const now = Date.now();
  
  // Agent-related errors
  const testAgents = [
    { uri: 'agent://example.agent', errors: ['DNS_TIMEOUT', 'DNS_TIMEOUT', 'PROTOCOL_ERROR'] },
    { uri: 'agent://test.agent', errors: ['CONNECTION_REFUSED', 'AGENT_UNAVAILABLE'] },
    { uri: 'agent://keymismatch.agent', errors: ['KEY_MISMATCH'] },
    { uri: 'agent://payment.agent', errors: ['PAYMENT_FAILED', 'PAYMENT_TIMEOUT'] },
  ];
  
  for (const agent of testAgents) {
    for (const errorCode of agent.errors) {
      const report = createReport({
        agent_uri: agent.uri,
        error_code: errorCode,
        source: SOURCES[Math.floor(Math.random() * SOURCES.length)],
        timestamp: new Date(now - Math.random() * 24 * 60 * 60 * 1000).toISOString(),
      });
      reports.push(report);
    }
  }
  
  // Domain-related errors
  const testDomains = [
    { domain: 'marketplace.example.com', errors: ['PAYMENT_FAILED', 'PAYMENT_TIMEOUT'] },
    { domain: 'dns.example.com', errors: ['DNS_TIMEOUT', 'DNS_NXDOMAIN'] },
  ];
  
  for (const d of testDomains) {
    for (const errorCode of d.errors) {
      const report = createReport({
        domain: d.domain,
        error_code: errorCode,
        source: 'marketplace',
        timestamp: new Date(now - Math.random() * 24 * 60 * 60 * 1000).toISOString(),
      });
      reports.push(report);
    }
  }
  
  console.log(`[bug-server-mock] Seeded ${reports.length} test reports`);
}

function createReport(data) {
  const id = randomUUID();
  const fingerprint = `fp_${data.error_code}_${data.agent_uri || data.domain || 'unknown'}`.replace(/[^a-zA-Z0-9_]/g, '_');
  const traceId = data.trace_id || randomUUID();
  
  // Add to correlations
  if (!correlations.has(traceId)) {
    correlations.set(traceId, []);
  }
  correlations.get(traceId).push(id);
  
  return {
    id,
    fingerprint,
    trace_id: traceId,
    source: data.source || 'unknown',
    error_code: data.error_code || 'UNKNOWN',
    message: data.message || `Error: ${data.error_code}`,
    severity: data.severity || 'error',
    agent_uri: data.agent_uri,
    domain: data.domain,
    endpoint: data.endpoint,
    timestamp: data.timestamp || new Date().toISOString(),
    context: data.context || {},
    occurrence_count: 1,
  };
}

function aggregateReports(reportList, window = '24h') {
  const windowMs = parseWindow(window);
  const cutoff = Date.now() - windowMs;
  
  const recent = reportList.filter(r => new Date(r.timestamp).getTime() >= cutoff);
  
  // Aggregate by fingerprint
  const byFingerprint = new Map();
  for (const r of recent) {
    if (!byFingerprint.has(r.fingerprint)) {
      byFingerprint.set(r.fingerprint, { ...r, occurrence_count: 0 });
    }
    byFingerprint.get(r.fingerprint).occurrence_count++;
  }
  
  // Sort by count descending
  return Array.from(byFingerprint.values())
    .sort((a, b) => b.occurrence_count - a.occurrence_count);
}

function parseWindow(window) {
  const match = window.match(/^(\d+)(h|d|m)$/);
  if (!match) return 24 * 60 * 60 * 1000; // default 24h
  
  const [, num, unit] = match;
  const n = parseInt(num);
  switch (unit) {
    case 'h': return n * 60 * 60 * 1000;
    case 'd': return n * 24 * 60 * 60 * 1000;
    case 'm': return n * 60 * 1000;
    default: return 24 * 60 * 60 * 1000;
  }
}

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = auth.replace('Bearer ', '');
  if (token !== API_KEY) {
    return res.status(403).json({ error: 'Invalid token' });
  }
  next();
}

// HTTP Server
const app = express();
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({ status: 'ok', reports_count: reports.length });
});

// GET /api/reports/top - Top errors aggregated by fingerprint
app.get('/api/reports/top', authMiddleware, (req, res) => {
  const window = req.query.window || '24h';
  const limit = parseInt(req.query.limit) || 200;
  
  const aggregated = aggregateReports(reports, window);
  
  res.json({
    reports: aggregated.slice(0, limit),
    total: aggregated.length,
    window,
  });
});

// GET /api/reports/recent - Recent individual reports
app.get('/api/reports/recent', authMiddleware, (req, res) => {
  const limit = parseInt(req.query.limit) || 500;
  
  const sorted = [...reports].sort((a, b) => 
    new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
  
  res.json({
    reports: sorted.slice(0, limit),
    total: reports.length,
  });
});

// GET /api/reports/by-agent/:agent_uri - Reports for a specific agent
app.get('/api/reports/by-agent/:agent_uri', authMiddleware, (req, res) => {
  const agentUri = decodeURIComponent(req.params.agent_uri);
  const window = req.query.window || '24h';
  
  const filtered = reports.filter(r => r.agent_uri === agentUri);
  const aggregated = aggregateReports(filtered, window);
  
  res.json({
    agent_uri: agentUri,
    reports: aggregated,
    total: aggregated.length,
    window,
  });
});

// GET /api/correlations/:trace_id - Get correlated reports
app.get('/api/correlations/:trace_id', authMiddleware, (req, res) => {
  const traceId = req.params.trace_id;
  const reportIds = correlations.get(traceId) || [];
  
  const correlated = reports.filter(r => reportIds.includes(r.id));
  
  if (correlated.length === 0) {
    return res.status(404).json({ error: 'Trace not found' });
  }
  
  res.json({
    trace_id: traceId,
    reports: correlated,
    total: correlated.length,
  });
});

// POST /api/reports - Add a report (for testing)
app.post('/api/reports', authMiddleware, (req, res) => {
  const report = createReport(req.body);
  reports.push(report);
  res.status(201).json(report);
});

// DELETE /api/reports - Clear all reports (for testing)
app.delete('/api/reports', authMiddleware, (req, res) => {
  reports.length = 0;
  correlations.clear();
  res.json({ cleared: true });
});

// GET /api/stats - Statistics for debugging
app.get('/api/stats', authMiddleware, (req, res) => {
  const byErrorCode = {};
  const byAgent = {};
  const byDomain = {};
  const bySource = {};
  
  for (const r of reports) {
    byErrorCode[r.error_code] = (byErrorCode[r.error_code] || 0) + 1;
    if (r.agent_uri) byAgent[r.agent_uri] = (byAgent[r.agent_uri] || 0) + 1;
    if (r.domain) byDomain[r.domain] = (byDomain[r.domain] || 0) + 1;
    bySource[r.source] = (bySource[r.source] || 0) + 1;
  }
  
  res.json({
    total: reports.length,
    by_error_code: byErrorCode,
    by_agent: byAgent,
    by_domain: byDomain,
    by_source: bySource,
  });
});

// Seed data and start
seedTestData();

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[bug-server-mock] Listening on :${PORT}`);
});
