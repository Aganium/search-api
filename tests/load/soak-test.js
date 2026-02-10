/**
 * k6 Soak Test for agenium-search
 * 
 * Tests system stability over extended period
 * 
 * Run: k6 run tests/load/soak-test.js --duration 1h
 * 
 * Thresholds:
 * - 1 hour at 100 rps stable
 * - No memory leak (tracked via external monitoring)
 * - Error rate < 1%
 * - p95 latency < 500ms throughout
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter, Gauge } from 'k6/metrics';

// Custom metrics
const searchLatency = new Trend('soak_search_latency', true);
const errorRate = new Rate('soak_error_rate');
const successCount = new Counter('soak_success_count');
const currentRPS = new Gauge('soak_current_rps');

// Configuration
const BASE_URL = __ENV.SEARCH_API_URL || 'http://localhost:8080';
const DURATION = __ENV.DURATION || '1h';
const TARGET_RPS = parseInt(__ENV.TARGET_RPS || '100');

// Mixed queries to simulate realistic load
const QUERIES = [
  // Common queries (60%)
  'agent', 'mcp', 'tool', 'api', 'search', 'dns',
  // Type filters (20%)
  'type:agent', 'type:mcp_server', 'type:tool',
  // Tag searches (10%)
  'tag:weather', 'tag:payment', 'tag:http',
  // Random strings (10% - cache misses)
  () => `random_${Math.random().toString(36).substring(7)}`,
];

export const options = {
  scenarios: {
    soak: {
      executor: 'constant-arrival-rate',
      rate: TARGET_RPS,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 150,
    },
  },
  
  thresholds: {
    // Error rate must stay below 1% throughout
    'soak_error_rate': ['rate<0.01'],
    'http_req_failed': ['rate<0.01'],
    
    // Latency must stay consistent
    'soak_search_latency': [
      'p(95)<500',  // p95 < 500ms
      'p(99)<1000', // p99 < 1s
      'avg<250',    // avg < 250ms
    ],
    
    // No degradation over time
    'http_req_duration': [
      'p(95)<500',
    ],
  },
};

// Periodic stats collection for memory tracking
let statsInterval;
let memoryReadings = [];

export function setup() {
  console.log(`=== Soak Test Configuration ===`);
  console.log(`Target URL: ${BASE_URL}`);
  console.log(`Duration: ${DURATION}`);
  console.log(`Target RPS: ${TARGET_RPS}`);
  console.log(`================================\n`);
  
  // Verify service is healthy
  const health = http.get(`${BASE_URL}/health`);
  if (health.status !== 200) {
    throw new Error(`Health check failed: ${health.status}`);
  }
  
  // Get initial stats
  const stats = http.get(`${BASE_URL}/stats`);
  console.log(`Initial stats: ${stats.body}`);
  
  return { 
    baseUrl: BASE_URL,
    startTime: Date.now(),
  };
}

export default function(data) {
  // Select query (weighted distribution)
  const rand = Math.random();
  let query;
  
  if (rand < 0.6) {
    // Common queries (cached)
    query = QUERIES[Math.floor(Math.random() * 6)];
  } else if (rand < 0.8) {
    // Type filters
    query = QUERIES[6 + Math.floor(Math.random() * 3)];
  } else if (rand < 0.9) {
    // Tag searches
    query = QUERIES[9 + Math.floor(Math.random() * 3)];
  } else {
    // Random (cache miss)
    query = QUERIES[12]();
  }
  
  // Execute search
  const start = Date.now();
  const res = http.get(`${data.baseUrl}/search?q=${encodeURIComponent(query)}&limit=10`, {
    headers: { 'Accept': 'application/json' },
    timeout: '10s',
  });
  const duration = Date.now() - start;
  
  // Record metrics
  searchLatency.add(duration);
  
  const success = check(res, {
    'status 200': (r) => r.status === 200,
    'valid response': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.results !== undefined || body.error === undefined;
      } catch {
        return false;
      }
    },
    'latency ok': () => duration < 1000,
  });
  
  if (success) {
    successCount.add(1);
  }
  errorRate.add(!success);
  
  // Log periodic stats (every ~1000 requests)
  if (Math.random() < 0.001) {
    const elapsed = Math.floor((Date.now() - data.startTime) / 1000 / 60);
    console.log(`[${elapsed}m] Sample latency: ${duration}ms`);
  }
}

export function teardown(data) {
  const totalTime = Math.floor((Date.now() - data.startTime) / 1000);
  
  console.log(`\n=== Soak Test Complete ===`);
  console.log(`Total duration: ${totalTime}s`);
  
  // Get final stats
  const stats = http.get(`${data.baseUrl}/stats`);
  console.log(`Final stats: ${stats.body}`);
  
  // Check for memory leak indicators via /stats if available
  try {
    const statsData = JSON.parse(stats.body);
    if (statsData.memory) {
      console.log(`Memory usage: ${JSON.stringify(statsData.memory)}`);
    }
  } catch (e) {
    // Stats might not have memory info
  }
  
  console.log(`===========================\n`);
}
