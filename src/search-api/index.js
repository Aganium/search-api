/**
 * Search API Service
 * 
 * Provides search endpoints for querying indexed documents.
 * GET /search - Full-text search with filters
 * GET /stats - Document counts and index stats
 */

import express from 'express';
import pg from 'pg';
import { createClient } from 'redis';
import { Client } from '@opensearch-project/opensearch';
import { Registry, Counter, Histogram, collectDefaultMetrics } from 'prom-client';

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'search-api',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8080'),
  
  // Postgres
  postgres: {
    host: process.env.POSTGRES_HOST || 'postgres',
    port: parseInt(process.env.POSTGRES_PORT || '5432'),
    user: process.env.POSTGRES_USER || 'agenium',
    password: process.env.POSTGRES_PASSWORD || 'agenium_dev',
    database: process.env.POSTGRES_DB || 'agenium_search',
  },
  
  // Redis
  redisUrl: process.env.REDIS_URL || 'redis://redis:6379',
  
  // OpenSearch
  opensearchUrl: process.env.OPENSEARCH_URL || 'http://opensearch:9200',
  opensearchIndex: process.env.OPENSEARCH_INDEX || 'agenium_documents',
};

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const searchRequestsTotal = new Counter({
  name: 'search_requests_total',
  help: 'Total search requests',
  labelNames: ['status'],
  registers: [registry],
});

const searchErrorsTotal = new Counter({
  name: 'search_errors_total',
  help: 'Total search errors',
  labelNames: ['error_type'],
  registers: [registry],
});

const searchLatencyMs = new Histogram({
  name: 'search_latency_ms',
  help: 'Search latency in milliseconds',
  buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [registry],
});

// ============================================
// Database Connections
// ============================================

const pool = new pg.Pool(config.postgres);

const redis = createClient({ url: config.redisUrl });
redis.on('error', (err) => console.error('[search-api] Redis error:', err));

const opensearch = new Client({
  node: config.opensearchUrl,
});

// ============================================
// Search Implementation
// ============================================

async function searchDocuments(query, options = {}) {
  const {
    type = null,
    tags = [],
    limit = 20,
    cursor = null,
  } = options;
  
  const startTime = Date.now();
  
  // Build OpenSearch query
  const must = [];
  const filter = [];
  
  // Full-text search on name and description
  if (query && query.trim()) {
    must.push({
      multi_match: {
        query: query.trim(),
        fields: ['name^3', 'description', 'tags^2'],
        type: 'best_fields',
        fuzziness: 'AUTO',
      },
    });
  } else {
    must.push({ match_all: {} });
  }
  
  // Type filter
  if (type) {
    filter.push({ term: { type: type } });
  }
  
  // Tags filter
  if (tags.length > 0) {
    filter.push({ terms: { tags: tags } });
  }
  
  // Build search request
  const searchBody = {
    query: {
      bool: {
        must,
        filter,
      },
    },
    sort: [
      { updated_at: { order: 'desc' } },
      { _score: { order: 'desc' } },
    ],
    size: limit,
  };
  
  // Handle cursor (search_after)
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf-8'));
      searchBody.search_after = decoded;
    } catch (err) {
      console.warn('[search-api] Invalid cursor:', err.message);
    }
  }
  
  // Execute search
  const response = await opensearch.search({
    index: config.opensearchIndex,
    body: searchBody,
  });
  
  const latency = Date.now() - startTime;
  searchLatencyMs.observe(latency);
  
  // Format results
  const hits = response.body.hits.hits;
  const results = hits.map(hit => {
    const doc = hit._source;
    return {
      id: doc.id,
      type: doc.type,
      name: doc.name,
      description: doc.description,
      tags: doc.tags,
      agent: doc.agent || null,
      signals: doc.signals || null,
      updated_at: doc.updated_at,
      score: hit._score,
    };
  });
  
  // Generate next cursor
  let nextCursor = null;
  if (hits.length === limit) {
    const lastHit = hits[hits.length - 1];
    if (lastHit.sort) {
      nextCursor = Buffer.from(JSON.stringify(lastHit.sort)).toString('base64');
    }
  }
  
  return {
    results,
    total: response.body.hits.total.value,
    next_cursor: nextCursor,
    latency_ms: latency,
  };
}

async function getStats() {
  // Get document counts by type from OpenSearch
  const aggResponse = await opensearch.search({
    index: config.opensearchIndex,
    body: {
      size: 0,
      aggs: {
        by_type: {
          terms: { field: 'type', size: 20 },
        },
        latest_updated: {
          max: { field: 'updated_at' },
        },
      },
    },
  });
  
  const typeCounts = {};
  for (const bucket of aggResponse.body.aggregations.by_type.buckets) {
    typeCounts[bucket.key] = bucket.doc_count;
  }
  
  // Get total from Postgres for comparison
  const pgResult = await pool.query(`
    SELECT type, COUNT(*) as count 
    FROM documents 
    GROUP BY type
  `);
  
  const pgTypeCounts = {};
  for (const row of pgResult.rows) {
    pgTypeCounts[row.type] = parseInt(row.count);
  }
  
  // Get last indexed timestamp
  const lastIndexedResult = await pool.query(`
    SELECT MAX(indexed_at) as last_indexed FROM documents
  `);
  
  return {
    opensearch: {
      total: aggResponse.body.hits.total.value,
      by_type: typeCounts,
      last_updated: aggResponse.body.aggregations.latest_updated.value_as_string,
    },
    postgres: {
      by_type: pgTypeCounts,
      last_indexed: lastIndexedResult.rows[0]?.last_indexed,
    },
    timestamp: new Date().toISOString(),
  };
}

// ============================================
// HTTP Server
// ============================================

const app = express();
app.use(express.json());

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: config.serviceName,
    version: config.serviceVersion,
    timestamp: new Date().toISOString(),
  });
});

// Ready check
app.get('/ready', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    await opensearch.ping();
    
    res.json({ status: 'ready' });
  } catch (err) {
    res.status(503).json({ status: 'not_ready', reason: err.message });
  }
});

// Metrics
app.get('/metrics', async (req, res) => {
  res.set('Content-Type', registry.contentType);
  res.send(await registry.metrics());
});

// Search endpoint
app.get('/search', async (req, res) => {
  try {
    const { q, type, tags, limit, cursor } = req.query;
    
    const results = await searchDocuments(q, {
      type: type || null,
      tags: tags ? tags.split(',') : [],
      limit: Math.min(parseInt(limit) || 20, 100),
      cursor: cursor || null,
    });
    
    searchRequestsTotal.inc({ status: 'success' });
    
    res.json(results);
  } catch (err) {
    console.error('[search-api] Search error:', err);
    searchRequestsTotal.inc({ status: 'error' });
    searchErrorsTotal.inc({ error_type: err.name || 'unknown' });
    
    res.status(500).json({
      error: 'Search failed',
      message: err.message,
    });
  }
});

// Stats endpoint
app.get('/stats', async (req, res) => {
  try {
    const stats = await getStats();
    res.json(stats);
  } catch (err) {
    console.error('[search-api] Stats error:', err);
    res.status(500).json({
      error: 'Failed to get stats',
      message: err.message,
    });
  }
});

// Get document by ID
app.get('/documents/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const response = await opensearch.get({
      index: config.opensearchIndex,
      id: id,
    });
    
    res.json(response.body._source);
  } catch (err) {
    if (err.meta?.statusCode === 404) {
      return res.status(404).json({ error: 'Document not found' });
    }
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Main
// ============================================

async function main() {
  console.log(`[${config.serviceName}] Starting v${config.serviceVersion}...`);
  
  // Connect to Redis
  try {
    await redis.connect();
    console.log('[search-api] Connected to Redis');
  } catch (err) {
    console.warn('[search-api] Redis connection failed (continuing without cache):', err.message);
  }
  
  // Test OpenSearch connection
  try {
    await opensearch.ping();
    console.log('[search-api] Connected to OpenSearch');
  } catch (err) {
    console.error('[search-api] OpenSearch connection failed:', err);
    throw err;
  }
  
  // Test Postgres connection
  try {
    await pool.query('SELECT 1');
    console.log('[search-api] Connected to Postgres');
  } catch (err) {
    console.error('[search-api] Postgres connection failed:', err);
    throw err;
  }
  
  // Start HTTP server
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[${config.serviceName}] HTTP server listening on :${config.port}`);
  });
}

main().catch(err => {
  console.error('[search-api] Fatal error:', err);
  process.exit(1);
});
