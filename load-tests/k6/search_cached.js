/**
 * k6 Cached Search Load Test
 * 
 * Tests search performance with cache hits (repeated queries)
 * 
 * Run: k6 run load-tests/k6/search_cached.js
 * Smoke: k6 run --duration 30s --vus 10 load-tests/k6/search_cached.js
 * 
 * Thresholds:
 * - p95 < 200ms
 * - error rate < 1%
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// Custom metrics
const searchLatency = new Trend('cached_search_latency', true);
const errorRate = new Rate('cached_error_rate');
const successCount = new Counter('cached_success_count');

// Configuration
const BASE_URL = __ENV.SEARCH_API_URL || 'http://localhost:8080';

// Common queries that will hit cache
const CACHED_QUERIES = [
  'agent',
  'mcp',
  'tool',
  'api',
  'weather',
  'dns',
  'payment',
  'search',
  'type:agent',
  'type:mcp_server',
];

export const options = {
  scenarios: {
    cached_load: {
      executor: 'constant-arrival-rate',
      rate: __ENV.RPS ? parseInt(__ENV.RPS) : 500,
      timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 100,
      maxVUs: 200,
    },
  },
  
  thresholds: {
    'cached_search_latency': [
      'p(95)<200',  // p95 < 200ms
      'p(99)<400',  // p99 < 400ms
      'avg<100',    // avg < 100ms
    ],
    'cached_error_rate': ['rate<0.01'],
    'http_req_failed': ['rate<0.01'],
    'http_req_duration': ['p(95)<200'],
  },
};

export function setup() {
  console.log(`=== Cached Search Load Test ===`);
  console.log(`Target: ${BASE_URL}`);
  console.log(`Rate: ${__ENV.RPS || 500} RPS`);
  console.log(`Duration: ${__ENV.DURATION || '2m'}`);
  
  // Health check
  const health = http.get(`${BASE_URL}/health`);
  check(health, { 'health ok': (r) => r.status === 200 });
  
  // Warm cache
  console.log('Warming cache...');
  for (const q of CACHED_QUERIES) {
    http.get(`${BASE_URL}/search?q=${encodeURIComponent(q)}&limit=10`);
  }
  
  return { baseUrl: BASE_URL };
}

export default function(data) {
  const query = CACHED_QUERIES[Math.floor(Math.random() * CACHED_QUERIES.length)];
  const url = `${data.baseUrl}/search?q=${encodeURIComponent(query)}&limit=10`;
  
  const start = Date.now();
  const res = http.get(url, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'cached_search' },
  });
  const duration = Date.now() - start;
  
  searchLatency.add(duration);
  
  const success = check(res, {
    'status 200': (r) => r.status === 200,
    'has results': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.results !== undefined;
      } catch {
        return false;
      }
    },
    'latency ok': () => duration < 500,
  });
  
  if (success) {
    successCount.add(1);
  }
  errorRate.add(!success);
}

export function teardown(data) {
  console.log('\n=== Cached Search Test Complete ===');
}
