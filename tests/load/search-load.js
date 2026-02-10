/**
 * k6 Load Test Suite for agenium-search
 * 
 * Run: k6 run tests/load/search-load.js
 * 
 * Scenarios:
 * 1. cached_search - High rate cached queries
 * 2. uncached_search - Lower rate uncached queries
 * 3. faceted_search - Faceted aggregation queries
 * 4. admin_endpoints - Low rate admin checks
 * 
 * Thresholds (Production Baseline):
 * - cached p95 < 200ms at 500 rps
 * - uncached p95 < 500ms at 200 rps
 * - error rate < 1%
 */

import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// Custom metrics
const cachedLatency = new Trend('cached_search_latency', true);
const uncachedLatency = new Trend('uncached_search_latency', true);
const facetedLatency = new Trend('faceted_search_latency', true);
const errorRate = new Rate('error_rate');
const searchCount = new Counter('search_count');

// Configuration
const BASE_URL = __ENV.SEARCH_API_URL || 'http://localhost:8080';

// Test data - search queries
const CACHED_QUERIES = [
  'agent',
  'mcp',
  'tool',
  'api',
  'weather',
  'dns',
  'payment',
  'search',
];

const UNCACHED_QUERIES = [
  `unique_${Date.now()}_${Math.random()}`,
  'rare_capability_xyz',
  'obscure_agent_name',
  'nonexistent_resource',
];

export const options = {
  scenarios: {
    // Scenario 1: Cached searches (high volume)
    cached_search: {
      executor: 'constant-arrival-rate',
      rate: 500, // 500 RPS
      timeUnit: '1s',
      duration: '2m',
      preAllocatedVUs: 100,
      maxVUs: 200,
      exec: 'cachedSearch',
      tags: { scenario: 'cached' },
    },
    
    // Scenario 2: Uncached searches (lower volume)
    uncached_search: {
      executor: 'constant-arrival-rate',
      rate: 200, // 200 RPS
      timeUnit: '1s',
      duration: '2m',
      preAllocatedVUs: 50,
      maxVUs: 100,
      exec: 'uncachedSearch',
      startTime: '30s', // Start after cache warmup
      tags: { scenario: 'uncached' },
    },
    
    // Scenario 3: Faceted searches (moderate volume)
    faceted_search: {
      executor: 'constant-arrival-rate',
      rate: 100, // 100 RPS
      timeUnit: '1s',
      duration: '2m',
      preAllocatedVUs: 30,
      maxVUs: 50,
      exec: 'facetedSearch',
      tags: { scenario: 'faceted' },
    },
    
    // Scenario 4: Admin endpoints (low volume)
    admin_endpoints: {
      executor: 'constant-arrival-rate',
      rate: 10, // 10 RPS
      timeUnit: '1s',
      duration: '2m',
      preAllocatedVUs: 5,
      maxVUs: 10,
      exec: 'adminEndpoints',
      tags: { scenario: 'admin' },
    },
  },
  
  thresholds: {
    // Overall
    'error_rate': ['rate<0.01'], // < 1% errors
    'http_req_failed': ['rate<0.01'],
    
    // Cached searches: p95 < 200ms
    'cached_search_latency': [
      'p(95)<200',
      'p(99)<400',
      'avg<100',
    ],
    
    // Uncached searches: p95 < 500ms
    'uncached_search_latency': [
      'p(95)<500',
      'p(99)<800',
      'avg<300',
    ],
    
    // Faceted searches: p95 < 300ms
    'faceted_search_latency': [
      'p(95)<300',
      'p(99)<500',
    ],
    
    // Request duration by scenario
    'http_req_duration{scenario:cached}': ['p(95)<200'],
    'http_req_duration{scenario:uncached}': ['p(95)<500'],
  },
};

// Setup: Warm up cache
export function setup() {
  console.log(`Testing against: ${BASE_URL}`);
  
  // Health check
  const health = http.get(`${BASE_URL}/health`);
  check(health, {
    'health check passed': (r) => r.status === 200,
  });
  
  // Warm up cache with common queries
  console.log('Warming up cache...');
  for (const q of CACHED_QUERIES) {
    http.get(`${BASE_URL}/search?q=${encodeURIComponent(q)}&limit=10`);
  }
  
  return { baseUrl: BASE_URL };
}

// Scenario 1: Cached Search
export function cachedSearch(data) {
  const query = CACHED_QUERIES[Math.floor(Math.random() * CACHED_QUERIES.length)];
  const url = `${data.baseUrl}/search?q=${encodeURIComponent(query)}&limit=10`;
  
  const start = Date.now();
  const res = http.get(url, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'cached_search' },
  });
  const duration = Date.now() - start;
  
  cachedLatency.add(duration);
  searchCount.add(1);
  
  const success = check(res, {
    'status is 200': (r) => r.status === 200,
    'has results': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.results !== undefined;
      } catch {
        return false;
      }
    },
  });
  
  errorRate.add(!success);
}

// Scenario 2: Uncached Search
export function uncachedSearch(data) {
  // Use unique query to bypass cache
  const query = `uncached_${Date.now()}_${Math.random().toString(36).substring(7)}`;
  const url = `${data.baseUrl}/search?q=${encodeURIComponent(query)}&limit=10`;
  
  const start = Date.now();
  const res = http.get(url, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'uncached_search' },
  });
  const duration = Date.now() - start;
  
  uncachedLatency.add(duration);
  searchCount.add(1);
  
  const success = check(res, {
    'status is 200': (r) => r.status === 200,
    'response is valid JSON': (r) => {
      try {
        JSON.parse(r.body);
        return true;
      } catch {
        return false;
      }
    },
  });
  
  errorRate.add(!success);
}

// Scenario 3: Faceted Search
export function facetedSearch(data) {
  const query = CACHED_QUERIES[Math.floor(Math.random() * CACHED_QUERIES.length)];
  const url = `${data.baseUrl}/search/faceted?q=${encodeURIComponent(query)}&limit=20`;
  
  const start = Date.now();
  const res = http.get(url, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'faceted_search' },
  });
  const duration = Date.now() - start;
  
  facetedLatency.add(duration);
  searchCount.add(1);
  
  const success = check(res, {
    'status is 200': (r) => r.status === 200,
    'has facets': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.facets !== undefined || body.counts_by_type !== undefined;
      } catch {
        return false;
      }
    },
  });
  
  errorRate.add(!success);
}

// Scenario 4: Admin Endpoints
export function adminEndpoints(data) {
  const endpoints = [
    '/stats',
    '/types',
    '/health',
    '/ready',
  ];
  
  const endpoint = endpoints[Math.floor(Math.random() * endpoints.length)];
  const res = http.get(`${data.baseUrl}${endpoint}`, {
    headers: { 'Accept': 'application/json' },
    tags: { name: 'admin' },
  });
  
  check(res, {
    'admin endpoint ok': (r) => r.status === 200,
  });
}

// Teardown
export function teardown(data) {
  console.log('\n=== Load Test Summary ===');
  console.log(`Total searches: ${searchCount}`);
}
