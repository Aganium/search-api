/**
 * k6 1-Hour Soak Test
 * 
 * Tests system stability over extended period at moderate load
 * 
 * Run: k6 run load-tests/k6/soak_1h.js
 * Quick: k6 run --duration 5m load-tests/k6/soak_1h.js
 * 
 * Thresholds:
 * - 1 hour at 100 RPS stable
 * - p95 latency < 500ms throughout
 * - error rate < 1%
 * - No memory leak (monitor externally)
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter, Gauge } from 'k6/metrics';

// Custom metrics
const searchLatency = new Trend('soak_search_latency', true);
const errorRate = new Rate('soak_error_rate');
const successCount = new Counter('soak_success_count');

// Configuration
const BASE_URL = __ENV.SEARCH_API_URL || 'http://localhost:8080';
const DURATION = __ENV.DURATION || '1h';
const TARGET_RPS = parseInt(__ENV.RPS || '100');

// Mixed queries (realistic distribution)
const QUERIES = [
  // Common (cached) - 60%
  'agent', 'mcp', 'tool', 'api', 'search', 'dns',
  // Type filters - 20%
  'type:agent', 'type:mcp_server', 'type:tool',
  // Tag searches - 10%
  'tag:weather', 'tag:payment', 'tag:http',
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
    'soak_error_rate': ['rate<0.01'],
    'http_req_failed': ['rate<0.01'],
    'soak_search_latency': [
      'p(95)<500',
      'p(99)<1000',
      'avg<250',
    ],
    'http_req_duration': ['p(95)<500'],
  },
};

let startTime;

export function setup() {
  startTime = Date.now();
  
  console.log(`=== 1-Hour Soak Test ===`);
  console.log(`Target: ${BASE_URL}`);
  console.log(`Duration: ${DURATION}`);
  console.log(`Rate: ${TARGET_RPS} RPS`);
  console.log(`========================\n`);
  
  // Health check
  const health = http.get(`${BASE_URL}/health`);
  if (health.status !== 200) {
    throw new Error(`Health check failed: ${health.status}`);
  }
  
  // Get initial stats
  const stats = http.get(`${BASE_URL}/stats`);
  console.log(`Initial stats: ${stats.body}`);
  
  return { baseUrl: BASE_URL, startTime };
}

export default function(data) {
  // Weighted query selection
  const rand = Math.random();
  let query;
  
  if (rand < 0.6) {
    // Common queries (cached) - 60%
    query = QUERIES[Math.floor(Math.random() * 6)];
  } else if (rand < 0.8) {
    // Type filters - 20%
    query = QUERIES[6 + Math.floor(Math.random() * 3)];
  } else if (rand < 0.9) {
    // Tag searches - 10%
    query = QUERIES[9 + Math.floor(Math.random() * 3)];
  } else {
    // Unique queries (cache miss) - 10%
    query = `soak_${Date.now()}_${Math.random().toString(36).substring(7)}`;
  }
  
  const start = Date.now();
  const res = http.get(`${data.baseUrl}/search?q=${encodeURIComponent(query)}&limit=10`, {
    headers: { 'Accept': 'application/json' },
    timeout: '10s',
  });
  const duration = Date.now() - start;
  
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
  
  // Periodic logging (every ~10000 requests at 100 RPS)
  if (Math.random() < 0.0001) {
    const elapsed = Math.floor((Date.now() - data.startTime) / 1000 / 60);
    console.log(`[${elapsed}m] Sample latency: ${duration}ms, status: ${res.status}`);
  }
}

export function teardown(data) {
  const totalTime = Math.floor((Date.now() - data.startTime) / 1000);
  
  console.log(`\n=== Soak Test Complete ===`);
  console.log(`Total duration: ${totalTime}s`);
  
  // Get final stats
  try {
    const stats = http.get(`${data.baseUrl}/stats`);
    console.log(`Final stats: ${stats.body}`);
  } catch (e) {
    console.log(`Could not fetch final stats: ${e}`);
  }
  
  console.log(`===========================\n`);
}
