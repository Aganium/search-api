/**
 * Normalizer Service
 * 
 * Subscribes to dns.agent.discovered events, transforms them to
 * canonical Document format, upserts to Postgres, and publishes
 * doc.normalized events.
 */

import express from 'express';
import pg from 'pg';
import { connect, JSONCodec } from 'nats';
import { Registry, Counter, collectDefaultMetrics } from 'prom-client';
import { v7 as uuidv7 } from 'uuid';
import { createHash } from 'crypto';

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'normalizer',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8084'),
  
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

const docsNormalizedTotal = new Counter({
  name: 'docs_normalized_total',
  help: 'Total documents normalized',
  labelNames: ['type'],
  registers: [registry],
});

const docsNormalizeErrorsTotal = new Counter({
  name: 'docs_normalize_errors_total',
  help: 'Total normalization errors',
  labelNames: ['error_type'],
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

function generateDocId(agentUri) {
  // Create stable document ID from agent URI
  const hash = createHash('sha256').update(agentUri).digest('hex').substring(0, 24);
  return `doc_${hash}`;
}

async function upsertDocument(doc) {
  const query = `
    INSERT INTO documents (
      id, type, name, description, tags, source, urls,
      health, trust_score, popularity_score, type_data,
      created_at, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      description = EXCLUDED.description,
      tags = EXCLUDED.tags,
      source = EXCLUDED.source,
      urls = EXCLUDED.urls,
      type_data = EXCLUDED.type_data,
      updated_at = NOW()
    RETURNING id
  `;
  
  // Note: id is now a string (doc_<hash>) but Postgres expects UUID
  // We need to use the generated ID format that matches our schema
  const docId = uuidv7(); // Use UUIDv7 for actual storage
  
  const result = await pool.query(query, [
    docId,
    doc.type,
    doc.name,
    doc.description,
    doc.tags,
    doc.source,
    doc.urls,
    doc.signals?.health || 'unknown',
    doc.signals?.trust_score || 0.5,
    doc.signals?.popularity_score || 0.0,
    JSON.stringify(doc.type_data),
  ]);
  
  return { id: docId, doc_id: doc.id };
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
    console.log(`[normalizer] Connected to NATS at ${config.natsUrl}`);
    
    js = nc.jetstream();
    
    // Ensure PROCESSING stream exists
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info('PROCESSING');
      console.log('[normalizer] PROCESSING stream exists');
    } catch (err) {
      await jsm.streams.add({
        name: 'PROCESSING',
        subjects: ['doc.normalized', 'doc.index.requested', 'doc.indexed', 'doc.index.failed'],
        retention: 'limits',
        max_age: 7 * 24 * 60 * 60 * 1000000000,
        storage: 'file',
      });
      console.log('[normalizer] Created PROCESSING stream');
    }
  } catch (err) {
    console.error('[normalizer] NATS connection failed:', err);
    throw err;
  }
}

async function publishDocNormalized(document, action, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: {
      document,
      action,
    },
  };
  
  await js.publish('doc.normalized', jc.encode(event));
  console.log(`[normalizer] Published doc.normalized for ${document.id}`);
}

// ============================================
// Event Processing
// ============================================

function normalizeAgentDiscovered(payload) {
  const { agent_uri, dns_record, endpoint, public_key } = payload;
  
  // Extract agent name from URI
  const agentName = agent_uri.replace('agent://', '');
  
  // Extract capabilities from dns_record if available
  const capabilities = dns_record?.raw?.capabilities || [];
  const tags = capabilities.length > 0 ? capabilities : ['agent'];
  
  // Build canonical document
  const document = {
    id: generateDocId(agent_uri),
    type: 'agent',
    name: agentName,
    description: `Agent ${agentName} available via A2A protocol`,
    tags: tags,
    source: 'dns-crawler',
    urls: endpoint ? [endpoint] : [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    signals: {
      health: 'unknown',
      latency_p95: null,
      error_rate_24h: null,
      trust_score: 0.5,
      popularity_score: 0.0,
    },
    type_data: {
      agent_uri: agent_uri,
      endpoint: endpoint,
      public_key: public_key,
      protocol_versions: ['1.0'],
      capabilities: capabilities,
      methods: [],
    },
  };
  
  return document;
}

function normalizeMcpDiscovered(payload) {
  const { mcp_endpoint, name, description, tags, auth_mode, tools, source_url } = payload;
  
  return {
    id: generateDocId(mcp_endpoint),
    type: 'mcp_server',
    name: name || 'Unknown MCP Server',
    description: description || `MCP server at ${mcp_endpoint}`,
    tags: tags || ['mcp'],
    source: 'mcp-crawler',
    urls: [mcp_endpoint, source_url].filter(Boolean),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    signals: {
      health: payload.success ? 'healthy' : 'unknown',
      latency_p95: null,
      error_rate_24h: null,
      trust_score: 0.5,
      popularity_score: 0.0,
    },
    type_data: {
      mcp_endpoint: mcp_endpoint,
      auth_mode: auth_mode || 'none',
      capabilities: [],
      mcp_version: '1.0',
      tools: tools || [],
    },
  };
}

function normalizeResourceDiscovered(payload) {
  const { resource_type, source_url, name, description, tags, data } = payload;
  
  const document = {
    id: generateDocId(source_url),
    type: resource_type,
    name: name || 'Unknown Resource',
    description: description || '',
    tags: tags || [resource_type],
    source: 'resource-crawler',
    urls: [source_url].filter(Boolean),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    signals: {
      health: payload.success ? 'healthy' : 'unknown',
      latency_p95: null,
      error_rate_24h: null,
      trust_score: 0.5,
      popularity_score: 0.0,
    },
    type_data: data || {},
  };
  
  // Add type-specific enrichments
  switch (resource_type) {
    case 'api_spec':
      document.type_data.spec_format = data?.spec_format || 'openapi';
      document.type_data.spec_version = data?.spec_version || 'unknown';
      document.type_data.base_url = data?.base_url || '';
      document.type_data.endpoints_count = data?.endpoints_count || 0;
      document.type_data.auth_methods = data?.auth_methods || [];
      break;
      
    case 'repo':
      document.type_data.repo_url = data?.repo_url || source_url;
      document.type_data.stars = data?.stars || 0;
      document.type_data.forks = data?.forks || 0;
      document.type_data.language = data?.language || 'Unknown';
      document.type_data.last_commit = data?.last_commit || null;
      // Use stars for popularity
      document.signals.popularity_score = Math.min(data?.stars || 0, 100000) / 100000;
      break;
      
    case 'prompt_pack':
      document.type_data.prompt_count = data?.prompt_count || 0;
      document.type_data.categories = data?.categories || [];
      document.type_data.model_compatibility = data?.model_compatibility || [];
      break;
      
    case 'workflow':
      document.type_data.workflow_type = data?.workflow_type || 'custom';
      document.type_data.steps_count = data?.steps_count || 0;
      document.type_data.integrations = data?.integrations || [];
      break;
  }
  
  return document;
}

async function processAgentDiscovered(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const { payload } = event;
    
    console.log(`[normalizer] Processing dns.agent.discovered: ${payload.agent_uri}`);
    
    // Normalize to canonical document
    const document = normalizeAgentDiscovered(payload);
    
    // Upsert to Postgres
    const result = await upsertDocument(document);
    document.id = result.id; // Use actual UUID
    
    // Publish normalized event
    await publishDocNormalized(document, 'upsert', event.trace_id || traceId);
    
    docsNormalizedTotal.inc({ type: 'agent' });
    
    // Acknowledge message
    msg.ack();
    
  } catch (err) {
    console.error('[normalizer] Error processing event:', err);
    docsNormalizeErrorsTotal.inc({ error_type: err.name || 'unknown' });
    
    // NAK with delay for retry
    msg.nak(5000);
  }
}

async function processMcpDiscovered(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const { payload } = event;
    
    console.log(`[normalizer] Processing mcp.discovered: ${payload.mcp_endpoint}`);
    
    const document = normalizeMcpDiscovered(payload);
    const result = await upsertDocument(document);
    document.id = result.id;
    
    await publishDocNormalized(document, 'upsert', event.trace_id || traceId);
    
    docsNormalizedTotal.inc({ type: 'mcp_server' });
    msg.ack();
    
  } catch (err) {
    console.error('[normalizer] Error processing mcp.discovered:', err);
    docsNormalizeErrorsTotal.inc({ error_type: err.name || 'unknown' });
    msg.nak(5000);
  }
}

async function processResourceDiscovered(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const { payload } = event;
    
    console.log(`[normalizer] Processing resource.discovered: ${payload.source_url} (${payload.resource_type})`);
    
    const document = normalizeResourceDiscovered(payload);
    const result = await upsertDocument(document);
    document.id = result.id;
    
    await publishDocNormalized(document, 'upsert', event.trace_id || traceId);
    
    docsNormalizedTotal.inc({ type: payload.resource_type });
    msg.ack();
    
  } catch (err) {
    console.error('[normalizer] Error processing resource.discovered:', err);
    docsNormalizeErrorsTotal.inc({ error_type: err.name || 'unknown' });
    msg.nak(5000);
  }
}

// ============================================
// Probe/Signals Event Processing
// ============================================

async function processProbeCompleted(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const probe = event.payload;
    const { agent_uri, agent_card, key_verified, health, latency_ms } = probe;
    
    console.log(`[normalizer] Processing probe completed for ${agent_uri}`);
    
    // Find existing document
    const result = await pool.query(
      `SELECT id, type_data FROM documents WHERE type_data->>'agent_uri' = $1`,
      [agent_uri]
    );
    
    if (result.rows.length === 0) {
      console.log(`[normalizer] No document found for ${agent_uri}, skipping update`);
      msg.ack();
      return;
    }
    
    const doc = result.rows[0];
    const existingTypeData = doc.type_data || {};
    
    // Merge agent_card data if available
    let updatedTypeData = { ...existingTypeData };
    let updatedTags = existingTypeData.capabilities || [];
    
    if (agent_card) {
      updatedTypeData = {
        ...existingTypeData,
        capabilities: agent_card.capabilities || existingTypeData.capabilities || [],
        methods: agent_card.methods || existingTypeData.methods || [],
        protocol_versions: agent_card.protocol_versions || existingTypeData.protocol_versions || ['1.0'],
        name: agent_card.name || existingTypeData.name,
        version: agent_card.version || existingTypeData.version,
      };
      
      // Merge tags from capabilities
      if (agent_card.capabilities) {
        updatedTags = [...new Set([...updatedTags, ...agent_card.capabilities])];
      }
      if (agent_card.tags) {
        updatedTags = [...new Set([...updatedTags, ...agent_card.tags])];
      }
    }
    
    // Update document
    const updateQuery = `
      UPDATE documents SET
        type_data = $2,
        tags = $3,
        health = $4,
        trust_score = $5,
        latency_p95 = $6,
        updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `;
    
    const healthStatus = health || (probe.success ? 'healthy' : 'unhealthy');
    const trustScore = key_verified === false ? 0.0 : 1.0;
    
    await pool.query(updateQuery, [
      doc.id,
      JSON.stringify(updatedTypeData),
      updatedTags,
      healthStatus,
      trustScore,
      latency_ms || null,
    ]);
    
    // Build updated document for reindex
    const updatedDoc = {
      id: doc.id,
      type: 'agent',
      name: updatedTypeData.name || agent_uri.replace('agent://', ''),
      description: agent_card?.description || `Agent ${agent_uri.replace('agent://', '')} available via A2A protocol`,
      tags: updatedTags,
      source: 'dns-crawler',
      urls: existingTypeData.endpoint ? [existingTypeData.endpoint] : [],
      updated_at: new Date().toISOString(),
      signals: {
        health: healthStatus,
        latency_p95: latency_ms || null,
        trust_score: trustScore,
        error_rate_24h: null,
        popularity_score: 0,
      },
      type_data: updatedTypeData,
    };
    
    // Publish for reindex
    await publishDocNormalized(updatedDoc, 'upsert', event.trace_id || traceId);
    
    docsNormalizedTotal.inc({ type: 'agent' });
    
    msg.ack();
    
  } catch (err) {
    console.error('[normalizer] Error processing probe completed:', err);
    docsNormalizeErrorsTotal.inc({ error_type: err.name || 'unknown' });
    msg.nak(5000);
  }
}

async function processSignalsUpdated(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const { doc_id, agent_uri, signals } = event.payload;
    
    console.log(`[normalizer] Processing signals updated for ${agent_uri || doc_id}`);
    
    // Find document
    let docId = doc_id;
    if (!docId && agent_uri) {
      const result = await pool.query(
        `SELECT id FROM documents WHERE type_data->>'agent_uri' = $1`,
        [agent_uri]
      );
      if (result.rows.length > 0) {
        docId = result.rows[0].id;
      }
    }
    
    if (!docId) {
      console.log(`[normalizer] No document found for signals update, skipping`);
      msg.ack();
      return;
    }
    
    // Update signals in document
    await pool.query(`
      UPDATE documents SET
        health = $2,
        latency_p95 = $3,
        error_rate_24h = $4,
        trust_score = $5,
        popularity_score = $6,
        updated_at = NOW()
      WHERE id = $1
    `, [
      docId,
      signals.health,
      signals.latency_p95,
      signals.error_rate_24h,
      signals.trust_score,
      signals.popularity_score || 0,
    ]);
    
    // Trigger reindex
    const indexRequestEvent = {
      event_id: uuidv7(),
      timestamp: new Date().toISOString(),
      source_service: config.serviceName,
      trace_id: event.trace_id || traceId,
      version: '1.0.0',
      payload: { doc_id: docId },
    };
    
    await js.publish('doc.index.requested', jc.encode(indexRequestEvent));
    
    msg.ack();
    
  } catch (err) {
    console.error('[normalizer] Error processing signals updated:', err);
    msg.nak(5000);
  }
}

async function startSubscription() {
  try {
    const jsm = await nc.jetstreamManager();
    
    // =====================================
    // Consumer 1: dns.agent.discovered
    // =====================================
    const consumerName = 'normalizer-dns-agent';
    try {
      await jsm.consumers.info('DISCOVERY', consumerName);
    } catch (err) {
      await jsm.consumers.add('DISCOVERY', {
        durable_name: consumerName,
        filter_subject: 'dns.agent.discovered',
        ack_policy: 'explicit',
        max_deliver: 5,
        ack_wait: 30 * 1000000000,
      });
      console.log(`[normalizer] Created consumer ${consumerName}`);
    }
    
    const consumer1 = await js.consumers.get('DISCOVERY', consumerName);
    const messages1 = await consumer1.consume();
    
    console.log('[normalizer] Subscribed to dns.agent.discovered');
    
    (async () => {
      for await (const msg of messages1) {
        await processAgentDiscovered(msg);
      }
    })();
    
    // =====================================
    // Consumer 2: mcp.discovered
    // =====================================
    const mcpConsumerName = 'normalizer-mcp-discovered';
    try {
      await jsm.consumers.info('DISCOVERY', mcpConsumerName);
    } catch (err) {
      await jsm.consumers.add('DISCOVERY', {
        durable_name: mcpConsumerName,
        filter_subject: 'mcp.discovered',
        ack_policy: 'explicit',
        max_deliver: 5,
        ack_wait: 30 * 1000000000,
      });
      console.log(`[normalizer] Created consumer ${mcpConsumerName}`);
    }
    
    const consumer2 = await js.consumers.get('DISCOVERY', mcpConsumerName);
    const messages2 = await consumer2.consume();
    
    console.log('[normalizer] Subscribed to mcp.discovered');
    
    (async () => {
      for await (const msg of messages2) {
        await processMcpDiscovered(msg);
      }
    })();
    
    // =====================================
    // Consumer 3: resource.discovered
    // =====================================
    const resourceConsumerName = 'normalizer-resource-discovered';
    try {
      await jsm.consumers.info('DISCOVERY', resourceConsumerName);
    } catch (err) {
      await jsm.consumers.add('DISCOVERY', {
        durable_name: resourceConsumerName,
        filter_subject: 'resource.discovered',
        ack_policy: 'explicit',
        max_deliver: 5,
        ack_wait: 30 * 1000000000,
      });
      console.log(`[normalizer] Created consumer ${resourceConsumerName}`);
    }
    
    const consumer3 = await js.consumers.get('DISCOVERY', resourceConsumerName);
    const messages3 = await consumer3.consume();
    
    console.log('[normalizer] Subscribed to resource.discovered');
    
    (async () => {
      for await (const msg of messages3) {
        await processResourceDiscovered(msg);
      }
    })();
    
    // =====================================
    // Consumer 4: agent.probe.completed
    // =====================================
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
    
    const probeConsumerName = 'normalizer-probe-completed';
    try {
      await jsm.consumers.info('PROBING', probeConsumerName);
    } catch (err) {
      await jsm.consumers.add('PROBING', {
        durable_name: probeConsumerName,
        filter_subject: 'agent.probe.completed',
        ack_policy: 'explicit',
        max_deliver: 5,
        ack_wait: 30 * 1000000000,
      });
      console.log(`[normalizer] Created consumer ${probeConsumerName}`);
    }
    
    const consumer4 = await js.consumers.get('PROBING', probeConsumerName);
    const messages4 = await consumer4.consume();
    
    console.log('[normalizer] Subscribed to agent.probe.completed');
    
    (async () => {
      for await (const msg of messages4) {
        await processProbeCompleted(msg);
      }
    })();
    
    // =====================================
    // Consumer 5: signals.updated
    // =====================================
    try {
      await jsm.streams.info('SIGNALS');
    } catch (err) {
      await jsm.streams.add({
        name: 'SIGNALS',
        subjects: ['signals.updated', 'signals.health.changed'],
        retention: 'limits',
        max_age: 30 * 24 * 60 * 60 * 1000000000,
        storage: 'file',
      });
    }
    
    const signalsConsumerName = 'normalizer-signals-updated';
    try {
      await jsm.consumers.info('SIGNALS', signalsConsumerName);
    } catch (err) {
      await jsm.consumers.add('SIGNALS', {
        durable_name: signalsConsumerName,
        filter_subject: 'signals.updated',
        ack_policy: 'explicit',
        max_deliver: 5,
        ack_wait: 30 * 1000000000,
      });
      console.log(`[normalizer] Created consumer ${signalsConsumerName}`);
    }
    
    const consumer5 = await js.consumers.get('SIGNALS', signalsConsumerName);
    const messages5 = await consumer5.consume();
    
    console.log('[normalizer] Subscribed to signals.updated');
    
    (async () => {
      for await (const msg of messages5) {
        await processSignalsUpdated(msg);
      }
    })();
    
  } catch (err) {
    console.error('[normalizer] Subscription failed:', err);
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
    console.log('[normalizer] Connected to Postgres');
  } catch (err) {
    console.error('[normalizer] Postgres connection failed:', err);
    throw err;
  }
  
  // Start HTTP server
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[${config.serviceName}] HTTP server listening on :${config.port}`);
  });
  
  // Start event subscription
  setTimeout(startSubscription, 2000); // Wait for streams to be ready
}

main().catch(err => {
  console.error('[normalizer] Fatal error:', err);
  process.exit(1);
});
