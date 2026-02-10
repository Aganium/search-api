/**
 * k6 Faceted Search Load Test
 * 
 * Tests /search/faceted endpoint with aggregations
 * 
 * Run: k6 run load-tests/k6/search_faceted.js
 * Smoke: k6 run --duration 30s --vus 10 load-tests/k6/search_faceted.js
 * 
 * Thresholds:
 * - p95 < 300ms
 * - error rate < 1%
 */

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// Custom metrics
const searchLatency = new Trend('faceted_search_latency', true);
const errorRate = new Rate('faceted_error_rate');
const successCount = new Counter('faceted_success_count');

// Configuration
const BASE_URL = __ENV.SEARCH_API_URL || 'http://localhost:8080';

// Queries for faceted search
const QUERIES = [
  'agent',
  'mcp',
  'tool',
  'api',
  'weather',
  '*',  // All documents
];

export const options = {
  scenarios: {
    faceted_load: {
      executor: 'constant-arrival-rate',
      rate: __ENV.RPS ? parseInt(__ENV.RPS) : 100,
      timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 30,
      maxVUs: 50,
    },
  },
  
  thresholds: {
    'faceted_search_latency': [
      'p(95)<300',  // p95 < 300ms
      'p(99)<500',  // p99 < 500ms
      'avg<150',    // avg < 150ms
    ],
    'faceted_error_rate': ['rate<0.01'],
    'http_req_failed': ['rate<0.01'],
    'http_req_duration': ['p(95)<300'],
  },
};

export function setup() {
  console.log(`=== Faceted Search Load Test ===`);
  console.log(`Target: ${BASE_URL}`);
  console.log(`Rate: ${__ENV.RPS || 100} RPS`);
  console.log(`Duration: ${__ENV.DURATION || '2m'}`);
  
  // Health check
  const health = http.get(`${BASE_URL}/health`);
  check(health, { 'health ok': (r) => r.status === 200 });
  
  // Warm cache
  console.log('Warming cache...');
  for (const q of QUERIES) {
    http.get(`${BASE_URL}/search/faceted?q=${encodeURIComponent(q)}&limit=20`);
  }
  
  return { baseUrl: BASE_URL };
}

export default function(data) {
  const query = QUERIES[Math.floor(Math.random() * QUERIES.length)];
  const url = `${data.baseUrl}/search/faceted?q=${encodeURIComponent(query)}&limit=20`;
  
  const start = Date.now();
  const res = http.get(url, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'faceted_search' },
  });
  const duration = Date.now() - start;
  
  searchLatency.add(duration);
  
  const success = check(res, {
    'status 200': (r) => r.status === 200,
    'has facets': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.facets !== undefined || 
               body.counts_by_type !== undefined ||
               body.results !== undefined;
      } catch {
        return false;
      }
    },
    'has type counts': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.counts_by_type !== undefined || body.facets?.type !== undefined;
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
  console.log('\n=== Faceted Search Test Complete ===');
}
