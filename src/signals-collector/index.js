/**
 * Signals Collector Service
 * 
 * Consumes agent.probe.completed events and computes/updates signals:
 * - health (healthy/degraded/unhealthy)
 * - latency_p95 (rolling window approximation)
 * - trust_score (1.0 if key_verified, else 0)
 * - error_rate_24h (from probe failures)
 * 
 * Upserts signals table and publishes signals.updated
 */

import express from 'express';
import pg from 'pg';
import { connect, JSONCodec } from 'nats';
import { Registry, Counter, Gauge, collectDefaultMetrics } from 'prom-client';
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

async function upsertSignals(agentUri, docId, signals) {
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
    await pool.query(`
      UPDATE documents SET
        health = $2,
        latency_p95 = $3,
        error_rate_24h = $4,
        trust_score = $5,
        updated_at = NOW()
      WHERE id = $1
    `, [docId, signals.health, signals.latency_p95, signals.error_rate_24h, signals.trust_score]);
  }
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

async function publishSignalsUpdated(agentUri, docId, signals, traceId) {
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
      collected_at: new Date().toISOString(),
    },
  };
  
  await js.publish('signals.updated', jc.encode(event));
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
}

main().catch(err => {
  console.error('[signals-collector] Fatal error:', err);
  process.exit(1);
});
