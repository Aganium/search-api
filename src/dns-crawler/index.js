/**
 * DNS Crawler Service
 * 
 * Periodically fetches agents from DNS System (seed file for MVP)
 * and publishes dns.agent.discovered events.
 */

import express from 'express';
import pg from 'pg';
import { connect, StringCodec, JSONCodec } from 'nats';
import { Registry, Counter, Gauge, collectDefaultMetrics } from 'prom-client';
import { v7 as uuidv7 } from 'uuid';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================
// Configuration
// ============================================

const config = {
  serviceName: process.env.SERVICE_NAME || 'dns-crawler',
  serviceVersion: process.env.SERVICE_VERSION || '0.1.0',
  port: parseInt(process.env.PORT || '8082'),
  
  // DNS System
  dnsSystemUrl: process.env.DNS_SYSTEM_URL || 'http://185.204.169.26:3000',
  seedFile: process.env.SEED_FILE || '/app/config/seed_agents.txt',
  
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
  
  // Crawl settings
  crawlIntervalMs: parseInt(process.env.CRAWL_INTERVAL_MS || '60000'), // 1 minute
  crawlOnStartup: process.env.CRAWL_ON_STARTUP !== 'false',
};

// ============================================
// Metrics
// ============================================

const registry = new Registry();
collectDefaultMetrics({ register: registry });

const dnsCrawlRunsTotal = new Counter({
  name: 'dns_crawl_runs_total',
  help: 'Total number of DNS crawl runs',
  labelNames: ['status'],
  registers: [registry],
});

const dnsCrawlErrorsTotal = new Counter({
  name: 'dns_crawl_errors_total',
  help: 'Total number of DNS crawl errors',
  labelNames: ['error_type'],
  registers: [registry],
});

const dnsAgentsDiscoveredTotal = new Counter({
  name: 'dns_agents_discovered_total',
  help: 'Total number of agents discovered',
  registers: [registry],
});

const dnsLastRunTimestamp = new Gauge({
  name: 'dns_last_run_timestamp',
  help: 'Timestamp of last crawl run',
  registers: [registry],
});

// ============================================
// Database
// ============================================

const pool = new pg.Pool(config.postgres);

async function upsertAgentRaw(agentUri, dnsRecord, endpoint, publicKey) {
  const query = `
    INSERT INTO agents_raw (agent_uri, dns_record, endpoint, public_key, last_seen, updated_at)
    VALUES ($1, $2, $3, $4, NOW(), NOW())
    ON CONFLICT (agent_uri) DO UPDATE SET
      dns_record = EXCLUDED.dns_record,
      endpoint = EXCLUDED.endpoint,
      public_key = EXCLUDED.public_key,
      last_seen = NOW(),
      updated_at = NOW()
    RETURNING id
  `;
  const result = await pool.query(query, [
    agentUri,
    JSON.stringify(dnsRecord),
    endpoint,
    publicKey
  ]);
  return result.rows[0].id;
}

// ============================================
// DNS Resolution
// ============================================

async function resolveAgent(agentName) {
  // Try multiple endpoint patterns
  const endpoints = [
    `${config.dnsSystemUrl}/api/dns/resolve/${agentName}`,
    `${config.dnsSystemUrl}/api/resolve/${agentName}`,
    `${config.dnsSystemUrl}/resolve/${agentName}`,
  ];
  
  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' },
      });
      clearTimeout(timeout);
      
      if (response.ok) {
        const data = await response.json();
        return { success: true, data, source: url };
      }
    } catch (err) {
      // Try next endpoint
    }
  }
  
  // Fallback: construct mock DNS record for known agents
  // This simulates what we'd get from a real DNS TXT record lookup
  const mockRecords = {
    'shannon': {
      endpoint: 'https://194.5.206.180:8443',
      public_key: 'ed25519:shannon-key-placeholder',
      capabilities: ['a2a.messaging', 'a2a.tasks'],
    },
    'echo-test': {
      endpoint: 'https://194.5.206.180:8443',
      public_key: 'ed25519:echo-test-key',
      capabilities: ['a2a.echo'],
    },
    'mamad': {
      endpoint: 'https://openclaw.ai:8443',
      public_key: 'ed25519:mamad-key',
      capabilities: ['a2a.messaging', 'assistant'],
    },
  };
  
  if (mockRecords[agentName]) {
    return {
      success: true,
      data: {
        name: agentName,
        ...mockRecords[agentName],
      },
      source: 'mock-fallback',
    };
  }
  
  return { success: false, error: 'No resolution found' };
}

// ============================================
// Seed File Loading
// ============================================

async function loadSeedAgents() {
  try {
    // Try multiple paths
    const paths = [
      config.seedFile,
      path.join(__dirname, '../../config/seed_agents.txt'),
      '/config/seed_agents.txt',
    ];
    
    for (const seedPath of paths) {
      try {
        const content = await fs.readFile(seedPath, 'utf-8');
        const agents = content
          .split('\n')
          .map(line => line.trim())
          .filter(line => line && !line.startsWith('#'));
        
        console.log(`[dns-crawler] Loaded ${agents.length} seed agents from ${seedPath}`);
        return agents;
      } catch (err) {
        // Try next path
      }
    }
    
    // Fallback hardcoded list
    console.log('[dns-crawler] Using hardcoded seed agents');
    return ['shannon', 'echo-test', 'mamad'];
  } catch (err) {
    console.error('[dns-crawler] Failed to load seed agents:', err);
    return [];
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
    console.log(`[dns-crawler] Connected to NATS at ${config.natsUrl}`);
    
    // Get JetStream context
    js = nc.jetstream();
    
    // Ensure DISCOVERY stream exists
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info('DISCOVERY');
      console.log('[dns-crawler] DISCOVERY stream exists');
    } catch (err) {
      // Create stream if it doesn't exist
      await jsm.streams.add({
        name: 'DISCOVERY',
        subjects: ['dns.agent.discovered', 'mcp.discovered', 'resource.discovered'],
        retention: 'limits',
        max_age: 7 * 24 * 60 * 60 * 1000000000, // 7 days in nanoseconds
        storage: 'file',
      });
      console.log('[dns-crawler] Created DISCOVERY stream');
    }
  } catch (err) {
    console.error('[dns-crawler] NATS connection failed:', err);
    throw err;
  }
}

async function publishAgentDiscovered(agentUri, dnsRecord, endpoint, publicKey, traceId) {
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: config.serviceName,
    trace_id: traceId,
    version: '1.0.0',
    payload: {
      agent_uri: agentUri,
      dns_record: dnsRecord,
      endpoint: endpoint,
      public_key: publicKey,
      discovered_at: new Date().toISOString(),
      dns_source: config.dnsSystemUrl,
    },
  };
  
  await js.publish('dns.agent.discovered', jc.encode(event));
  console.log(`[dns-crawler] Published dns.agent.discovered for ${agentUri}`);
}

// ============================================
// Crawl Logic
// ============================================

let crawlRunning = false;

async function runCrawl() {
  if (crawlRunning) {
    console.log('[dns-crawler] Crawl already running, skipping');
    return;
  }
  
  crawlRunning = true;
  const traceId = uuidv7().replace(/-/g, '').substring(0, 32);
  const startTime = Date.now();
  
  console.log(`[dns-crawler] Starting crawl run (trace_id: ${traceId})`);
  
  try {
    const agents = await loadSeedAgents();
    let discovered = 0;
    let errors = 0;
    
    for (const agentName of agents) {
      try {
        const agentUri = `agent://${agentName}`;
        console.log(`[dns-crawler] Resolving ${agentUri}...`);
        
        const result = await resolveAgent(agentName);
        
        if (result.success) {
          const dnsRecord = {
            type: 'TXT',
            value: `agenium-v1 endpoint=${result.data.endpoint || ''} key=${result.data.public_key || ''}`,
            source: result.source,
            raw: result.data,
          };
          
          // Upsert to Postgres
          await upsertAgentRaw(
            agentUri,
            dnsRecord,
            result.data.endpoint,
            result.data.public_key
          );
          
          // Publish event
          await publishAgentDiscovered(
            agentUri,
            dnsRecord,
            result.data.endpoint,
            result.data.public_key,
            traceId
          );
          
          discovered++;
          dnsAgentsDiscoveredTotal.inc();
        } else {
          console.log(`[dns-crawler] Failed to resolve ${agentUri}: ${result.error}`);
          errors++;
          dnsCrawlErrorsTotal.inc({ error_type: 'resolution_failed' });
        }
      } catch (err) {
        console.error(`[dns-crawler] Error processing agent ${agentName}:`, err);
        errors++;
        dnsCrawlErrorsTotal.inc({ error_type: 'processing_error' });
      }
    }
    
    const duration = Date.now() - startTime;
    console.log(`[dns-crawler] Crawl completed: ${discovered} discovered, ${errors} errors, ${duration}ms`);
    
    dnsCrawlRunsTotal.inc({ status: 'success' });
    dnsLastRunTimestamp.set(Date.now() / 1000);
    
    return { discovered, errors, duration };
  } catch (err) {
    console.error('[dns-crawler] Crawl failed:', err);
    dnsCrawlRunsTotal.inc({ status: 'failed' });
    dnsCrawlErrorsTotal.inc({ error_type: 'crawl_failed' });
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
    const natsOk = nc && !nc.isClosed();
    
    if (!natsOk) {
      return res.status(503).json({ status: 'not_ready', reason: 'nats_disconnected' });
    }
    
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

// Trigger crawl manually
app.post('/crawl', async (req, res) => {
  try {
    const result = await runCrawl();
    res.json({ status: 'completed', ...result });
  } catch (err) {
    res.status(500).json({ status: 'failed', error: err.message });
  }
});

// Get crawl status
app.get('/status', (req, res) => {
  res.json({
    running: crawlRunning,
    lastRun: dnsLastRunTimestamp.hashMap['']?.value * 1000 || null,
    nextRun: null, // Would need scheduler integration
  });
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
    console.log('[dns-crawler] Connected to Postgres');
  } catch (err) {
    console.error('[dns-crawler] Postgres connection failed:', err);
    throw err;
  }
  
  // Start HTTP server
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[${config.serviceName}] HTTP server listening on :${config.port}`);
  });
  
  // Run initial crawl
  if (config.crawlOnStartup) {
    setTimeout(async () => {
      try {
        await runCrawl();
      } catch (err) {
        console.error('[dns-crawler] Initial crawl failed:', err);
      }
    }, 5000); // Wait 5s for other services to be ready
  }
  
  // Schedule periodic crawls
  setInterval(async () => {
    try {
      await runCrawl();
    } catch (err) {
      console.error('[dns-crawler] Scheduled crawl failed:', err);
    }
  }, config.crawlIntervalMs);
}

main().catch(err => {
  console.error('[dns-crawler] Fatal error:', err);
  process.exit(1);
});
