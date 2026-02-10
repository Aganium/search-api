/**
 * Search API Service - Phase 7
 * 
 * Production-quality search with:
 * - Deterministic ranking with configurable weights
 * - Synonym expansion
 * - Capability normalization
 * - Redis caching
 * - Spam/abuse controls with quarantine enforcement
 * - Trust gating
 * - Debug mode with score breakdowns
 * - Bug server correlation APIs (Phase 7)
 * - Extended signals (signals.ext) from bug reports
 */

import express from 'express';
import pg from 'pg';
import { createClient } from 'redis';
import { Client } from '@opensearch-project/opensearch';
import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';

// Import modules
import { rankResults, calculateFinalScore, WEIGHTS } from './ranker.js';
import { buildEnhancedQuery, processFilters, sanitizeQuery, normalizeCapability } from './query-processor.js';
import { initCache, generateCacheKey, getCached, setCached, getCacheStats } from './cache.js';
import { getActiveQuarantines, addQuarantine, liftQuarantine, logAuditEvent, getAuditLog, QUARANTINE_REASONS } from './quarantine.js';
import { validateDocument, detectSpam, LIMITS } from './content-sanity.js';

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'search-api',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8080'),
  
  postgres: {
    host: process.env.POSTGRES_HOST || 'postgres',
    port: parseInt(process.env.POSTGRES_PORT || '5432'),
    user: process.env.POSTGRES_USER || 'agenium',
    password: process.env.POSTGRES_PASSWORD || 'agenium_dev',
    database: process.env.POSTGRES_DB || 'agenium_search',
  },
  
  redisUrl: process.env.REDIS_URL || 'redis://redis:6379',
  opensearchUrl: process.env.OPENSEARCH_URL || 'http://opensearch:9200',
  opensearchIndex: process.env.OPENSEARCH_INDEX || 'agenium_documents',
  
  // Admin token for protected endpoints
  adminToken: process.env.ADMIN_TOKEN || 'dev_admin_token',
  
  // Bug Server (Phase 7)
  bugServer: {
    enabled: process.env.BUG_SERVER_ENABLED === '1' || process.env.BUG_SERVER_ENABLED === 'true',
    url: process.env.BUG_SERVER_URL || 'http://unified-bug-server:3000',
    token: process.env.BUG_SERVER_TOKEN || '',
  },
};

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const searchRequestsTotal = new Counter({
  name: 'search_requests_total',
  help: 'Total search requests',
  labelNames: ['status', 'endpoint'],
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

const searchCacheHitsTotal = new Counter({
  name: 'search_cache_hits_total',
  help: 'Total cache hits',
  registers: [registry],
});

const searchCacheMissesTotal = new Counter({
  name: 'search_cache_misses_total',
  help: 'Total cache misses',
  registers: [registry],
});

const searchCursorErrorsTotal = new Counter({
  name: 'search_cursor_errors_total',
  help: 'Total cursor parsing errors',
  registers: [registry],
});

const quarantinedExcludedTotal = new Counter({
  name: 'quarantined_excluded_total',
  help: 'Total quarantined documents excluded from results',
  registers: [registry],
});

const trustGatedTotal = new Counter({
  name: 'trust_gated_total',
  help: 'Total documents excluded by trust gate',
  registers: [registry],
});

const activeQuarantinesGauge = new Gauge({
  name: 'active_quarantines',
  help: 'Number of active quarantines',
  registers: [registry],
});

// Phase 7 correlation metrics
const correlationsRequestsTotal = new Counter({
  name: 'correlations_requests_total',
  help: 'Total correlation API requests',
  labelNames: ['endpoint'],
  registers: [registry],
});

const correlationsErrorsTotal = new Counter({
  name: 'correlations_errors_total',
  help: 'Total correlation API errors',
  labelNames: ['error_type'],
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
// Auth Middleware
// ============================================

function isAdmin(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return false;
  
  const token = authHeader.replace('Bearer ', '');
  return token === config.adminToken;
}

// ============================================
// Search Implementation
// ============================================

async function searchDocuments(query, options = {}) {
  const {
    type = null,
    tags = [],
    capability = null,
    health = null,
    minTrust = null,
    limit = 20,
    cursor = null,
    sortBy = 'relevance',
    debug = false,
    noCache = false,
    expandSynonyms = true,
    includeQuarantined = false, // Admin only
  } = options;
  
  const startTime = Date.now();
  
  // Generate cache key (exclude admin-only options)
  const cacheKey = generateCacheKey(query, { type, tags, capability, health, minTrust, limit, sortBy }, cursor);
  
  // Check cache (unless no_cache=1 or debug)
  if (!noCache && !debug && !includeQuarantined) {
    const cached = await getCached(cacheKey);
    if (cached) {
      searchCacheHitsTotal.inc();
      return { ...cached, cached: true };
    }
    searchCacheMissesTotal.inc();
  }
  
  // Get active quarantines for filtering
  let quarantinedUris = new Set();
  if (!includeQuarantined) {
    const quarantines = await getActiveQuarantines(pool);
    quarantinedUris = new Set(quarantines.map(q => q.agent_uri));
    activeQuarantinesGauge.set(quarantinedUris.size);
  }
  
  // Process query with synonyms
  const { query: enhancedQuery, queryInfo } = await buildEnhancedQuery(query, { debug, expandSynonyms });
  
  // Process filters (normalize capability)
  const processedFilters = await processFilters({ capability, health, minTrust }, debug);
  
  // Build OpenSearch query
  const must = [];
  const filter = [];
  const mustNot = [];
  
  if (query && query.trim()) {
    must.push(enhancedQuery);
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
  
  // Capability filter (normalized)
  if (processedFilters.capability) {
    filter.push({
      bool: {
        should: [
          { term: { tags: processedFilters.capability } },
          { term: { 'agent.capabilities': processedFilters.capability } },
          { wildcard: { tags: `*${processedFilters.capability.split('.').pop()}*` } },
        ],
        minimum_should_match: 1,
      },
    });
  }
  
  // Health filter
  if (health) {
    filter.push({ term: { 'signals.health': health } });
  }
  
  // Trust gate: exclude trust_score < 0.2 by default (hard exclusion)
  const effectiveMinTrust = minTrust !== null ? minTrust : 0.2;
  filter.push({ range: { 'signals.trust_score': { gte: effectiveMinTrust } } });
  
  // Quarantine exclusion (done in post-processing for URI-based checks)
  // Also add must_not for quarantined flag if indexed
  if (!includeQuarantined) {
    mustNot.push({ term: { quarantined: true } });
  }
  
  // Build sort (initial sort before re-ranking)
  let sort;
  switch (sortBy) {
    case 'trust':
      sort = [
        { 'signals.trust_score': { order: 'desc', missing: '_last' } },
        { _score: { order: 'desc' } },
        { id: { order: 'asc' } }, // Tie-breaker for cursor stability
      ];
      break;
    case 'latency':
      sort = [
        { 'signals.latency_p95': { order: 'asc', missing: '_last' } },
        { _score: { order: 'desc' } },
        { id: { order: 'asc' } },
      ];
      break;
    case 'updated':
      sort = [
        { updated_at: { order: 'desc' } },
        { _score: { order: 'desc' } },
        { id: { order: 'asc' } },
      ];
      break;
    default:
      sort = [
        { _score: { order: 'desc' } },
        { 'signals.trust_score': { order: 'desc', missing: '_last' } },
        { updated_at: { order: 'desc' } },
        { id: { order: 'asc' } }, // Tie-breaker for cursor stability
      ];
  }
  
  // Build search body
  const searchBody = {
    query: {
      bool: {
        must,
        filter,
        must_not: mustNot.length > 0 ? mustNot : undefined,
      },
    },
    sort,
    size: Math.min(limit * 2, 200), // Fetch more for re-ranking
  };
  
  // Handle cursor (search_after)
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf-8'));
      searchBody.search_after = decoded;
    } catch (err) {
      console.warn('[search-api] Invalid cursor:', err.message);
      searchCursorErrorsTotal.inc();
    }
  }
  
  // Execute search
  const response = await opensearch.search({
    index: config.opensearchIndex,
    body: searchBody,
  });
  
  // Format results and apply quarantine filter
  const hits = response.body.hits.hits;
  let rawResults = hits.map(hit => {
    const doc = hit._source;
    return {
      id: doc.id,
      type: doc.type,
      name: doc.name,
      description: doc.description,
      tags: doc.tags,
      agent: doc.agent || null,
      mcp: doc.mcp || null,
      type_data: doc.type_data || null,
      signals: doc.signals || null,
      source: doc.source,
      urls: doc.urls,
      updated_at: doc.updated_at,
      created_at: doc.created_at,
      score: hit._score,
      _sort: hit.sort,
      _agent_uri: doc.agent?.uri || null, // For quarantine check
    };
  });
  
  // Post-filter: exclude quarantined URIs
  if (!includeQuarantined && quarantinedUris.size > 0) {
    const beforeCount = rawResults.length;
    rawResults = rawResults.filter(r => {
      if (r._agent_uri && quarantinedUris.has(r._agent_uri)) {
        quarantinedExcludedTotal.inc();
        return false;
      }
      return true;
    });
    const excluded = beforeCount - rawResults.length;
    if (excluded > 0 && debug) {
      console.log(`[search-api] Excluded ${excluded} quarantined results`);
    }
  }
  
  // Apply ranking (re-rank with deterministic scoring)
  const rankedResults = rankResults(rawResults, debug);
  
  // Count trust-gated results
  const trustGated = rawResults.length - rankedResults.length;
  if (trustGated > 0) {
    trustGatedTotal.inc({ count: trustGated });
  }
  
  // Limit to requested size
  const finalResults = rankedResults.slice(0, limit);
  
  // Generate next cursor (use sort values from the last result for stability)
  let nextCursor = null;
  if (finalResults.length === limit && rawResults.length > limit) {
    // Find the original hit that matches the last result
    const lastResult = finalResults[finalResults.length - 1];
    const lastHit = hits.find(h => h._source.id === lastResult.id);
    if (lastHit?.sort) {
      nextCursor = Buffer.from(JSON.stringify(lastHit.sort)).toString('base64');
    }
  }
  
  const latency = Date.now() - startTime;
  searchLatencyMs.observe(latency);
  
  const result = {
    results: finalResults.map(r => {
      const output = {
        id: r.id,
        type: r.type,
        name: r.name,
        description: r.description,
        tags: r.tags,
        agent: r.agent,
        signals: r.signals,
        updated_at: r.updated_at,
        finalScore: r.ranking?.finalScore,
      };
      if (debug && r.ranking?.debug) {
        output.rankingDebug = r.ranking.debug;
      }
      return output;
    }),
    total: response.body.hits.total.value,
    next_cursor: nextCursor,
    latency_ms: latency,
    query_info: debug ? queryInfo : undefined,
    filters_applied: debug ? { ...processedFilters, effectiveMinTrust } : undefined,
    trust_gated: debug ? trustGated : undefined,
  };
  
  // Cache result (unless debug mode or admin override)
  if (!debug && !noCache && !includeQuarantined) {
    await setCached(cacheKey, result, 15);
  }
  
  return result;
}

async function getStats() {
  const aggResponse = await opensearch.search({
    index: config.opensearchIndex,
    body: {
      size: 0,
      aggs: {
        by_type: { terms: { field: 'type', size: 20 } },
        by_health: { terms: { field: 'signals.health', size: 10 } },
        latest_updated: { max: { field: 'updated_at' } },
        avg_trust: { avg: { field: 'signals.trust_score' } },
      },
    },
  });
  
  const typeCounts = {};
  for (const bucket of aggResponse.body.aggregations.by_type.buckets) {
    typeCounts[bucket.key] = bucket.doc_count;
  }
  
  const healthCounts = {};
  for (const bucket of aggResponse.body.aggregations.by_health.buckets) {
    healthCounts[bucket.key] = bucket.doc_count;
  }
  
  const pgResult = await pool.query(`
    SELECT type, COUNT(*) as count FROM documents GROUP BY type
  `);
  
  const pgTypeCounts = {};
  for (const row of pgResult.rows) {
    pgTypeCounts[row.type] = parseInt(row.count);
  }
  
  const lastIndexedResult = await pool.query(`
    SELECT MAX(indexed_at) as last_indexed FROM documents
  `);
  
  // Quarantine stats
  const quarantineResult = await pool.query(`
    SELECT COUNT(*) as active FROM quarantines WHERE lifted = false AND (expires_at IS NULL OR expires_at > NOW())
  `);
  
  const cacheStats = await getCacheStats();
  
  return {
    opensearch: {
      total: aggResponse.body.hits.total.value,
      by_type: typeCounts,
      by_health: healthCounts,
      avg_trust_score: aggResponse.body.aggregations.avg_trust?.value || 0,
      last_updated: aggResponse.body.aggregations.latest_updated.value_as_string,
    },
    postgres: {
      by_type: pgTypeCounts,
      last_indexed: lastIndexedResult.rows[0]?.last_indexed,
    },
    quarantines: {
      active: parseInt(quarantineResult.rows[0]?.active || 0),
    },
    cache: cacheStats,
    timestamp: new Date().toISOString(),
  };
}

async function getTypes() {
  const aggResponse = await opensearch.search({
    index: config.opensearchIndex,
    body: {
      size: 0,
      aggs: {
        types: {
          terms: { field: 'type', size: 20 },
          aggs: {
            avg_trust: { avg: { field: 'signals.trust_score' } },
            healthy_count: {
              filter: { term: { 'signals.health': 'healthy' } },
            },
          },
        },
      },
    },
  });
  
  return aggResponse.body.aggregations.types.buckets.map(b => ({
    type: b.key,
    count: b.doc_count,
    avg_trust_score: b.avg_trust?.value || 0,
    healthy_count: b.healthy_count?.doc_count || 0,
  }));
}

async function searchWithFacets(query, options = {}) {
  const baseResult = await searchDocuments(query, options);
  
  // Get facet counts for the query
  const { query: enhancedQuery } = await buildEnhancedQuery(query, { expandSynonyms: true });
  
  // Build filters matching the search
  const filter = [{ range: { 'signals.trust_score': { gte: options.minTrust || 0.2 } } }];
  if (!options.includeQuarantined) {
    filter.push({ term: { quarantined: false } });
  }
  
  const facetResponse = await opensearch.search({
    index: config.opensearchIndex,
    body: {
      size: 0,
      query: query ? {
        bool: {
          must: [enhancedQuery],
          filter,
        },
      } : {
        bool: { filter },
      },
      aggs: {
        by_type: { terms: { field: 'type', size: 20 } },
        by_health: { terms: { field: 'signals.health', size: 10 } },
        by_tag: { terms: { field: 'tags', size: 30 } },
      },
    },
  });
  
  return {
    ...baseResult,
    facets: {
      counts_by_type: facetResponse.body.aggregations.by_type.buckets.reduce((acc, b) => {
        acc[b.key] = b.doc_count;
        return acc;
      }, {}),
      counts_by_health: facetResponse.body.aggregations.by_health.buckets.reduce((acc, b) => {
        acc[b.key] = b.doc_count;
        return acc;
      }, {}),
      top_tags: facetResponse.body.aggregations.by_tag.buckets.slice(0, 15).map(b => ({
        tag: b.key,
        count: b.doc_count,
      })),
    },
  };
}

// ============================================
// HTTP Server
// ============================================

const app = express();
app.use(express.json());

// Trust proxy for rate limiting behind nginx
app.set('trust proxy', 1);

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
    res.json({ status: 'ready' });
  } catch (err) {
    res.status(503).json({ status: 'not_ready', reason: err.message });
  }
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', registry.contentType);
  res.send(await registry.metrics());
});

// Main search endpoint
app.get('/search', async (req, res) => {
  try {
    const { q, type, tags, capability, health, min_trust, limit, cursor, sort, debug, no_cache, include_quarantined } = req.query;
    
    // include_quarantined requires admin
    const adminOverride = include_quarantined === '1' && isAdmin(req);
    
    const results = await searchDocuments(q, {
      type: type || null,
      tags: tags ? tags.split(',') : [],
      capability: capability || null,
      health: health || null,
      minTrust: min_trust ? parseFloat(min_trust) : null,
      limit: Math.min(parseInt(limit) || 20, 100),
      cursor: cursor || null,
      sortBy: sort || 'relevance',
      debug: debug === '1' || debug === 'true',
      noCache: no_cache === '1' || no_cache === 'true',
      includeQuarantined: adminOverride,
    });
    
    searchRequestsTotal.inc({ status: 'success', endpoint: 'search' });
    res.json(results);
  } catch (err) {
    console.error('[search-api] Search error:', err);
    searchRequestsTotal.inc({ status: 'error', endpoint: 'search' });
    searchErrorsTotal.inc({ error_type: err.name || 'unknown' });
    res.status(500).json({ error: 'Search failed', message: err.message });
  }
});

// Faceted search
app.get('/search/faceted', async (req, res) => {
  try {
    const { q, type, tags, capability, health, min_trust, limit, cursor, sort, debug, no_cache, include_quarantined } = req.query;
    
    const adminOverride = include_quarantined === '1' && isAdmin(req);
    
    const results = await searchWithFacets(q, {
      type: type || null,
      tags: tags ? tags.split(',') : [],
      capability: capability || null,
      health: health || null,
      minTrust: min_trust ? parseFloat(min_trust) : null,
      limit: Math.min(parseInt(limit) || 20, 100),
      cursor: cursor || null,
      sortBy: sort || 'relevance',
      debug: debug === '1' || debug === 'true',
      noCache: no_cache === '1' || no_cache === 'true',
      includeQuarantined: adminOverride,
    });
    
    searchRequestsTotal.inc({ status: 'success', endpoint: 'faceted' });
    res.json(results);
  } catch (err) {
    console.error('[search-api] Faceted search error:', err);
    searchRequestsTotal.inc({ status: 'error', endpoint: 'faceted' });
    searchErrorsTotal.inc({ error_type: err.name || 'unknown' });
    res.status(500).json({ error: 'Search failed', message: err.message });
  }
});

// Stats
app.get('/stats', async (req, res) => {
  try {
    const stats = await getStats();
    res.json(stats);
  } catch (err) {
    console.error('[search-api] Stats error:', err);
    res.status(500).json({ error: 'Failed to get stats', message: err.message });
  }
});

// Types
app.get('/types', async (req, res) => {
  try {
    const types = await getTypes();
    res.json({ types });
  } catch (err) {
    console.error('[search-api] Types error:', err);
    res.status(500).json({ error: 'Failed to get types', message: err.message });
  }
});

// Document by ID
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

// Ranking weights info
app.get('/ranking/weights', (req, res) => {
  res.json({
    weights: WEIGHTS,
    description: {
      text: 'OpenSearch BM25 relevance score (normalized 0-1)',
      freshness: 'Exponential decay by updated_at (1 week half-life)',
      popularity: 'Stars/downloads (log scale) or 0.3 baseline',
      quality: 'Trust + Health + Reliability + Latency (agents) or Completeness (others)',
    },
    caps: {
      quality_boost_max: '+15% if text weak but quality high',
      quality_penalty_max: '-30% if text strong but quality low',
    },
    trust_gate: {
      hard_exclusion: 'trust_score < 0.2',
      quarantine: 'agent_uri in quarantines table',
    },
    formula: 'FinalScore = text*Wt + freshness*Wf + popularity*Wp + quality*Wq',
  });
});

// Capability normalization lookup
app.get('/capabilities/normalize', async (req, res) => {
  try {
    const { term } = req.query;
    if (!term) {
      return res.status(400).json({ error: 'term required' });
    }
    const normalized = await normalizeCapability(term, true);
    res.json(normalized);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Content validation endpoint (for testing)
app.post('/validate', (req, res) => {
  const result = validateDocument(req.body);
  const spam = detectSpam(req.body);
  res.json({ ...result, spam });
});

// Content limits info
app.get('/limits', (req, res) => {
  res.json(LIMITS);
});

// ============================================
// Admin Endpoints (require admin token)
// ============================================

// Quarantine management
app.get('/admin/quarantines', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  try {
    const quarantines = await getActiveQuarantines(pool);
    res.json({ quarantines });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/quarantines', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  try {
    const { agent_uri, doc_id, reason, details } = req.body;
    if (!agent_uri || !reason) {
      return res.status(400).json({ error: 'agent_uri and reason required' });
    }
    
    const result = await addQuarantine(pool, {
      agentUri: agent_uri,
      docId: doc_id,
      reason,
      details,
      quarantinedBy: 'admin',
    });
    
    res.json({ success: true, id: result.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/admin/quarantines/:agentUri', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  try {
    const { agentUri } = req.params;
    const result = await liftQuarantine(pool, {
      agentUri,
      liftedBy: 'admin',
    });
    
    if (!result) {
      return res.status(404).json({ error: 'Quarantine not found or already lifted' });
    }
    
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Audit log
app.get('/admin/audit', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  try {
    const { action, actor, limit } = req.query;
    const entries = await getAuditLog(pool, {
      action,
      actor,
      limit: parseInt(limit) || 50,
    });
    res.json({ entries });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Correlation APIs (Phase 7) - Admin Only
// ============================================

// Helper to proxy to bug server
async function proxyBugServer(path) {
  if (!config.bugServer.enabled) {
    return { error: 'Bug server not enabled', status: 503 };
  }
  
  try {
    const response = await fetch(`${config.bugServer.url}${path}`, {
      headers: {
        'Authorization': `Bearer ${config.bugServer.token}`,
        'Content-Type': 'application/json',
      },
    });
    
    if (!response.ok) {
      return { error: `Bug server error: ${response.status}`, status: response.status };
    }
    
    return { data: await response.json(), status: 200 };
  } catch (err) {
    console.error('[search-api] Bug server proxy error:', err.message);
    return { error: err.message, status: 502 };
  }
}

// GET /correlations/trace/:trace_id - Get correlated reports by trace ID
app.get('/correlations/trace/:trace_id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  correlationsRequestsTotal.inc({ endpoint: 'trace' });
  
  try {
    const { trace_id } = req.params;
    const result = await proxyBugServer(`/api/correlations/${trace_id}`);
    
    if (result.error) {
      correlationsErrorsTotal.inc({ error_type: 'proxy_error' });
      return res.status(result.status).json({ error: result.error });
    }
    
    res.json(result.data);
  } catch (err) {
    correlationsErrorsTotal.inc({ error_type: err.name || 'unknown' });
    res.status(500).json({ error: err.message });
  }
});

// GET /agents/:agent_uri/issues - Get issues for a specific agent
app.get('/agents/:agent_uri/issues', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  correlationsRequestsTotal.inc({ endpoint: 'agent_issues' });
  
  try {
    const agentUri = decodeURIComponent(req.params.agent_uri);
    const window = req.query.window || '24h';
    
    // Query bug server for agent-specific reports
    const result = await proxyBugServer(`/api/reports/by-agent/${encodeURIComponent(agentUri)}?window=${window}`);
    
    if (result.error) {
      correlationsErrorsTotal.inc({ error_type: 'proxy_error' });
      return res.status(result.status).json({ error: result.error });
    }
    
    // Also get local signals data
    const signalsResult = await pool.query(
      `SELECT * FROM signals WHERE agent_uri = $1 ORDER BY collected_at DESC LIMIT 10`,
      [agentUri]
    );
    
    // Get document with signals_ext
    const docResult = await pool.query(
      `SELECT id, name, type_data FROM documents 
       WHERE type = 'agent' AND (
         type_data->>'agent_uri' = $1 OR 
         type_data->>'uri' = $1
       )`,
      [agentUri]
    );
    
    const doc = docResult.rows[0];
    const signalsExt = doc?.type_data?.signals_ext;
    
    res.json({
      agent_uri: agentUri,
      bug_reports: result.data,
      local_signals: signalsResult.rows,
      signals_ext: signalsExt,
      document_id: doc?.id,
    });
  } catch (err) {
    correlationsErrorsTotal.inc({ error_type: err.name || 'unknown' });
    res.status(500).json({ error: err.message });
  }
});

// GET /agents/:agent_uri/signals - Get extended signals for an agent
app.get('/agents/:agent_uri/signals', async (req, res) => {
  try {
    const agentUri = decodeURIComponent(req.params.agent_uri);
    
    // Get document with signals_ext
    const docResult = await pool.query(
      `SELECT id, name, health, trust_score, latency_p95, error_rate_24h, type_data 
       FROM documents 
       WHERE type = 'agent' AND (
         type_data->>'agent_uri' = $1 OR 
         type_data->>'uri' = $1
       )`,
      [agentUri]
    );
    
    if (docResult.rows.length === 0) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    
    const doc = docResult.rows[0];
    const signalsExt = doc.type_data?.signals_ext;
    
    res.json({
      agent_uri: agentUri,
      document_id: doc.id,
      signals: {
        health: doc.health,
        trust_score: doc.trust_score,
        latency_p95: doc.latency_p95,
        error_rate_24h: doc.error_rate_24h,
      },
      signals_ext: signalsExt,
    });
  } catch (err) {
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
    initCache(redis);
    console.log('[search-api] Connected to Redis');
  } catch (err) {
    console.warn('[search-api] Redis connection failed (caching disabled):', err.message);
    initCache(null);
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
