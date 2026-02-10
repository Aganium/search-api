/**
 * Agent Prober Service
 * 
 * Probes agent endpoints to extract:
 * - capabilities/skills
 * - methods + schemas
 * - health + latency
 * - trust verification (public key matches DNS)
 * 
 * Safety limits:
 * - Max concurrent probes: 20
 * - Per probe timeout: 10s handshake, 30s total
 * - Max response payload: 256KB
 * - Retries: 1 (network/timeout only)
 */

import express from 'express';
import pg from 'pg';
import { connect, JSONCodec } from 'nats';
import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';
import { v7 as uuidv7 } from 'uuid';
import pLimit from 'p-limit';

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'agent-prober',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8083'),
  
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
  
  // Probing limits
  maxConcurrentProbes: parseInt(process.env.MAX_CONCURRENT_PROBES || '20'),
  handshakeTimeoutMs: parseInt(process.env.HANDSHAKE_TIMEOUT_MS || '10000'),
  requestTimeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '30000'),
  maxResponseBytes: parseInt(process.env.MAX_RESPONSE_BYTES || '262144'), // 256KB
  maxRetries: parseInt(process.env.MAX_RETRIES || '1'),
  
  // Dev mode (skip mTLS verification)
  devMode: process.env.DEV_MODE !== 'false',
};

// Concurrency limiter
const probeLimit = pLimit(config.maxConcurrentProbes);

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const probesRequestedTotal = new Counter({
  name: 'probes_requested_total',
  help: 'Total probe requests',
  registers: [registry],
});

const probesSuccessTotal = new Counter({
  name: 'probes_success_total',
  help: 'Total successful probes',
  registers: [registry],
});

const probesFailTotal = new Counter({
  name: 'probes_fail_total',
  help: 'Total failed probes',
  labelNames: ['error_code'],
  registers: [registry],
});

const probeLatencyMs = new Histogram({
  name: 'probe_latency_ms',
  help: 'Probe latency in milliseconds',
  buckets: [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000],
  registers: [registry],
});

const keyMismatchTotal = new Counter({
  name: 'key_mismatch_total',
  help: 'Total key mismatches detected',
  registers: [registry],
});

const activeProbes = new Gauge({
  name: 'active_probes',
  help: 'Number of currently active probes',
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

async function getAgentRaw(agentUri) {
  const result = await pool.query(
    'SELECT * FROM agents_raw WHERE agent_uri = $1',
    [agentUri]
  );
  return result.rows[0];
}

async function updateAgentProbeData(agentUri, probeData, success, error) {
  await pool.query(`
    UPDATE agents_raw SET
      probe_data = $2,
      probe_success = $3,
      probe_error = $4,
      probed_at = NOW(),
      updated_at = NOW()
    WHERE agent_uri = $1
  `, [agentUri, JSON.stringify(probeData), success, error]);
}

async function addQuarantine(agentUri, reason, details) {
  await pool.query(`
    INSERT INTO quarantines (agent_uri, reason, details, quarantined_by)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (agent_uri) DO UPDATE SET
      reason = EXCLUDED.reason,
      details = EXCLUDED.details,
      quarantined_at = NOW()
  `, [agentUri, reason, details, config.serviceName]);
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
    console.log(`[agent-prober] Connected to NATS at ${config.natsUrl}`);
    
    js = nc.jetstream();
    
    // Ensure PROBING stream exists
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info('PROBING');
    } catch (err) {
      await jsm.streams.add({
        name: 'PROBING',
        subjects: ['agent.probe.requested', 'agent.probe.completed', 'mcp.probe.requested', 'mcp.probe.completed'],
        retention: 'limits',
        max_age: 24 * 60 * 60 * 1000000000, // 24 hours
        storage: 'file',
      });
      console.log('[agent-prober] Created PROBING stream');
    }
  } catch (err) {
    console.error('[agent-prober] NATS connection failed:', err);
    throw err;
  }
}

async function publishProbeCompleted(result, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: result,
  };
  
  await js.publish('agent.probe.completed', jc.encode(event));
}

// ============================================
// Agent Probing
// ============================================

async function fetchWithTimeout(url, options = {}, timeoutMs = config.requestTimeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(timeout);
    return response;
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

async function probeAgentEndpoint(endpoint, expectedPublicKey) {
  const startTime = Date.now();
  const result = {
    success: false,
    latency_ms: 0,
    health: 'unknown',
    agent_card: null,
    key_verified: false,
    error_code: null,
    error_message: null,
    probed_at: new Date().toISOString(),
  };
  
  try {
    // Normalize endpoint URL
    let baseUrl = endpoint;
    if (!baseUrl.startsWith('http')) {
      baseUrl = `https://${baseUrl}`;
    }
    baseUrl = baseUrl.replace(/\/$/, '');
    
    // Try multiple agent card endpoints
    const cardEndpoints = [
      `${baseUrl}/.well-known/agent.json`,
      `${baseUrl}/agent/card`,
      `${baseUrl}/a2a/card`,
    ];
    
    let agentCard = null;
    let cardResponse = null;
    
    for (const cardUrl of cardEndpoints) {
      try {
        console.log(`[agent-prober] Trying ${cardUrl}...`);
        cardResponse = await fetchWithTimeout(cardUrl, {
          headers: { 'Accept': 'application/json' },
        }, config.handshakeTimeoutMs);
        
        if (cardResponse.ok) {
          const text = await cardResponse.text();
          if (text.length > config.maxResponseBytes) {
            throw new Error('Response too large');
          }
          agentCard = JSON.parse(text);
          break;
        }
      } catch (err) {
        // Try next endpoint
        console.log(`[agent-prober] ${cardUrl} failed: ${err.message}`);
      }
    }
    
    if (!agentCard) {
      // Try handshake endpoint as fallback
      try {
        const handshakeUrl = `${baseUrl}/a2a/handshake`;
        console.log(`[agent-prober] Trying handshake at ${handshakeUrl}...`);
        const hsResponse = await fetchWithTimeout(handshakeUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify({ client: 'agenium-search', version: '0.1.0' }),
        }, config.handshakeTimeoutMs);
        
        if (hsResponse.ok) {
          const hsData = await hsResponse.json();
          agentCard = {
            name: hsData.agent_uri?.replace('agent://', '') || 'unknown',
            public_key: hsData.public_key,
            capabilities: hsData.capabilities || [],
            protocol_versions: [hsData.protocol_version || '1.0'],
          };
        }
      } catch (err) {
        console.log(`[agent-prober] Handshake failed: ${err.message}`);
      }
    }
    
    // Calculate latency
    result.latency_ms = Date.now() - startTime;
    
    if (agentCard) {
      result.success = true;
      result.agent_card = agentCard;
      result.health = 'healthy';
      
      // Verify public key
      if (expectedPublicKey && agentCard.public_key) {
        result.key_verified = agentCard.public_key === expectedPublicKey;
        if (!result.key_verified) {
          console.log(`[agent-prober] KEY MISMATCH: expected ${expectedPublicKey}, got ${agentCard.public_key}`);
          keyMismatchTotal.inc();
        }
      } else if (!agentCard.public_key) {
        // No key in response - can't verify but not a mismatch
        result.key_verified = true; // Assume trust in dev mode
        console.log('[agent-prober] No public_key in agent card, assuming trust');
      } else {
        result.key_verified = true;
      }
    } else {
      // Agent reachable but no card available
      result.success = false;
      result.error_code = 'NO_AGENT_CARD';
      result.error_message = 'Agent endpoint reachable but no agent card found';
      result.health = 'degraded';
    }
    
  } catch (err) {
    result.latency_ms = Date.now() - startTime;
    result.success = false;
    result.health = 'unhealthy';
    
    if (err.name === 'AbortError') {
      result.error_code = 'TIMEOUT';
      result.error_message = 'Request timed out';
    } else if (err.code === 'ECONNREFUSED') {
      result.error_code = 'CONNECTION_REFUSED';
      result.error_message = 'Connection refused';
    } else if (err.code === 'ENOTFOUND') {
      result.error_code = 'DNS_ERROR';
      result.error_message = 'DNS resolution failed';
    } else if (err.message?.includes('certificate')) {
      result.error_code = 'TLS_ERROR';
      result.error_message = err.message;
    } else {
      result.error_code = 'PROBE_ERROR';
      result.error_message = err.message;
    }
  }
  
  return result;
}

async function probeAgent(agentUri, endpoint, publicKey, traceId, retryCount = 0) {
  probesRequestedTotal.inc();
  activeProbes.inc();
  
  try {
    console.log(`[agent-prober] Probing ${agentUri} at ${endpoint}...`);
    
    const result = await probeAgentEndpoint(endpoint, publicKey);
    result.agent_uri = agentUri;
    
    // Record metrics
    probeLatencyMs.observe(result.latency_ms);
    
    if (result.success) {
      probesSuccessTotal.inc();
    } else {
      probesFailTotal.inc({ error_code: result.error_code || 'UNKNOWN' });
      
      // Retry on network errors
      if (retryCount < config.maxRetries && 
          ['TIMEOUT', 'CONNECTION_REFUSED', 'DNS_ERROR'].includes(result.error_code)) {
        console.log(`[agent-prober] Retrying ${agentUri} (attempt ${retryCount + 2})...`);
        activeProbes.dec();
        return probeAgent(agentUri, endpoint, publicKey, traceId, retryCount + 1);
      }
    }
    
    // Update agents_raw
    await updateAgentProbeData(
      agentUri,
      result.agent_card || {},
      result.success,
      result.error_message
    );
    
    // Handle key mismatch - suggest quarantine
    if (result.success && !result.key_verified) {
      console.log(`[agent-prober] QUARANTINE SUGGESTED: ${agentUri} - key mismatch`);
      await addQuarantine(agentUri, 'key_mismatch', `DNS key: ${publicKey}, Agent key: ${result.agent_card?.public_key}`);
    }
    
    // Publish probe completed event
    await publishProbeCompleted(result, traceId);
    
    console.log(`[agent-prober] Probe completed for ${agentUri}: success=${result.success}, health=${result.health}, latency=${result.latency_ms}ms`);
    
    return result;
    
  } finally {
    activeProbes.dec();
  }
}

// ============================================
// Event Processing
// ============================================

async function processAgentDiscovered(msg) {
  try {
    const event = jc.decode(msg.data);
    const { agent_uri, endpoint, public_key } = event.payload;
    
    if (!endpoint) {
      console.log(`[agent-prober] Skipping ${agent_uri} - no endpoint`);
      msg.ack();
      return;
    }
    
    // Use concurrency limiter
    await probeLimit(() => 
      probeAgent(agent_uri, endpoint, public_key, event.trace_id)
    );
    
    msg.ack();
    
  } catch (err) {
    console.error('[agent-prober] Error processing event:', err);
    msg.nak(5000);
  }
}

async function startSubscription() {
  try {
    const jsm = await nc.jetstreamManager();
    
    // Create durable consumer for dns.agent.discovered
    const consumerName = 'agent-prober-dns';
    try {
      await jsm.consumers.info('DISCOVERY', consumerName);
    } catch (err) {
      await jsm.consumers.add('DISCOVERY', {
        durable_name: consumerName,
        filter_subject: 'dns.agent.discovered',
        ack_policy: 'explicit',
        max_deliver: 3,
        ack_wait: 60 * 1000000000, // 60 seconds
      });
      console.log(`[agent-prober] Created consumer ${consumerName}`);
    }
    
    // Subscribe to consumer
    const consumer = await js.consumers.get('DISCOVERY', consumerName);
    const messages = await consumer.consume();
    
    console.log('[agent-prober] Subscribed to dns.agent.discovered');
    
    (async () => {
      for await (const msg of messages) {
        await processAgentDiscovered(msg);
      }
    })();
    
  } catch (err) {
    console.error('[agent-prober] Subscription failed:', err);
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

// Manual probe endpoint
app.post('/probe', async (req, res) => {
  try {
    const { agent_uri, endpoint, public_key } = req.body;
    if (!agent_uri || !endpoint) {
      return res.status(400).json({ error: 'agent_uri and endpoint required' });
    }
    
    const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
    const result = await probeLimit(() =>
      probeAgent(agent_uri, endpoint, public_key, traceId)
    );
    
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Probe all known agents
app.post('/probe-all', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT agent_uri, endpoint, public_key FROM agents_raw WHERE endpoint IS NOT NULL'
    );
    
    const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
    const results = await Promise.all(
      result.rows.map(row =>
        probeLimit(() => probeAgent(row.agent_uri, row.endpoint, row.public_key, traceId))
      )
    );
    
    const summary = {
      total: results.length,
      success: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      key_mismatches: results.filter(r => r.success && !r.key_verified).length,
    };
    
    res.json({ status: 'completed', summary, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Main
// ============================================

async function main() {
  console.log(`[${config.serviceName}] Starting v${config.serviceVersion}...`);
  console.log(`[${config.serviceName}] Max concurrent probes: ${config.maxConcurrentProbes}`);
  console.log(`[${config.serviceName}] Dev mode: ${config.devMode}`);
  
  // Connect to NATS
  await connectNats();
  
  // Test Postgres connection
  try {
    await pool.query('SELECT 1');
    console.log('[agent-prober] Connected to Postgres');
  } catch (err) {
    console.error('[agent-prober] Postgres connection failed:', err);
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
  console.error('[agent-prober] Fatal error:', err);
  process.exit(1);
});
