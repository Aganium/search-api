/**
 * Resource Crawler Service
 * 
 * Plugin-based crawler for agent-useful resources:
 * - OpenAPI specs
 * - Git repositories
 * - Prompt packs
 * - Workflows (n8n, langchain)
 * 
 * Safety limits:
 * - timeout: 10s per fetch
 * - max payload: 512KB
 * - concurrency: 10
 * - strict redaction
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

// Import plugins
import { openapiPlugin } from './plugins/openapi.js';
import { repoPlugin } from './plugins/repo.js';
import { promptPackPlugin } from './plugins/prompt_pack.js';
import { workflowPlugin } from './plugins/workflow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'resource-crawler',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8088'),
  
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
  configDir: process.env.CONFIG_DIR || '/app/config',
  requestTimeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '10000'),
  maxResponseBytes: parseInt(process.env.MAX_RESPONSE_BYTES || '524288'),
  maxConcurrency: parseInt(process.env.MAX_CONCURRENCY || '10'),
  crawlIntervalMs: parseInt(process.env.CRAWL_INTERVAL_MS || '600000'), // 10 min
  crawlOnStartup: process.env.CRAWL_ON_STARTUP !== 'false',
};

const crawlLimit = pLimit(config.maxConcurrency);

// Register plugins
const plugins = [
  { name: 'openapi', handler: openapiPlugin, seedFile: 'openapi_seeds.json' },
  { name: 'repo', handler: repoPlugin, seedFile: 'repo_seeds.json' },
  { name: 'prompt_pack', handler: promptPackPlugin, seedFile: 'prompt_seeds.json' },
  { name: 'workflow', handler: workflowPlugin, seedFile: 'workflow_seeds.json' },
];

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const resourceCrawlRunsTotal = new Counter({
  name: 'resource_crawl_runs_total',
  help: 'Total resource crawl runs',
  labelNames: ['status'],
  registers: [registry],
});

const resourcesDiscoveredTotal = new Counter({
  name: 'resources_discovered_total',
  help: 'Total resources discovered',
  labelNames: ['resource_type'],
  registers: [registry],
});

const resourceCrawlErrorsTotal = new Counter({
  name: 'resource_crawl_errors_total',
  help: 'Total resource crawl errors',
  labelNames: ['resource_type', 'error_code'],
  registers: [registry],
});

const resourceLastRunTimestamp = new Gauge({
  name: 'resource_last_run_timestamp',
  help: 'Timestamp of last resource crawl run',
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

async function upsertResourceRaw(resourceType, sourceUrl, source, sourceMetadata, fetchedData, success, error) {
  const query = `
    INSERT INTO resources_raw (resource_type, source_url, source, source_metadata, fetched_data, fetch_success, fetch_error, fetched_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
    ON CONFLICT (source_url) DO UPDATE SET
      resource_type = EXCLUDED.resource_type,
      source = EXCLUDED.source,
      source_metadata = EXCLUDED.source_metadata,
      fetched_data = EXCLUDED.fetched_data,
      fetch_success = EXCLUDED.fetch_success,
      fetch_error = EXCLUDED.fetch_error,
      fetched_at = NOW(),
      updated_at = NOW()
    RETURNING id
  `;
  const result = await pool.query(query, [
    resourceType,
    sourceUrl,
    source,
    JSON.stringify(sourceMetadata),
    JSON.stringify(fetchedData),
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
    console.log(`[resource-crawler] Connected to NATS at ${config.natsUrl}`);
    
    js = nc.jetstream();
    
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
    console.error('[resource-crawler] NATS connection failed:', err);
    throw err;
  }
}

async function publishResourceDiscovered(resourceData, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: resourceData,
  };
  
  await js.publish('resource.discovered', jc.encode(event));
  console.log(`[resource-crawler] Published resource.discovered for ${resourceData.source_url}`);
}

// ============================================
// Utility Functions
// ============================================

export async function fetchWithTimeout(url, timeoutMs = config.requestTimeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'Accept': 'application/json, text/plain, */*' },
    });
    clearTimeout(timeout);
    return response;
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

export function redactSecrets(text) {
  if (!text) return text;
  // Redact common secret patterns
  return text
    .replace(/(?:api[_-]?key|token|secret|password|auth)[=:]\s*["']?[\w-]{20,}["']?/gi, '[REDACTED]')
    .replace(/Bearer\s+[\w-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[a-zA-Z0-9]{20,}/g, '[REDACTED]')
    .replace(/ghp_[a-zA-Z0-9]{36}/g, '[REDACTED]')
    .replace(/gho_[a-zA-Z0-9]{36}/g, '[REDACTED]');
}

export function truncateText(text, maxLength = 200000) {
  if (!text || text.length <= maxLength) return text;
  return text.substring(0, maxLength) + '... [TRUNCATED]';
}

// ============================================
// Seed Loading
// ============================================

async function loadSeeds(seedFile) {
  try {
    const paths = [
      path.join(config.configDir, seedFile),
      path.join(__dirname, '../../config', seedFile),
      path.join('/config', seedFile),
    ];
    
    for (const seedPath of paths) {
      try {
        const content = await fs.readFile(seedPath, 'utf-8');
        const seeds = JSON.parse(content);
        console.log(`[resource-crawler] Loaded ${seeds.length} seeds from ${seedPath}`);
        return seeds;
      } catch (err) {
        // Try next path
      }
    }
    
    return [];
  } catch (err) {
    console.error(`[resource-crawler] Failed to load seeds from ${seedFile}:`, err);
    return [];
  }
}

// ============================================
// Plugin Execution
// ============================================

async function runPlugin(plugin, traceId) {
  console.log(`[resource-crawler] Running plugin: ${plugin.name}`);
  
  const seeds = await loadSeeds(plugin.seedFile);
  if (seeds.length === 0) {
    console.log(`[resource-crawler] No seeds for ${plugin.name}`);
    return { plugin: plugin.name, total: 0, success: 0, failed: 0 };
  }
  
  const results = await Promise.all(
    seeds.map(seed => crawlLimit(async () => {
      try {
        const result = await plugin.handler(seed, {
          fetchWithTimeout,
          redactSecrets,
          truncateText,
          maxResponseBytes: config.maxResponseBytes,
          requestTimeoutMs: config.requestTimeoutMs,
        });
        
        if (result) {
          // Upsert to database
          await upsertResourceRaw(
            result.resource_type,
            result.source_url,
            'resource-crawler',
            { plugin: plugin.name, seed },
            result.data || {},
            result.success,
            result.error_code
          );
          
          // Publish event
          await publishResourceDiscovered(result, traceId);
          
          if (result.success) {
            resourcesDiscoveredTotal.inc({ resource_type: result.resource_type });
          } else {
            resourceCrawlErrorsTotal.inc({ 
              resource_type: result.resource_type, 
              error_code: result.error_code || 'UNKNOWN' 
            });
          }
          
          return result;
        }
      } catch (err) {
        console.error(`[resource-crawler] Plugin ${plugin.name} error:`, err.message);
        resourceCrawlErrorsTotal.inc({ 
          resource_type: plugin.name, 
          error_code: 'PLUGIN_ERROR' 
        });
        return { success: false };
      }
    }))
  );
  
  const success = results.filter(r => r?.success).length;
  const failed = results.filter(r => r && !r.success).length;
  
  return { plugin: plugin.name, total: seeds.length, success, failed };
}

// ============================================
// Crawl Logic
// ============================================

let crawlRunning = false;

async function runCrawl() {
  if (crawlRunning) {
    console.log('[resource-crawler] Crawl already running, skipping');
    return;
  }
  
  crawlRunning = true;
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  const startTime = Date.now();
  
  console.log(`[resource-crawler] Starting crawl run (trace_id: ${traceId})`);
  
  try {
    const results = [];
    
    for (const plugin of plugins) {
      const result = await runPlugin(plugin, traceId);
      results.push(result);
    }
    
    const duration = Date.now() - startTime;
    const totalSuccess = results.reduce((sum, r) => sum + r.success, 0);
    const totalFailed = results.reduce((sum, r) => sum + r.failed, 0);
    
    console.log(`[resource-crawler] Crawl completed: ${totalSuccess} success, ${totalFailed} failed, ${duration}ms`);
    
    resourceCrawlRunsTotal.inc({ status: 'success' });
    resourceLastRunTimestamp.set(Date.now() / 1000);
    
    return { results, totalSuccess, totalFailed, duration };
    
  } catch (err) {
    console.error('[resource-crawler] Crawl failed:', err);
    resourceCrawlRunsTotal.inc({ status: 'failed' });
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

app.post('/crawl/:plugin', async (req, res) => {
  try {
    const pluginName = req.params.plugin;
    const plugin = plugins.find(p => p.name === pluginName);
    if (!plugin) {
      return res.status(404).json({ error: `Plugin ${pluginName} not found` });
    }
    const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
    const result = await runPlugin(plugin, traceId);
    res.json({ status: 'completed', ...result });
  } catch (err) {
    res.status(500).json({ status: 'failed', error: err.message });
  }
});

app.get('/plugins', (req, res) => {
  res.json(plugins.map(p => ({ name: p.name, seedFile: p.seedFile })));
});

// ============================================
// Main
// ============================================

async function main() {
  console.log(`[${config.serviceName}] Starting v${config.serviceVersion}...`);
  
  await connectNats();
  
  try {
    await pool.query('SELECT 1');
    console.log('[resource-crawler] Connected to Postgres');
  } catch (err) {
    console.error('[resource-crawler] Postgres connection failed:', err);
    throw err;
  }
  
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[${config.serviceName}] HTTP server listening on :${config.port}`);
    console.log(`[${config.serviceName}] Plugins: ${plugins.map(p => p.name).join(', ')}`);
  });
  
  if (config.crawlOnStartup) {
    setTimeout(async () => {
      try {
        await runCrawl();
      } catch (err) {
        console.error('[resource-crawler] Initial crawl failed:', err);
      }
    }, 8000);
  }
  
  setInterval(async () => {
    try {
      await runCrawl();
    } catch (err) {
      console.error('[resource-crawler] Scheduled crawl failed:', err);
    }
  }, config.crawlIntervalMs);
}

main().catch(err => {
  console.error('[resource-crawler] Fatal error:', err);
  process.exit(1);
});
