/**
 * k6 Uncached Search Load Test
 * 
 * Tests search performance with cache misses (unique queries)
 * 
 * Run: k6 run load-tests/k6/search_uncached.js
 * Smoke: k6 run --duration 30s --vus 10 load-tests/k6/search_uncached.js
 * 
 * Thresholds:
 * - p95 < 500ms
 * - error rate < 1%
 */

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// Custom metrics
const searchLatency = new Trend('uncached_search_latency', true);
const errorRate = new Rate('uncached_error_rate');
const successCount = new Counter('uncached_success_count');

// Configuration
const BASE_URL = __ENV.SEARCH_API_URL || 'http://localhost:8080';

// Generate unique query to bypass cache
function uniqueQuery() {
  return `uncached_${Date.now()}_${Math.random().toString(36).substring(7)}`;
}

export const options = {
  scenarios: {
    uncached_load: {
      executor: 'constant-arrival-rate',
      rate: __ENV.RPS ? parseInt(__ENV.RPS) : 200,
      timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 50,
      maxVUs: 100,
    },
  },
  
  thresholds: {
    'uncached_search_latency': [
      'p(95)<500',  // p95 < 500ms
      'p(99)<800',  // p99 < 800ms
      'avg<300',    // avg < 300ms
    ],
    'uncached_error_rate': ['rate<0.01'],
    'http_req_failed': ['rate<0.01'],
    'http_req_duration': ['p(95)<500'],
  },
};

export function setup() {
  console.log(`=== Uncached Search Load Test ===`);
  console.log(`Target: ${BASE_URL}`);
  console.log(`Rate: ${__ENV.RPS || 200} RPS`);
  console.log(`Duration: ${__ENV.DURATION || '2m'}`);
  
  // Health check
  const health = http.get(`${BASE_URL}/health`);
  check(health, { 'health ok': (r) => r.status === 200 });
  
  return { baseUrl: BASE_URL };
}

export default function(data) {
  const query = uniqueQuery();
  const url = `${data.baseUrl}/search?q=${encodeURIComponent(query)}&limit=10`;
  
  const start = Date.now();
  const res = http.get(url, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'uncached_search' },
  });
  const duration = Date.now() - start;
  
  searchLatency.add(duration);
  
  const success = check(res, {
    'status 200': (r) => r.status === 200,
    'valid json': (r) => {
      try {
        JSON.parse(r.body);
        return true;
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
}

export function teardown(data) {
  console.log('\n=== Uncached Search Test Complete ===');
}
