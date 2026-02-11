/**
 * MCP Crawler Service
 * 
 * Crawls MCP servers from seed file and discovers their tools.
 * Emits mcp.discovered events for indexing.
 * 
 * Safety limits:
 * - timeout: 10s
 * - max response: 512KB
 * - concurrency: 10
 */

import express from 'express';
import pg from 'pg';
import { connect, JSONCodec } from 'nats';
import { Registry, Counter, Gauge, collectDefaultMetrics } from 'prom-client';
import { v7 as uuidv7 } from 'uuid';
import pLimit from 'p-limit';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'mcp-crawler',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8087'),
  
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
  
  // Crawler settings
  seedFile: process.env.MCP_SEED_FILE || '/app/config/mcp_seeds.json',
  requestTimeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '10000'),
  maxResponseBytes: parseInt(process.env.MAX_RESPONSE_BYTES || '524288'), // 512KB
  maxConcurrency: parseInt(process.env.MAX_CONCURRENCY || '10'),
  crawlIntervalMs: parseInt(process.env.CRAWL_INTERVAL_MS || '300000'), // 5 min
  crawlOnStartup: process.env.CRAWL_ON_STARTUP !== 'false',
};

const crawlLimit = pLimit(config.maxConcurrency);

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const mcpCrawlRunsTotal = new Counter({
  name: 'mcp_crawl_runs_total',
  help: 'Total MCP crawl runs',
  labelNames: ['status'],
  registers: [registry],
});

const mcpDiscoveredTotal = new Counter({
  name: 'mcp_discovered_total',
  help: 'Total MCP servers discovered',
  registers: [registry],
});

const mcpCrawlErrorsTotal = new Counter({
  name: 'mcp_crawl_errors_total',
  help: 'Total MCP crawl errors',
  labelNames: ['error_code'],
  registers: [registry],
});

const mcpLastRunTimestamp = new Gauge({
  name: 'mcp_last_run_timestamp',
  help: 'Timestamp of last MCP crawl run',
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

async function upsertMcpRaw(mcpEndpoint, source, sourceMetadata, probeData, success, error) {
  const query = `
    INSERT INTO mcp_raw (mcp_endpoint, source, source_metadata, probe_data, probe_success, probe_error, probed_at)
    VALUES ($1, $2, $3, $4, $5, $6, NOW())
    ON CONFLICT (mcp_endpoint) DO UPDATE SET
      source = EXCLUDED.source,
      source_metadata = EXCLUDED.source_metadata,
      probe_data = EXCLUDED.probe_data,
      probe_success = EXCLUDED.probe_success,
      probe_error = EXCLUDED.probe_error,
      probed_at = NOW(),
      updated_at = NOW()
    RETURNING id
  `;
  const result = await pool.query(query, [
    mcpEndpoint,
    source,
    JSON.stringify(sourceMetadata),
    JSON.stringify(probeData),
    success,
    error
  ]);
  return result.rows[0].id;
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
    console.log(`[mcp-crawler] Connected to NATS at ${config.natsUrl}`);
    
    js = nc.jetstream();
    
    // Ensure DISCOVERY stream exists
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info('DISCOVERY');
    } catch (err) {
      await jsm.streams.add({
        name: 'DISCOVERY',
        subjects: ['dns.agent.discovered', 'mcp.discovered', 'resource.discovered'],
        retention: 'limits',
        max_age: 7 * 24 * 60 * 60 * 1000000000,
        storage: 'file',
      });
    }
  } catch (err) {
    console.error('[mcp-crawler] NATS connection failed:', err);
    throw err;
  }
}

async function publishMcpDiscovered(mcpData, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: mcpData,
  };
  
  await js.publish('mcp.discovered', jc.encode(event));
  console.log(`[mcp-crawler] Published mcp.discovered for ${mcpData.mcp_endpoint}`);
}

// ============================================
// MCP Discovery
// ============================================

async function fetchWithTimeout(url, timeoutMs = config.requestTimeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'Accept': 'application/json' },
    });
    clearTimeout(timeout);
    return response;
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

async function discoverMcpTools(endpoint) {
  // Try common MCP tool list endpoints
  const toolEndpoints = [
    `${endpoint}/tools`,
    `${endpoint}/mcp/tools`,
    `${endpoint}/.well-known/mcp.json`,
    `${endpoint}/schema`,
  ];
  
  for (const toolUrl of toolEndpoints) {
    try {
      const response = await fetchWithTimeout(toolUrl);
      if (response.ok) {
        const text = await response.text();
        if (text.length > config.maxResponseBytes) {
          console.log(`[mcp-crawler] Response too large from ${toolUrl}`);
          continue;
        }
        const data = JSON.parse(text);
        
        // Extract tools from various formats
        if (Array.isArray(data)) {
          return data;
        } else if (data.tools && Array.isArray(data.tools)) {
          return data.tools;
        } else if (data.methods && Array.isArray(data.methods)) {
          return data.methods;
        }
      }
    } catch (err) {
      // Try next endpoint
    }
  }
  
  return null; // No tools discovered
}

async function crawlMcpServer(seed, traceId) {
  // Support both old (endpoint-based) and new (npm registry-based) seed formats
  const isNpmSeed = seed.registry === 'npm' || seed.package_url;
  
  const name = seed.name;
  const endpoint = isNpmSeed 
    ? `npm://${seed.name}` 
    : seed.endpoint;
  
  const result = {
    mcp_endpoint: endpoint,
    name: name,
    description: seed.description || `MCP server: ${name}`,
    tags: seed.tags || [],
    auth_mode: seed.auth_mode || 'none',
    source_url: seed.source_url,
    package_url: seed.package_url,
    registry: seed.registry || (isNpmSeed ? 'npm' : 'http'),
    author: seed.author,
    tools: null,
    discovered_at: new Date().toISOString(),
    success: true,
    error_code: null,
  };
  
  try {
    console.log(`[mcp-crawler] Processing MCP server: ${name}`);
    
    if (isNpmSeed) {
      // NPM-based seed: use tools from seed file or fetch from npm
      if (seed.tools && Array.isArray(seed.tools)) {
        result.tools = seed.tools.map(t => {
          if (typeof t === 'string') {
            return { name: t, description: null };
          }
          return {
            name: t.name,
            description: t.description,
            input_schema: t.input_schema || t.inputSchema,
            output_schema: t.output_schema || t.outputSchema,
          };
        });
        console.log(`[mcp-crawler] Using ${result.tools.length} tools from seed for ${name}`);
      } else {
        // Try to fetch package.json from npm for more metadata
        try {
          const response = await fetchWithTimeout(seed.package_url);
          if (response.ok) {
            const pkgData = await response.json();
            result.description = pkgData.description || result.description;
            result.version = pkgData.version;
            result.homepage = pkgData.homepage;
            result.repository = pkgData.repository?.url;
            console.log(`[mcp-crawler] Fetched npm metadata for ${name} v${result.version}`);
          }
        } catch (err) {
          console.log(`[mcp-crawler] Could not fetch npm metadata for ${name}: ${err.message}`);
        }
      }
    } else {
      // HTTP endpoint-based seed: try to discover tools
      const tools = await discoverMcpTools(endpoint);
      if (tools) {
        result.tools = tools.map(t => ({
          name: t.name,
          description: t.description,
          input_schema: t.input_schema || t.inputSchema,
          output_schema: t.output_schema || t.outputSchema,
        }));
        console.log(`[mcp-crawler] Discovered ${result.tools.length} tools from ${name}`);
      } else {
        console.log(`[mcp-crawler] No tools discovered for ${name}, using seed metadata only`);
      }
    }
    
    mcpDiscoveredTotal.inc();
    
  } catch (err) {
    console.error(`[mcp-crawler] Error crawling ${name}:`, err.message);
    result.success = false;
    result.error_code = err.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_ERROR';
    mcpCrawlErrorsTotal.inc({ error_code: result.error_code });
  }
  
  // Upsert to database
  await upsertMcpRaw(
    endpoint,
    'mcp-crawler',
    { name, source_url: seed.source_url, registry: result.registry },
    result.tools ? { tools: result.tools } : {},
    result.success,
    result.error_code
  );
  
  // Publish event
  await publishMcpDiscovered(result, traceId);
  
  return result;
}

// ============================================
// Seed Loading
// ============================================

async function loadMcpSeeds() {
  try {
    const paths = [
      config.seedFile,
      path.join(__dirname, '../../config/mcp_seeds.json'),
      '/config/mcp_seeds.json',
    ];
    
    for (const seedPath of paths) {
      try {
        const content = await fs.readFile(seedPath, 'utf-8');
        const seeds = JSON.parse(content);
        console.log(`[mcp-crawler] Loaded ${seeds.length} MCP seeds from ${seedPath}`);
        return seeds;
      } catch (err) {
        // Try next path
      }
    }
    
    console.log('[mcp-crawler] No seed file found, using empty list');
    return [];
  } catch (err) {
    console.error('[mcp-crawler] Failed to load seeds:', err);
    return [];
  }
}

// ============================================
// Crawl Logic
// ============================================

let crawlRunning = false;

async function runCrawl() {
  if (crawlRunning) {
    console.log('[mcp-crawler] Crawl already running, skipping');
    return;
  }
  
  crawlRunning = true;
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  const startTime = Date.now();
  
  console.log(`[mcp-crawler] Starting crawl run (trace_id: ${traceId})`);
  
  try {
    const seeds = await loadMcpSeeds();
    
    const results = await Promise.all(
      seeds.map(seed => crawlLimit(() => crawlMcpServer(seed, traceId)))
    );
    
    const success = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;
    const duration = Date.now() - startTime;
    
    console.log(`[mcp-crawler] Crawl completed: ${success} success, ${failed} failed, ${duration}ms`);
    
    mcpCrawlRunsTotal.inc({ status: 'success' });
    mcpLastRunTimestamp.set(Date.now() / 1000);
    
    return { total: seeds.length, success, failed, duration };
    
  } catch (err) {
    console.error('[mcp-crawler] Crawl failed:', err);
    mcpCrawlRunsTotal.inc({ status: 'failed' });
    throw err;
  } finally {
    crawlRunning = false;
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

app.post('/crawl', async (req, res) => {
  try {
    const result = await runCrawl();
    res.json({ status: 'completed', ...result });
  } catch (err) {
    res.status(500).json({ status: 'failed', error: err.message });
  }
});

app.get('/status', (req, res) => {
  res.json({
    running: crawlRunning,
    lastRun: mcpLastRunTimestamp.hashMap['']?.value * 1000 || null,
  });
});

// ============================================
// Main
// ============================================

async function main() {
  console.log(`[${config.serviceName}] Starting v${config.serviceVersion}...`);
  
  await connectNats();
  
  try {
    await pool.query('SELECT 1');
    console.log('[mcp-crawler] Connected to Postgres');
  } catch (err) {
    console.error('[mcp-crawler] Postgres connection failed:', err);
    throw err;
  }
  
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[${config.serviceName}] HTTP server listening on :${config.port}`);
  });
  
  if (config.crawlOnStartup) {
    setTimeout(async () => {
      try {
        await runCrawl();
      } catch (err) {
        console.error('[mcp-crawler] Initial crawl failed:', err);
      }
    }, 5000);
  }
  
  setInterval(async () => {
    try {
      await runCrawl();
    } catch (err) {
      console.error('[mcp-crawler] Scheduled crawl failed:', err);
    }
  }, config.crawlIntervalMs);
}

main().catch(err => {
  console.error('[mcp-crawler] Fatal error:', err);
  process.exit(1);
});
