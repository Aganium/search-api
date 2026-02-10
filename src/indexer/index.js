/**
 * Indexer Service
 * 
 * Subscribes to doc.normalized events, upserts documents to OpenSearch,
 * and publishes doc.indexed or doc.index.failed events.
 */

import express from 'express';
import pg from 'pg';
import { connect, JSONCodec } from 'nats';
import { Client } from '@opensearch-project/opensearch';
import { Registry, Counter, Histogram, collectDefaultMetrics } from 'prom-client';
import { v7 as uuidv7 } from 'uuid';

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'indexer',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8085'),
  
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
  
  // OpenSearch
  opensearchUrl: process.env.OPENSEARCH_URL || 'http://opensearch:9200',
  opensearchIndex: process.env.OPENSEARCH_INDEX || 'agenium_documents',
};

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const docsIndexedTotal = new Counter({
  name: 'docs_indexed_total',
  help: 'Total documents indexed successfully',
  labelNames: ['type'],
  registers: [registry],
});

const docsIndexFailedTotal = new Counter({
  name: 'docs_index_failed_total',
  help: 'Total indexing failures',
  labelNames: ['error_code'],
  registers: [registry],
});

const opensearchUpsertLatencyMs = new Histogram({
  name: 'opensearch_upsert_latency_ms',
  help: 'OpenSearch upsert latency in milliseconds',
  buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

async function updateIndexedAt(docId) {
  const query = `
    UPDATE documents SET indexed_at = NOW(), updated_at = NOW()
    WHERE id = $1
  `;
  await pool.query(query, [docId]);
}

// ============================================
// OpenSearch
// ============================================

const opensearch = new Client({
  node: config.opensearchUrl,
});

async function indexDocument(doc) {
  const startTime = Date.now();
  
  // Build OpenSearch document
  const osDoc = {
    id: doc.id,
    type: doc.type,
    name: doc.name,
    description: doc.description,
    tags: doc.tags,
    source: doc.source,
    urls: doc.urls,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    signals: doc.signals,
  };
  
  // Add type-specific fields
  if (doc.type === 'agent' && doc.type_data) {
    osDoc.agent = {
      agent_uri: doc.type_data.agent_uri,
      endpoint: doc.type_data.endpoint,
      public_key: doc.type_data.public_key,
      protocol_versions: doc.type_data.protocol_versions,
      capabilities: doc.type_data.capabilities,
      methods: doc.type_data.methods,
    };
  }
  
  // Upsert to OpenSearch
  const response = await opensearch.index({
    index: config.opensearchIndex,
    id: doc.id,
    body: osDoc,
    refresh: true, // Make immediately searchable
  });
  
  const latency = Date.now() - startTime;
  opensearchUpsertLatencyMs.observe(latency);
  
  console.log(`[indexer] Indexed document ${doc.id} in ${latency}ms (result: ${response.body.result})`);
  
  return response.body;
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
    console.log(`[indexer] Connected to NATS at ${config.natsUrl}`);
    
    js = nc.jetstream();
    
    // PROCESSING stream should already exist from normalizer
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info('PROCESSING');
      console.log('[indexer] PROCESSING stream exists');
    } catch (err) {
      await jsm.streams.add({
        name: 'PROCESSING',
        subjects: ['doc.normalized', 'doc.index.requested', 'doc.indexed', 'doc.index.failed'],
        retention: 'limits',
        max_age: 7 * 24 * 60 * 60 * 1000000000,
        storage: 'file',
      });
      console.log('[indexer] Created PROCESSING stream');
    }
  } catch (err) {
    console.error('[indexer] NATS connection failed:', err);
    throw err;
  }
}

async function publishDocIndexed(docId, docType, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: {
      doc_id: docId,
      doc_type: docType,
      indexed_at: new Date().toISOString(),
    },
  };
  
  await js.publish('doc.indexed', jc.encode(event));
}

async function publishDocIndexFailed(docId, errorCode, reason, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: {
      doc_id: docId,
      error_code: errorCode,
      reason: reason,
      failed_at: new Date().toISOString(),
    },
  };
  
  await js.publish('doc.index.failed', jc.encode(event));
}

// ============================================
// Event Processing
// ============================================

async function processDocNormalized(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const { document, action } = event.payload;
    
    console.log(`[indexer] Processing doc.normalized: ${document.id} (action: ${action})`);
    
    // Index to OpenSearch
    await indexDocument(document);
    
    // Update indexed_at in Postgres
    await updateIndexedAt(document.id);
    
    // Publish success event
    await publishDocIndexed(document.id, document.type, event.trace_id || traceId);
    
    docsIndexedTotal.inc({ type: document.type });
    
    // Acknowledge message
    msg.ack();
    
  } catch (err) {
    console.error('[indexer] Error processing event:', err);
    
    try {
      const event = jc.decode(msg.data);
      const docId = event.payload?.document?.id || 'unknown';
      
      // Publish failure event
      await publishDocIndexFailed(
        docId,
        err.name || 'INDEXING_ERROR',
        err.message,
        event.trace_id || traceId
      );
      
      docsIndexFailedTotal.inc({ error_code: err.name || 'unknown' });
    } catch (pubErr) {
      console.error('[indexer] Failed to publish failure event:', pubErr);
    }
    
    // NAK with delay for retry
    msg.nak(5000);
  }
}

// ============================================
// Index Request Processing (for reindex)
// ============================================

async function processIndexRequested(msg) {
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  
  try {
    const event = jc.decode(msg.data);
    const { doc_id } = event.payload;
    
    console.log(`[indexer] Processing index request for ${doc_id}`);
    
    // Fetch full document from Postgres
    const result = await pool.query('SELECT * FROM documents WHERE id = $1', [doc_id]);
    
    if (result.rows.length === 0) {
      console.log(`[indexer] Document ${doc_id} not found, skipping`);
      msg.ack();
      return;
    }
    
    const row = result.rows[0];
    const doc = {
      id: row.id,
      type: row.type,
      name: row.name,
      description: row.description,
      tags: row.tags,
      source: row.source,
      urls: row.urls,
      created_at: row.created_at,
      updated_at: row.updated_at,
      signals: {
        health: row.health,
        latency_p95: row.latency_p95,
        error_rate_24h: row.error_rate_24h,
        trust_score: parseFloat(row.trust_score) || 0.5,
        popularity_score: parseFloat(row.popularity_score) || 0,
      },
      type_data: row.type_data,
    };
    
    // Index to OpenSearch
    await indexDocument(doc);
    
    // Update indexed_at
    await updateIndexedAt(doc_id);
    
    // Publish success
    await publishDocIndexed(doc_id, doc.type, event.trace_id || traceId);
    
    docsIndexedTotal.inc({ type: doc.type });
    
    msg.ack();
    
  } catch (err) {
    console.error('[indexer] Error processing index request:', err);
    msg.nak(5000);
  }
}

async function startSubscription() {
  try {
    const jsm = await nc.jetstreamManager();
    
    // =====================================
    // Consumer 1: doc.normalized
    // =====================================
    const consumerName = 'indexer-doc-normalized';
    try {
      await jsm.consumers.info('PROCESSING', consumerName);
    } catch (err) {
      await jsm.consumers.add('PROCESSING', {
        durable_name: consumerName,
        filter_subject: 'doc.normalized',
        ack_policy: 'explicit',
        max_deliver: 10,
        ack_wait: 60 * 1000000000,
      });
      console.log(`[indexer] Created consumer ${consumerName}`);
    }
    
    const consumer1 = await js.consumers.get('PROCESSING', consumerName);
    const messages1 = await consumer1.consume();
    
    console.log('[indexer] Subscribed to doc.normalized');
    
    (async () => {
      for await (const msg of messages1) {
        await processDocNormalized(msg);
      }
    })();
    
    // =====================================
    // Consumer 2: doc.index.requested
    // =====================================
    const indexReqConsumerName = 'indexer-index-requested';
    try {
      await jsm.consumers.info('PROCESSING', indexReqConsumerName);
    } catch (err) {
      await jsm.consumers.add('PROCESSING', {
        durable_name: indexReqConsumerName,
        filter_subject: 'doc.index.requested',
        ack_policy: 'explicit',
        max_deliver: 10,
        ack_wait: 60 * 1000000000,
      });
      console.log(`[indexer] Created consumer ${indexReqConsumerName}`);
    }
    
    const consumer2 = await js.consumers.get('PROCESSING', indexReqConsumerName);
    const messages2 = await consumer2.consume();
    
    console.log('[indexer] Subscribed to doc.index.requested');
    
    (async () => {
      for await (const msg of messages2) {
        await processIndexRequested(msg);
      }
    })();
    
  } catch (err) {
    console.error('[indexer] Subscription failed:', err);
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
    await opensearch.ping();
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

// Manual reindex endpoint
app.post('/reindex/:docId', async (req, res) => {
  try {
    const { docId } = req.params;
    
    // Fetch document from Postgres
    const result = await pool.query(
      'SELECT * FROM documents WHERE id = $1',
      [docId]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Document not found' });
    }
    
    const row = result.rows[0];
    const doc = {
      id: row.id,
      type: row.type,
      name: row.name,
      description: row.description,
      tags: row.tags,
      source: row.source,
      urls: row.urls,
      created_at: row.created_at,
      updated_at: row.updated_at,
      signals: {
        health: row.health,
        latency_p95: row.latency_p95,
        error_rate_24h: row.error_rate_24h,
        trust_score: row.trust_score,
        popularity_score: row.popularity_score,
      },
      type_data: row.type_data,
    };
    
    await indexDocument(doc);
    await updateIndexedAt(docId);
    
    res.json({ status: 'reindexed', doc_id: docId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Main
// ============================================

async function main() {
  console.log(`[${config.serviceName}] Starting v${config.serviceVersion}...`);
  
  // Test OpenSearch connection
  try {
    await opensearch.ping();
    console.log('[indexer] Connected to OpenSearch');
  } catch (err) {
    console.error('[indexer] OpenSearch connection failed:', err);
    throw err;
  }
  
  // Connect to NATS
  await connectNats();
  
  // Test Postgres connection
  try {
    await pool.query('SELECT 1');
    console.log('[indexer] Connected to Postgres');
  } catch (err) {
    console.error('[indexer] Postgres connection failed:', err);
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
  console.error('[indexer] Fatal error:', err);
  process.exit(1);
});
