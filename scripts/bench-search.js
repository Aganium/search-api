#!/usr/bin/env node
/**
 * Search Benchmark Script
 * 
 * Runs 200 queries against /search and /search/faceted
 * Reports p50, p95, p99 latency and cache hit rate
 */

const SEARCH_API_URL = process.env.SEARCH_API_URL || 'http://localhost:8080';

// Test queries
const QUERIES = [
  'agent',
  'mcp server',
  'code generation',
  'api',
  'workflow',
  'repository',
  'ai assistant',
  'llm',
  'claude',
  'openai',
  'tool',
  'python',
  'javascript',
  'docker',
  'kubernetes',
  'database',
  'search',
  'chat',
  'image',
  'text',
];

// Helpers
async function request(url) {
  const start = Date.now();
  try {
    const response = await fetch(url);
    const data = await response.json();
    const clientLatency = Date.now() - start;
    return {
      success: true,
      clientLatency,
      serverLatency: data.latency_ms || clientLatency,
      cached: data.cached || false,
      resultCount: data.results?.length || 0,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message,
      clientLatency: Date.now() - start,
    };
  }
}

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function formatMs(ms) {
  return `${ms.toFixed(1)}ms`;
}

async function runBenchmark() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('         Search API Benchmark - 200 queries');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`Target: ${SEARCH_API_URL}`);
  console.log('');
  
  const results = {
    search: { latencies: [], cacheHits: 0, cacheMisses: 0, errors: 0 },
    faceted: { latencies: [], cacheHits: 0, cacheMisses: 0, errors: 0 },
  };
  
  const totalQueries = 200;
  const queriesPerEndpoint = totalQueries / 2;
  
  // Warm up (5 requests)
  console.log('Warming up...');
  for (let i = 0; i < 5; i++) {
    await request(`${SEARCH_API_URL}/search?q=${QUERIES[i % QUERIES.length]}`);
    await request(`${SEARCH_API_URL}/search/faceted?q=${QUERIES[i % QUERIES.length]}`);
  }
  
  // Run /search benchmark
  console.log('\nRunning /search benchmark...');
  for (let i = 0; i < queriesPerEndpoint; i++) {
    const query = QUERIES[i % QUERIES.length];
    const result = await request(`${SEARCH_API_URL}/search?q=${encodeURIComponent(query)}`);
    
    if (result.success) {
      results.search.latencies.push(result.serverLatency);
      if (result.cached) {
        results.search.cacheHits++;
      } else {
        results.search.cacheMisses++;
      }
    } else {
      results.search.errors++;
    }
    
    // Progress
    if ((i + 1) % 20 === 0) {
      process.stdout.write(`  ${i + 1}/${queriesPerEndpoint}\r`);
    }
  }
  console.log(`  ${queriesPerEndpoint}/${queriesPerEndpoint} complete`);
  
  // Run /search/faceted benchmark
  console.log('\nRunning /search/faceted benchmark...');
  for (let i = 0; i < queriesPerEndpoint; i++) {
    const query = QUERIES[i % QUERIES.length];
    const result = await request(`${SEARCH_API_URL}/search/faceted?q=${encodeURIComponent(query)}`);
    
    if (result.success) {
      results.faceted.latencies.push(result.serverLatency);
      if (result.cached) {
        results.faceted.cacheHits++;
      } else {
        results.faceted.cacheMisses++;
      }
    } else {
      results.faceted.errors++;
    }
    
    // Progress
    if ((i + 1) % 20 === 0) {
      process.stdout.write(`  ${i + 1}/${queriesPerEndpoint}\r`);
    }
  }
  console.log(`  ${queriesPerEndpoint}/${queriesPerEndpoint} complete`);
  
  // Calculate stats
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('                         RESULTS');
  console.log('═══════════════════════════════════════════════════════════════');
  
  for (const [endpoint, data] of Object.entries(results)) {
    if (data.latencies.length === 0) {
      console.log(`\n/${endpoint}: No successful requests`);
      continue;
    }
    
    const p50 = percentile(data.latencies, 50);
    const p95 = percentile(data.latencies, 95);
    const p99 = percentile(data.latencies, 99);
    const avg = data.latencies.reduce((a, b) => a + b, 0) / data.latencies.length;
    const min = Math.min(...data.latencies);
    const max = Math.max(...data.latencies);
    
    const totalRequests = data.cacheHits + data.cacheMisses;
    const cacheHitRate = totalRequests > 0 ? (data.cacheHits / totalRequests * 100).toFixed(1) : 0;
    
    console.log(`\n/${endpoint}:`);
    console.log(`  Requests: ${totalRequests} success, ${data.errors} errors`);
    console.log(`  Latency:`);
    console.log(`    min:  ${formatMs(min)}`);
    console.log(`    p50:  ${formatMs(p50)}`);
    console.log(`    p95:  ${formatMs(p95)}`);
    console.log(`    p99:  ${formatMs(p99)}`);
    console.log(`    max:  ${formatMs(max)}`);
    console.log(`    avg:  ${formatMs(avg)}`);
    console.log(`  Cache:`);
    console.log(`    hits:     ${data.cacheHits}`);
    console.log(`    misses:   ${data.cacheMisses}`);
    console.log(`    hit rate: ${cacheHitRate}%`);
  }
  
  // Combined stats
  const allLatencies = [...results.search.latencies, ...results.faceted.latencies];
  if (allLatencies.length > 0) {
    const combinedP95 = percentile(allLatencies, 95);
    const totalHits = results.search.cacheHits + results.faceted.cacheHits;
    const totalMisses = results.search.cacheMisses + results.faceted.cacheMisses;
    const combinedHitRate = (totalHits / (totalHits + totalMisses) * 100).toFixed(1);
    
    console.log('\n───────────────────────────────────────────────────────────────');
    console.log('                       COMBINED');
    console.log('───────────────────────────────────────────────────────────────');
    console.log(`  Total requests: ${allLatencies.length}`);
    console.log(`  p95 latency:    ${formatMs(combinedP95)}`);
    console.log(`  Cache hit rate: ${combinedHitRate}%`);
  }
  
  console.log('\n═══════════════════════════════════════════════════════════════\n');
}

runBenchmark().catch(err => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
