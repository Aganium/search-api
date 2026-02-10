/**
 * Signals Collector Service - Phase 7
 * 
 * Consumes agent.probe.completed events and computes/updates signals:
 * - health (healthy/degraded/unhealthy)
 * - latency_p95 (rolling window approximation)
 * - trust_score (1.0 if key_verified, else 0)
 * - error_rate_24h (from probe failures)
 * 
 * Phase 7 additions:
 * - Bug server polling for reliability signals
 * - signals.ext computation from bug reports
 * - Auto-quarantine on key_mismatch
 * 
 * Upserts signals table and publishes signals.updated
 */

import express from 'express';
import pg from 'pg';
import { connect, JSONCodec } from 'nats';
import { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } from 'prom-client';
import { v7 as uuidv7 } from 'uuid';

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'signals-collector',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8086'),
  
  // Postgres
  postgres: {
    host: process.env.POSTGRES_HOST || 'postgres',
    port: parseInt(process.env.POSTGRES_PORT || '5432'),
    user: process.env.POSTGRES_USER || 'agenium',
    password: process.env.POSTGRES_PASSWORD || 'agenium_dev',
    database: process.env.POSTGRES_DB || 'agenium_search',
  },
  
  // NATS
  natsUrl: process.env.NATS_URL || 'nats://nats:4222',
  
  // Bug Server (Phase 7)
  bugServer: {
    enabled: process.env.BUG_SERVER_ENABLED === '1' || process.env.BUG_SERVER_ENABLED === 'true',
    url: process.env.BUG_SERVER_URL || 'http://unified-bug-server:3000',
    token: process.env.BUG_SERVER_TOKEN || '',
    pollIntervalSec: parseInt(process.env.BUG_POLL_INTERVAL_SEC || '30'),
    signalWindow: process.env.BUG_SIGNAL_WINDOW || '24h',
  },
};

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const signalsProcessedTotal = new Counter({
  name: 'signals_processed_total',
  help: 'Total signals processed',
  labelNames: ['health'],
  registers: [registry],
});

const signalsErrorsTotal = new Counter({
  name: 'signals_errors_total',
  help: 'Total signal processing errors',
  registers: [registry],
});

const currentHealthCounts = new Gauge({
  name: 'current_health_counts',
  help: 'Current count of agents by health status',
  labelNames: ['health'],
  registers: [registry],
});

// Phase 7 metrics
const bugPollRunsTotal = new Counter({
  name: 'bug_poll_runs_total',
  help: 'Total bug poll runs',
  registers: [registry],
});

const bugPollErrorsTotal = new Counter({
  name: 'bug_poll_errors_total',
  help: 'Total bug poll errors',
  registers: [registry],
});

const bugReportsIngestedTotal = new Counter({
  name: 'bug_reports_ingested_total',
  help: 'Total bug reports ingested',
  labelNames: ['source'],
  registers: [registry],
});

const bugSignalsUpdatedTotal = new Counter({
  name: 'bug_signals_updated_total',
  help: 'Total bug signals updated',
  registers: [registry],
});

const bugIngestLatencyMs = new Histogram({
  name: 'bug_ingest_latency_ms',
  help: 'Bug ingest latency in milliseconds',
  buckets: [10, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

// In-memory latency history for p95 approximation (per agent)
const latencyHistory = new Map(); // agent_uri -> [latency_ms, ...]
const MAX_LATENCY_SAMPLES = 100;

function updateLatencyHistory(agentUri, latencyMs) {
  if (!latencyHistory.has(agentUri)) {
    latencyHistory.set(agentUri, []);
  }
  const history = latencyHistory.get(agentUri);
  history.push(latencyMs);
  if (history.length > MAX_LATENCY_SAMPLES) {
    history.shift();
  }
}

function calculateP95(agentUri) {
  const history = latencyHistory.get(agentUri);
  if (!history || history.length === 0) return null;
  
  const sorted = [...history].sort((a, b) => a - b);
  const idx = Math.floor(sorted.length * 0.95);
  return sorted[Math.min(idx, sorted.length - 1)];
}

// Probe failure history for error rate (per agent)
const probeHistory = new Map(); // agent_uri -> [{success, timestamp}, ...]
const MAX_PROBE_HISTORY = 100;
const PROBE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

function updateProbeHistory(agentUri, success) {
  if (!probeHistory.has(agentUri)) {
    probeHistory.set(agentUri, []);
  }
  const history = probeHistory.get(agentUri);
  history.push({ success, timestamp: Date.now() });
  
  // Keep only recent entries
  const cutoff = Date.now() - PROBE_WINDOW_MS;
  while (history.length > 0 && history[0].timestamp < cutoff) {
    history.shift();
  }
  if (history.length > MAX_PROBE_HISTORY) {
    history.shift();
  }
}

function calculateErrorRate(agentUri) {
  const history = probeHistory.get(agentUri);
  if (!history || history.length === 0) return 0;
  
  const failures = history.filter(h => !h.success).length;
  return failures / history.length;
}

async function getDocumentId(agentUri) {
  const result = await pool.query(
    `SELECT id FROM documents WHERE type_data->>'agent_uri' = $1 OR type_data->>'agent_uri' = $2`,
    [agentUri, agentUri.replace('agent://', '')]
  );
  return result.rows[0]?.id;
}

async function getDocumentByAgentUri(agentUri) {
  const result = await pool.query(
    `SELECT id, type, name, type_data FROM documents 
     WHERE type = 'agent' AND (
       type_data->>'agent_uri' = $1 OR 
       type_data->>'agent_uri' = $2 OR
       type_data->>'uri' = $1 OR
       type_data->>'uri' = $2
     )`,
    [agentUri, agentUri.replace('agent://', '')]
  );
  return result.rows[0];
}

async function upsertSignals(agentUri, docId, signals, signalsExt = null) {
  // Insert into signals table
  await pool.query(`
    INSERT INTO signals (doc_id, agent_uri, health, latency_p95, error_rate, trust_score, popularity_score)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [
    docId,
    agentUri,
    signals.health,
    signals.latency_p95,
    signals.error_rate_24h,
    signals.trust_score,
    signals.popularity_score || 0,
  ]);
  
  // Update documents table with latest signals
  if (docId) {
    // Build type_data update to include signals_ext
    const typeDataUpdate = signalsExt ? `, type_data = type_data || $6` : '';
    const params = [docId, signals.health, signals.latency_p95, signals.error_rate_24h, signals.trust_score];
    if (signalsExt) {
      params.push(JSON.stringify({ signals_ext: signalsExt }));
    }
    
    await pool.query(`
      UPDATE documents SET
        health = $2,
        latency_p95 = $3,
        error_rate_24h = $4,
        trust_score = $5,
        updated_at = NOW()
        ${typeDataUpdate}
      WHERE id = $1
    `, params);
  }
}

// ============================================
// Quarantine Integration (Phase 7)
// ============================================

async function createQuarantine(agentUri, docId, reason, details) {
  try {
    await pool.query(`
      INSERT INTO quarantines (agent_uri, doc_id, reason, details, quarantined_by)
      VALUES ($1, $2, $3, $4, 'system:signals-collector')
      ON CONFLICT (agent_uri) DO UPDATE 
        SET reason = EXCLUDED.reason,
            details = EXCLUDED.details,
            quarantined_at = NOW(),
            lifted = false
    `, [agentUri, docId, reason, details]);
    
    // Audit log
    await pool.query(`
      INSERT INTO audit_log (action, actor, target_type, target_id, details)
      VALUES ('admin.quarantine.added', 'system:signals-collector', 'agent', $1, $2)
    `, [agentUri, JSON.stringify({ reason, details })]);
    
    console.log(`[signals-collector] Auto-quarantined ${agentUri}: ${reason}`);
  } catch (err) {
    console.error('[signals-collector] Failed to create quarantine:', err.message);
  }
}

// ============================================
// Bug Server Polling (Phase 7)
// ============================================

async function fetchBugReports() {
  if (!config.bugServer.enabled) return null;
  
  const headers = {
    'Authorization': `Bearer ${config.bugServer.token}`,
    'Content-Type': 'application/json',
  };
  
  try {
    // Fetch top errors aggregated
    const topUrl = `${config.bugServer.url}/api/reports/top?window=${config.bugServer.signalWindow}&limit=200`;
    const topResponse = await fetch(topUrl, { headers });
    if (!topResponse.ok) {
      throw new Error(`Top reports fetch failed: ${topResponse.status}`);
    }
    const topData = await topResponse.json();
    
    // Fetch recent reports
    const recentUrl = `${config.bugServer.url}/api/reports/recent?limit=500`;
    const recentResponse = await fetch(recentUrl, { headers });
    if (!recentResponse.ok) {
      throw new Error(`Recent reports fetch failed: ${recentResponse.status}`);
    }
    const recentData = await recentResponse.json();
    
    return {
      top: topData.reports || [],
      recent: recentData.reports || [],
    };
  } catch (err) {
    console.error('[signals-collector] Bug server fetch failed:', err.message);
    bugPollErrorsTotal.inc();
    return null;
  }
}

function aggregateBugReports(reports) {
  // Aggregate by keys: agent_uri > domain > endpoint
  const byAgent = new Map();
  const byDomain = new Map();
  const byEndpoint = new Map();
  
  for (const report of reports) {
    const source = report.source || 'unknown';
    bugReportsIngestedTotal.inc({ source });
    
    // Primary key: agent_uri
    if (report.agent_uri) {
      if (!byAgent.has(report.agent_uri)) {
        byAgent.set(report.agent_uri, { errors: [], sources: new Set() });
      }
      const entry = byAgent.get(report.agent_uri);
      entry.errors.push(report);
      entry.sources.add(source);
    }
    // Secondary key: domain
    else if (report.domain) {
      if (!byDomain.has(report.domain)) {
        byDomain.set(report.domain, { errors: [], sources: new Set() });
      }
      byDomain.get(report.domain).errors.push(report);
      byDomain.get(report.domain).sources.add(source);
    }
    // Fallback key: endpoint
    else if (report.endpoint) {
      if (!byEndpoint.has(report.endpoint)) {
        byEndpoint.set(report.endpoint, { errors: [], sources: new Set() });
      }
      byEndpoint.get(report.endpoint).errors.push(report);
      byEndpoint.get(report.endpoint).sources.add(source);
    }
  }
  
  return { byAgent, byDomain, byEndpoint };
}

function computeSignalsExt(errors) {
  const total = errors.length;
  if (total === 0) return null;
  
  // Count by error type
  const timeoutErrors = errors.filter(e => 
    e.error_code?.includes('TIMEOUT') || e.error_code?.includes('timeout')
  ).length;
  
  const protocolErrors = errors.filter(e => 
    e.error_code?.includes('PROTOCOL') || 
    e.error_code?.includes('TLS') || 
    e.error_code?.includes('CONNECTION')
  ).length;
  
  const paymentErrors = errors.filter(e => 
    e.error_code?.includes('PAYMENT')
  ).length;
  
  const keyMismatchErrors = errors.filter(e => 
    e.error_code?.includes('KEY_MISMATCH') || e.error_code?.includes('key_mismatch')
  ).length;
  
  // Compute top error codes
  const errorCodeCounts = {};
  for (const e of errors) {
    const code = e.error_code || 'UNKNOWN';
    errorCodeCounts[code] = (errorCodeCounts[code] || 0) + (e.occurrence_count || 1);
  }
  
  const topErrorCodes = Object.entries(errorCodeCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([code, count]) => ({ code, count }));
  
  // Note: Without actual success counts, we normalize rates as fractions of total errors
  // This is documented in the API: rates represent "portion of error reports" not "actual error rate"
  return {
    window: config.bugServer.signalWindow,
    error_total: total,
    error_rate_24h: 1.0, // All are errors, so rate is 1.0 within error set
    timeout_rate_24h: total > 0 ? timeoutErrors / total : 0,
    protocol_error_rate_24h: total > 0 ? protocolErrors / total : 0,
    payment_error_rate_24h: total > 0 ? paymentErrors / total : 0,
    key_mismatch_rate: total > 0 ? keyMismatchErrors / total : 0,
    top_error_codes: topErrorCodes,
  };
}

async function processBugSignals() {
  if (!config.bugServer.enabled) return;
  
  const startTime = Date.now();
  bugPollRunsTotal.inc();
  
  console.log('[signals-collector] Polling bug server...');
  
  const data = await fetchBugReports();
  if (!data) return;
  
  // Combine all reports
  const allReports = [...data.top, ...data.recent];
  const unique = new Map();
  for (const r of allReports) {
    unique.set(r.id || r.fingerprint, r);
  }
  const reports = Array.from(unique.values());
  
  console.log(`[signals-collector] Processing ${reports.length} unique bug reports`);
  
  // Aggregate
  const { byAgent, byDomain, byEndpoint } = aggregateBugReports(reports);
  
  // Process agent-related signals
  for (const [agentUri, { errors }] of byAgent) {
    const signalsExt = computeSignalsExt(errors);
    if (!signalsExt) continue;
    
    // Get document
    const doc = await getDocumentByAgentUri(agentUri);
    
    // Check for key mismatch - auto quarantine
    if (signalsExt.key_mismatch_rate > 0) {
      await createQuarantine(
        agentUri,
        doc?.id,
        'key_mismatch',
        `Key mismatch detected in ${signalsExt.key_mismatch_rate * 100}% of errors`
      );
      
      // Set trust_score to 0
      if (doc?.id) {
        await pool.query(
          'UPDATE documents SET trust_score = 0, updated_at = NOW() WHERE id = $1',
          [doc.id]
        );
      }
    }
    
    // Update document with signals_ext
    if (doc?.id) {
      await pool.query(`
        UPDATE documents SET
          type_data = type_data || $2,
          updated_at = NOW()
        WHERE id = $1
      `, [doc.id, JSON.stringify({ signals_ext: signalsExt })]);
      
      bugSignalsUpdatedTotal.inc();
      
      // Publish signals.updated event
      await publishSignalsUpdated(agentUri, doc.id, {
        health: doc.health || 'unknown',
        trust_score: signalsExt.key_mismatch_rate > 0 ? 0 : undefined,
      }, uuidv7(), signalsExt);
    }
  }
  
  const latency = Date.now() - startTime;
  bugIngestLatencyMs.observe(latency);
  
  console.log(`[signals-collector] Bug poll completed in ${latency}ms, updated ${bugSignalsUpdatedTotal._metrics?.values?.length || 0} signals`);
}

// ============================================
// NATS
// ============================================

let nc = null;
let js = null;
const jc = JSONCodec();

async function connectNats() {
  try {
    nc = await connect({ servers: config.natsUrl });
    console.log(`[signals-collector] Connected to NATS at ${config.natsUrl}`);
    
    js = nc.jetstream();
    
    // Ensure SIGNALS stream exists
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info('SIGNALS');
    } catch (err) {
      await jsm.streams.add({
        name: 'SIGNALS',
        subjects: ['signals.updated', 'signals.health.changed'],
        retention: 'limits',
        max_age: 30 * 24 * 60 * 60 * 1000000000, // 30 days
        storage: 'file',
      });
      console.log('[signals-collector] Created SIGNALS stream');
    }
  } catch (err) {
    console.error('[signals-collector] NATS connection failed:', err);
    throw err;
  }
}

async function publishSignalsUpdated(agentUri, docId, signals, traceId, signalsExt = null) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: {
      doc_id: docId,
      agent_uri: agentUri,
      signals,
      signals_ext: signalsExt,
      collected_at: new Date().toISOString(),
    },
  };
  
  try {
    await js.publish('signals.updated', jc.encode(event));
  } catch (err) {
    console.error('[signals-collector] Failed to publish signals.updated:', err.message);
  }
}

// ============================================
// Event Processing
// ============================================

async function processProbeCompleted(msg) {
  try {
    const event = jc.decode(msg.data);
    const probe = event.payload;
    const { agent_uri, success, latency_ms, health, key_verified } = probe;
    
    console.log(`[signals-collector] Processing probe for ${agent_uri}: success=${success}, health=${health}`);
    
    // Update history
    if (latency_ms) {
      updateLatencyHistory(agent_uri, latency_ms);
    }
    updateProbeHistory(agent_uri, success);
    
    // Calculate signals
    const signals = {
      health: health || (success ? 'healthy' : 'unhealthy'),
      latency_p95: calculateP95(agent_uri),
      error_rate_24h: calculateErrorRate(agent_uri),
      trust_score: key_verified === false ? 0.0 : 1.0,
      popularity_score: 0.0, // Placeholder for future
    };
    
    // Get document ID
    const docId = await getDocumentId(agent_uri);
    
    // Upsert signals
    await upsertSignals(agent_uri, docId, signals);
    
    // Auto-quarantine if key_verified is false
    if (key_verified === false) {
      await createQuarantine(agent_uri, docId, 'key_mismatch', 'Key verification failed during probe');
    }
    
    // Publish event
    await publishSignalsUpdated(agent_uri, docId, signals, event.trace_id);
    
    signalsProcessedTotal.inc({ health: signals.health });
    
    msg.ack();
    
  } catch (err) {
    console.error('[signals-collector] Error processing probe:', err);
    signalsErrorsTotal.inc();
    msg.nak(5000);
  }
}

async function startSubscription() {
  try {
    const jsm = await nc.jetstreamManager();
    
    // Ensure PROBING stream exists first
    try {
      await jsm.streams.info('PROBING');
    } catch (err) {
      await jsm.streams.add({
        name: 'PROBING',
        subjects: ['agent.probe.requested', 'agent.probe.completed', 'mcp.probe.requested', 'mcp.probe.completed'],
        retention: 'limits',
        max_age: 24 * 60 * 60 * 1000000000,
        storage: 'file',
      });
    }
    
    // Create durable consumer for agent.probe.completed
    const consumerName = 'signals-collector-probe';
    try {
      await jsm.consumers.info('PROBING', consumerName);
    } catch (err) {
      await jsm.consumers.add('PROBING', {
        durable_name: consumerName,
        filter_subject: 'agent.probe.completed',
        ack_policy: 'explicit',
        max_deliver: 5,
        ack_wait: 30 * 1000000000,
      });
      console.log(`[signals-collector] Created consumer ${consumerName}`);
    }
    
    // Subscribe to consumer
    const consumer = await js.consumers.get('PROBING', consumerName);
    const messages = await consumer.consume();
    
    console.log('[signals-collector] Subscribed to agent.probe.completed');
    
    (async () => {
      for await (const msg of messages) {
        await processProbeCompleted(msg);
      }
    })();
    
  } catch (err) {
    console.error('[signals-collector] Subscription failed:', err);
    setTimeout(startSubscription, 5000);
  }
}

// Start bug polling loop
function startBugPolling() {
  if (!config.bugServer.enabled) {
    console.log('[signals-collector] Bug server polling disabled (BUG_SERVER_ENABLED=0)');
    return;
  }
  
  console.log(`[signals-collector] Starting bug server polling every ${config.bugServer.pollIntervalSec}s`);
  
  // Initial poll
  setTimeout(processBugSignals, 5000);
  
  // Periodic polling
  setInterval(processBugSignals, config.bugServer.pollIntervalSec * 1000);
}

// ============================================
// HTTP Server
// ============================================

const app = express();
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: config.serviceName,
    version: config.serviceVersion,
    bug_server_enabled: config.bugServer.enabled,
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    const natsOk = nc && !nc.isClosed();
    if (!natsOk) {
      return res.status(503).json({ status: 'not_ready', reason: 'nats_disconnected' });
    }
    res.json({ status: 'ready' });
  } catch (err) {
    res.status(503).json({ status: 'not_ready', reason: err.message });
  }
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', registry.contentType);
  res.send(await registry.metrics());
});

// Get signals for an agent
app.get('/signals/:agentUri', async (req, res) => {
  try {
    const agentUri = decodeURIComponent(req.params.agentUri);
    const result = await pool.query(
      'SELECT * FROM signals WHERE agent_uri = $1 ORDER BY collected_at DESC LIMIT 10',
      [agentUri]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Trigger manual bug poll (for testing)
app.post('/poll/bug', async (req, res) => {
  try {
    await processBugSignals();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Main
// ============================================

async function main() {
  console.log(`[${config.serviceName}] Starting v${config.serviceVersion}...`);
  
  // Connect to NATS
  await connectNats();
  
  // Test Postgres connection
  try {
    await pool.query('SELECT 1');
    console.log('[signals-collector] Connected to Postgres');
  } catch (err) {
    console.error('[signals-collector] Postgres connection failed:', err);
    throw err;
  }
  
  // Start HTTP server
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[${config.serviceName}] HTTP server listening on :${config.port}`);
  });
  
  // Start event subscription
  setTimeout(startSubscription, 2000);
  
  // Start bug polling (Phase 7)
  startBugPolling();
}

main().catch(err => {
  console.error('[signals-collector] Fatal error:', err);
  process.exit(1);
});
