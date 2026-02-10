/**
 * Integration tests for Phase 3 pipeline
 * 
 * Tests: dns.agent.discovered → normalizer → indexer → search
 */

import { connect, JSONCodec } from 'nats';
import { Client } from '@opensearch-project/opensearch';
import { v7 as uuidv7 } from 'uuid';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const OPENSEARCH_URL = process.env.OPENSEARCH_URL || 'http://localhost:9200';
const SEARCH_API_URL = process.env.SEARCH_API_URL || 'http://localhost:8080';

const jc = JSONCodec();

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function test1_publishAndIndex() {
  console.log('\n=== Test 1: Publish dns.agent.discovered → OpenSearch ===');
  
  // Connect to NATS
  const nc = await connect({ servers: NATS_URL });
  const js = nc.jetstream();
  
  // Create test agent
  const testAgentName = `test-agent-${Date.now()}`;
  const testAgentUri = `agent://${testAgentName}`;
  
  // Ensure DISCOVERY stream exists
  const jsm = await nc.jetstreamManager();
  try {
    await jsm.streams.info('DISCOVERY');
  } catch {
    await jsm.streams.add({
      name: 'DISCOVERY',
      subjects: ['dns.agent.discovered', 'mcp.discovered', 'resource.discovered'],
    });
  }
  
  // Publish dns.agent.discovered event
  const event = {
    event_id: uuidv7(),
    timestamp: new Date().toISOString(),
    source_service: 'test',
    trace_id: uuidv7().replace(/-/g, '').substring(0, 32),
    version: '1.0.0',
    payload: {
      agent_uri: testAgentUri,
      dns_record: {
        type: 'TXT',
        value: `agenium-v1 endpoint=https://test.example.com:8443 key=ed25519:test-key`,
      },
      endpoint: 'https://test.example.com:8443',
      public_key: 'ed25519:test-key',
      discovered_at: new Date().toISOString(),
      dns_source: 'test',
    },
  };
  
  await js.publish('dns.agent.discovered', jc.encode(event));
  console.log(`Published event for ${testAgentUri}`);
  
  // Wait for pipeline processing
  console.log('Waiting 8s for pipeline...');
  await sleep(8000);
  
  // Check OpenSearch
  const opensearch = new Client({ node: OPENSEARCH_URL });
  
  const searchResult = await opensearch.search({
    index: 'agenium_documents',
    body: {
      query: {
        match: { name: testAgentName },
      },
    },
  });
  
  const hits = searchResult.body.hits.hits;
  console.log(`OpenSearch results: ${hits.length} hits`);
  
  if (hits.length > 0) {
    console.log('✓ Test 1 PASSED: Document found in OpenSearch');
    console.log(`  Document ID: ${hits[0]._id}`);
    console.log(`  Name: ${hits[0]._source.name}`);
  } else {
    console.log('✗ Test 1 FAILED: Document not found in OpenSearch');
  }
  
  await nc.close();
  return hits.length > 0;
}

async function test2_searchApi() {
  console.log('\n=== Test 2: Search API returns results ===');
  
  // Search via API
  const response = await fetch(`${SEARCH_API_URL}/search?q=agent&type=agent&limit=5`);
  const data = await response.json();
  
  console.log(`Search API response: ${data.total} total, ${data.results.length} returned`);
  
  if (data.results.length > 0) {
    console.log('✓ Test 2 PASSED: Search API returns results');
    console.log('  Sample result:', JSON.stringify(data.results[0], null, 2));
  } else {
    console.log('✗ Test 2 FAILED: No search results');
  }
  
  return data.results.length > 0;
}

async function test3_statsApi() {
  console.log('\n=== Test 3: Stats API returns counts ===');
  
  const response = await fetch(`${SEARCH_API_URL}/stats`);
  const stats = await response.json();
  
  console.log('Stats:', JSON.stringify(stats, null, 2));
  
  const hasData = stats.opensearch?.total > 0 || Object.keys(stats.postgres?.by_type || {}).length > 0;
  
  if (hasData) {
    console.log('✓ Test 3 PASSED: Stats API returns data');
  } else {
    console.log('✗ Test 3 FAILED: No stats data');
  }
  
  return hasData;
}

async function main() {
  console.log('╔════════════════════════════════════════════════════════════════╗');
  console.log('║       Agenium Search - Integration Tests                       ║');
  console.log('╚════════════════════════════════════════════════════════════════╝');
  
  const results = [];
  
  try {
    results.push(await test1_publishAndIndex());
  } catch (err) {
    console.log('✗ Test 1 ERROR:', err.message);
    results.push(false);
  }
  
  try {
    results.push(await test2_searchApi());
  } catch (err) {
    console.log('✗ Test 2 ERROR:', err.message);
    results.push(false);
  }
  
  try {
    results.push(await test3_statsApi());
  } catch (err) {
    console.log('✗ Test 3 ERROR:', err.message);
    results.push(false);
  }
  
  console.log('\n═══════════════════════════════════════════════════════════════');
  const passed = results.filter(r => r).length;
  const total = results.length;
  console.log(`Results: ${passed}/${total} tests passed`);
  
  if (passed === total) {
    console.log('✓ ALL TESTS PASSED');
    process.exit(0);
  } else {
    console.log('✗ SOME TESTS FAILED');
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
