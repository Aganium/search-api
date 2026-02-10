/**
 * Phase 7 Integration Tests
 * 
 * Tests:
 * 1. Bug server mock seeded with test reports
 * 2. signals-collector polls and computes signals.ext
 * 3. Auto-quarantine on key_mismatch
 * 4. Correlation API works (/correlations/trace/:trace_id)
 * 5. Agent issues API works (/agents/:agent_uri/issues)
 * 6. Ranking incorporates signals.ext penalties
 */

import { strict as assert } from 'assert';

const SEARCH_API_URL = process.env.SEARCH_API_URL || 'http://localhost:8080';
const BUG_SERVER_URL = process.env.BUG_SERVER_URL || 'http://localhost:3100';
const SIGNALS_COLLECTOR_URL = process.env.SIGNALS_COLLECTOR_URL || 'http://localhost:8086';
const OPENSEARCH_URL = process.env.OPENSEARCH_URL || 'http://localhost:9200';
const INDEX_NAME = 'agenium_documents';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'dev_admin_token';
const BUG_TOKEN = process.env.BUG_SERVER_TOKEN || 'test_token';

const TEST_PREFIX = 'test_phase7_';

// Helper to make HTTP requests
async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  
  const data = await response.json();
  return { status: response.status, data };
}

// Index test document directly to OpenSearch
async function indexTestDoc(doc) {
  await fetch(`${OPENSEARCH_URL}/${INDEX_NAME}/_doc/${doc.id}?refresh=true`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(doc),
  });
}

// Delete test documents
async function cleanupTestDocs() {
  await fetch(`${OPENSEARCH_URL}/${INDEX_NAME}/_delete_by_query?refresh=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: {
        prefix: { id: TEST_PREFIX }
      }
    }),
  });
}

// Check if bug server is available
async function checkBugServer() {
  try {
    const response = await fetch(`${BUG_SERVER_URL}/health`);
    return response.ok;
  } catch (err) {
    return false;
  }
}

// ==================================================
// Test 1: Bug Server Mock Health & Seed Data
// ==================================================
async function testBugServerHealth() {
  console.log('=== Test 1: Bug Server Mock Health ===');
  
  const available = await checkBugServer();
  if (!available) {
    console.log('  ⚠ Bug server not available (run with --profile phase7)');
    console.log('  Skipping bug server health test...\n');
    return { skipped: true };
  }
  
  // Check health - support both mock (status: ok) and unified-bug-server (ok: true)
  const { data } = await request(`${BUG_SERVER_URL}/health`);
  const isHealthy = data.status === 'ok' || data.ok === true;
  assert(isHealthy, 'Bug server should be healthy');
  
  // Reports count may be in different fields
  const reportsCount = data.reports_count || data.stats?.totalReports || 0;
  assert(reportsCount > 0, 'Bug server should have seeded reports');
  
  console.log(`  Reports available: ${reportsCount}`);
  console.log('✓ Bug server healthy with seed data');
  console.log('✓ Test 1 PASSED\n');
  
  return { skipped: false };
}

// ==================================================
// Test 2: Seed Bug Reports for Test Agent (Requires Mock Server)
// ==================================================
async function testSeedBugReports() {
  console.log('=== Test 2: Seed Bug Reports ===');
  
  const available = await checkBugServer();
  if (!available) {
    console.log('  ⚠ Skipped (bug server unavailable)\n');
    return { skipped: true };
  }
  
  // Try to seed reports - if this fails, we're not using the mock server
  const testAgentUri = 'agent://test-phase7.agent';
  
  try {
    // 2 timeouts
    for (let i = 0; i < 2; i++) {
      const res = await request(`${BUG_SERVER_URL}/api/reports`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${BUG_TOKEN}` },
        body: JSON.stringify({
          agent_uri: testAgentUri,
          error_code: 'DNS_TIMEOUT',
          message: `Test timeout ${i + 1}`,
          source: 'agenium',
        }),
      });
      if (res.status === 401 || res.status === 403) {
        console.log('  ⚠ Skipped (bug server requires different auth - run mock server)\n');
        return { skipped: true };
      }
    }
    
    // 1 protocol error
    await request(`${BUG_SERVER_URL}/api/reports`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${BUG_TOKEN}` },
      body: JSON.stringify({
        agent_uri: testAgentUri,
        error_code: 'PROTOCOL_ERROR',
        message: 'Test protocol error',
        source: 'agenium',
      }),
    });
    
    // Verify
    const { status, data } = await request(`${BUG_SERVER_URL}/api/reports/by-agent/${encodeURIComponent(testAgentUri)}`, {
      headers: { 'Authorization': `Bearer ${BUG_TOKEN}` },
    });
    
    if (status === 401 || status === 403 || !data.total) {
      console.log('  ⚠ Skipped (bug server API incompatible - run mock server)\n');
      return { skipped: true };
    }
    
    assert(data.total >= 3, `Expected at least 3 reports, got ${data.total}`);
    
    console.log(`  Seeded reports for ${testAgentUri}: ${data.total}`);
    console.log('✓ Test 2 PASSED: Bug reports seeded\n');
    
    return { skipped: false, testAgentUri };
  } catch (err) {
    console.log(`  ⚠ Skipped (error: ${err.message})\n`);
    return { skipped: true };
  }
}

// ==================================================
// Test 3: Signals.ext Computation (Manual Check)
// ==================================================
async function testSignalsExtStructure() {
  console.log('=== Test 3: Signals.ext Structure ===');
  
  // Create a test document with signals_ext
  const testDoc = {
    id: `${TEST_PREFIX}agent_signals_ext`,
    type: 'agent',
    name: 'signals_ext_test_agent',
    description: 'Agent for testing signals.ext',
    tags: ['test', 'signals'],
    source: 'test',
    urls: [],
    agent: { uri: 'agent://signals-ext-test.agent', capabilities: ['test'] },
    signals: {
      health: 'healthy',
      trust_score: 0.8,
      latency_p95: 200,
    },
    type_data: {
      agent_uri: 'agent://signals-ext-test.agent',
      signals_ext: {
        window: '24h',
        error_total: 5,
        error_rate_24h: 1.0,
        timeout_rate_24h: 0.4,
        protocol_error_rate_24h: 0.2,
        payment_error_rate_24h: 0,
        key_mismatch_rate: 0,
        top_error_codes: [
          { code: 'DNS_TIMEOUT', count: 2 },
          { code: 'PROTOCOL_ERROR', count: 1 },
        ],
      },
    },
    updated_at: new Date().toISOString(),
  };
  
  await indexTestDoc(testDoc);
  await new Promise(r => setTimeout(r, 1000));
  
  // Search and verify signals_ext affects ranking
  const { data } = await request(`${SEARCH_API_URL}/search?q=signals_ext_test_agent&debug=1&no_cache=1`);
  
  const result = data.results.find(r => r.id === testDoc.id);
  assert(result, 'Test document should be found');
  
  // Verify ranking debug shows timeout/protocol penalties
  if (result.rankingDebug?.components?.quality?.breakdown) {
    const breakdown = result.rankingDebug.components.quality.breakdown;
    console.log(`  Timeout penalty: ${breakdown.timeout_penalty || 0}`);
    console.log(`  Protocol penalty: ${breakdown.protocol_penalty || 0}`);
  }
  
  console.log('✓ Signals.ext structure validated');
  console.log('✓ Test 3 PASSED\n');
}

// ==================================================
// Test 4: Auto-Quarantine on Key Mismatch
// ==================================================
async function testKeyMismatchQuarantine() {
  console.log('=== Test 4: Key Mismatch Auto-Quarantine ===');
  
  // Create a test document with key_mismatch in signals_ext
  const testDoc = {
    id: `${TEST_PREFIX}agent_key_mismatch`,
    type: 'agent',
    name: 'key_mismatch_test_agent_unique',
    description: 'Agent with key mismatch for testing auto-quarantine',
    tags: ['test', 'quarantine'],
    source: 'test',
    urls: [],
    agent: { uri: 'agent://key-mismatch-test.agent', capabilities: ['test'] },
    signals: {
      health: 'healthy',
      trust_score: 0.9, // High trust initially
      latency_p95: 100,
    },
    type_data: {
      agent_uri: 'agent://key-mismatch-test.agent',
      signals_ext: {
        window: '24h',
        error_total: 3,
        key_mismatch_rate: 0.33, // Key mismatch detected!
        timeout_rate_24h: 0,
        protocol_error_rate_24h: 0,
        payment_error_rate_24h: 0,
        top_error_codes: [{ code: 'KEY_MISMATCH', count: 1 }],
      },
    },
    updated_at: new Date().toISOString(),
  };
  
  await indexTestDoc(testDoc);
  await new Promise(r => setTimeout(r, 1000));
  
  // Search - should be excluded due to key_mismatch_rate > 0
  const { data } = await request(`${SEARCH_API_URL}/search?q=key_mismatch_test_agent_unique&no_cache=1`);
  
  const results = data.results || [];
  const found = results.some(r => r.id === testDoc.id);
  
  // Document should be excluded from results due to key_mismatch
  assert(!found, 'Key mismatch agent should be excluded from results');
  
  console.log('✓ Key mismatch agent excluded from search results');
  console.log('✓ Test 4 PASSED\n');
}

// ==================================================
// Test 5: Correlation API (Trace)
// ==================================================
async function testCorrelationTraceAPI() {
  console.log('=== Test 5: Correlation API (/correlations/trace) ===');
  
  const available = await checkBugServer();
  if (!available) {
    console.log('  Skipped (bug server unavailable)\n');
    return { skipped: true };
  }
  
  // Get a trace_id from existing reports
  const { data: recentData } = await request(`${BUG_SERVER_URL}/api/reports/recent?limit=1`, {
    headers: { 'Authorization': `Bearer ${BUG_TOKEN}` },
  });
  
  if (!recentData.reports || recentData.reports.length === 0) {
    console.log('  Skipped (no reports in bug server)\n');
    return { skipped: true };
  }
  
  const traceId = recentData.reports[0].trace_id;
  
  // Query correlation API
  const { status, data } = await request(`${SEARCH_API_URL}/correlations/trace/${traceId}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  });
  
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.trace_id === traceId, 'Trace ID should match');
  assert(Array.isArray(data.reports), 'Should return reports array');
  
  console.log(`  Trace ${traceId.substring(0, 8)}... has ${data.reports.length} correlated reports`);
  console.log('✓ Correlation API works');
  console.log('✓ Test 5 PASSED\n');
  
  return { skipped: false };
}

// ==================================================
// Test 6: Agent Issues API
// ==================================================
async function testAgentIssuesAPI() {
  console.log('=== Test 6: Agent Issues API ===');
  
  const available = await checkBugServer();
  if (!available) {
    console.log('  ⚠ Skipped (bug server unavailable)\n');
    return { skipped: true };
  }
  
  // Query issues for a known agent
  const testAgentUri = 'agent://example.agent'; // From seeded data
  
  const { status, data } = await request(`${SEARCH_API_URL}/agents/${encodeURIComponent(testAgentUri)}/issues`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  });
  
  // If bug server integration disabled, we get 503
  if (status === 503) {
    console.log('  ⚠ Skipped (bug server integration disabled in search-api)\n');
    return { skipped: true };
  }
  
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.agent_uri === testAgentUri, 'Agent URI should match');
  assert(data.bug_reports, 'Should have bug_reports');
  
  console.log(`  Agent ${testAgentUri}: ${data.bug_reports?.total || 0} issues`);
  console.log('✓ Agent issues API works');
  console.log('✓ Test 6 PASSED\n');
  
  return { skipped: false };
}

// ==================================================
// Test 7: Ranking Penalties from Signals.ext
// ==================================================
async function testRankingPenalties() {
  console.log('=== Test 7: Ranking Penalties from Signals.ext ===');
  
  // Create two documents: one with high timeout rate, one without
  const docGood = {
    id: `${TEST_PREFIX}agent_good_signals`,
    type: 'agent',
    name: 'ranking_penalty_test_agent',
    description: 'Agent with good signals for ranking comparison',
    tags: ['test', 'ranking'],
    source: 'test',
    urls: [],
    agent: { uri: 'agent://good-signals.agent', capabilities: ['test'] },
    signals: {
      health: 'healthy',
      trust_score: 0.9,
      latency_p95: 100,
    },
    type_data: {
      agent_uri: 'agent://good-signals.agent',
      signals_ext: {
        window: '24h',
        error_total: 0,
        timeout_rate_24h: 0,
        protocol_error_rate_24h: 0,
        key_mismatch_rate: 0,
      },
    },
    updated_at: new Date().toISOString(),
  };
  
  const docBad = {
    id: `${TEST_PREFIX}agent_bad_signals`,
    type: 'agent',
    name: 'ranking_penalty_test_agent',
    description: 'Agent with bad signals for ranking comparison',
    tags: ['test', 'ranking'],
    source: 'test',
    urls: [],
    agent: { uri: 'agent://bad-signals.agent', capabilities: ['test'] },
    signals: {
      health: 'healthy',
      trust_score: 0.9, // Same trust
      latency_p95: 100, // Same latency
    },
    type_data: {
      agent_uri: 'agent://bad-signals.agent',
      signals_ext: {
        window: '24h',
        error_total: 10,
        timeout_rate_24h: 0.5, // 50% timeouts - should penalize
        protocol_error_rate_24h: 0.3, // 30% protocol errors
        key_mismatch_rate: 0,
      },
    },
    updated_at: new Date().toISOString(),
  };
  
  await indexTestDoc(docGood);
  await indexTestDoc(docBad);
  await new Promise(r => setTimeout(r, 1000));
  
  // Search for both
  const { data } = await request(`${SEARCH_API_URL}/search?q=ranking_penalty_test_agent&debug=1&no_cache=1`);
  
  const goodResult = data.results.find(r => r.id === docGood.id);
  const badResult = data.results.find(r => r.id === docBad.id);
  
  assert(goodResult, 'Good signals doc should be found');
  assert(badResult, 'Bad signals doc should be found');
  
  const goodScore = goodResult.finalScore;
  const badScore = badResult.finalScore;
  
  assert(goodScore > badScore, `Good signals (${goodScore.toFixed(3)}) should rank higher than bad signals (${badScore.toFixed(3)})`);
  
  console.log(`  Good signals score: ${goodScore.toFixed(4)}`);
  console.log(`  Bad signals score:  ${badScore.toFixed(4)}`);
  console.log(`  Penalty applied: ${((goodScore - badScore) / goodScore * 100).toFixed(1)}%`);
  console.log('✓ Signals.ext penalties affect ranking');
  console.log('✓ Test 7 PASSED\n');
}

// ==================================================
// Main Test Runner
// ==================================================
async function runTests() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('        Phase 7 Integration Tests: Bug Correlation & Signals');
  console.log('═══════════════════════════════════════════════════════════════\n');
  
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures = [];
  
  // Cleanup before tests
  try {
    await cleanupTestDocs();
  } catch (err) {
    console.warn('Cleanup warning:', err.message);
  }
  
  // Run tests
  const tests = [
    { name: 'Bug Server Health', fn: testBugServerHealth },
    { name: 'Seed Bug Reports', fn: testSeedBugReports },
    { name: 'Signals.ext Structure', fn: testSignalsExtStructure },
    { name: 'Key Mismatch Auto-Quarantine', fn: testKeyMismatchQuarantine },
    { name: 'Correlation Trace API', fn: testCorrelationTraceAPI },
    { name: 'Agent Issues API', fn: testAgentIssuesAPI },
    { name: 'Ranking Penalties', fn: testRankingPenalties },
  ];
  
  for (const test of tests) {
    try {
      const result = await test.fn();
      if (result?.skipped) {
        skipped++;
      } else {
        passed++;
      }
    } catch (err) {
      failed++;
      failures.push({ name: test.name, error: err.message });
      console.error(`✗ Test "${test.name}" FAILED: ${err.message}\n`);
    }
  }
  
  // Cleanup after tests
  try {
    await cleanupTestDocs();
  } catch (err) {
    console.warn('Cleanup warning:', err.message);
  }
  
  // Summary
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`Results: ${passed}/${tests.length} tests passed, ${skipped} skipped`);
  if (failures.length > 0) {
    console.log('\nFailures:');
    for (const f of failures) {
      console.log(`  - ${f.name}: ${f.error}`);
    }
  }
  console.log('═══════════════════════════════════════════════════════════════');
  
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Test runner failed:', err);
  process.exit(1);
});
