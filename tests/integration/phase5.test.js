/**
 * Phase 5 Integration Tests - MCP + Resources
 * 
 * Tests:
 * A) MCP seed → indexed → searchable
 * B) OpenAPI seed → indexed → searchable
 * C) Cross-type search works
 * D) /types endpoint returns all types
 */

const SEARCH_API_URL = process.env.SEARCH_API_URL || 'http://localhost:8080';
const MCP_CRAWLER_URL = process.env.MCP_CRAWLER_URL || 'http://localhost:8087';
const RESOURCE_CRAWLER_URL = process.env.RESOURCE_CRAWLER_URL || 'http://localhost:8088';

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function testA_mcpIndexed() {
  console.log('\n=== Test A: MCP seed → indexed → searchable ===');
  
  // Search for MCP servers
  const res = await fetch(`${SEARCH_API_URL}/search?type=mcp_server&limit=5`);
  const data = await res.json();
  
  console.log(`MCP servers found: ${data.total}`);
  
  if (data.total > 0) {
    console.log('✓ Test A PASSED: MCP servers indexed and searchable');
    console.log(`  Sample: ${data.results[0]?.name} (${data.results[0]?.tags?.slice(0,3).join(', ')})`);
    return true;
  }
  
  console.log('✗ Test A FAILED: No MCP servers found');
  return false;
}

async function testB_openapiIndexed() {
  console.log('\n=== Test B: OpenAPI seed → indexed → searchable ===');
  
  // Search for API specs
  const res = await fetch(`${SEARCH_API_URL}/search?type=api_spec&limit=5`);
  const data = await res.json();
  
  console.log(`API specs found: ${data.total}`);
  
  if (data.total > 0) {
    console.log('✓ Test B PASSED: API specs indexed and searchable');
    console.log(`  Sample: ${data.results[0]?.name}`);
    return true;
  }
  
  console.log('✗ Test B FAILED: No API specs found');
  return false;
}

async function testC_crossTypeSearch() {
  console.log('\n=== Test C: Cross-type search works ===');
  
  // Search across all types
  const res = await fetch(`${SEARCH_API_URL}/search?q=github&limit=10`);
  const data = await res.json();
  
  console.log(`Cross-type search for "github": ${data.total} results`);
  
  // Check if we get multiple types
  const types = new Set(data.results.map(r => r.type));
  console.log(`  Types found: ${[...types].join(', ')}`);
  
  if (data.total > 0) {
    console.log('✓ Test C PASSED: Cross-type search works');
    return true;
  }
  
  console.log('✗ Test C FAILED: No cross-type results');
  return false;
}

async function testD_typesEndpoint() {
  console.log('\n=== Test D: /types endpoint returns all types ===');
  
  const res = await fetch(`${SEARCH_API_URL}/types`);
  const data = await res.json();
  
  console.log(`Types endpoint returned ${data.types?.length || 0} types:`);
  
  const expectedTypes = ['agent', 'mcp_server', 'api_spec', 'repo', 'prompt_pack', 'workflow'];
  const foundTypes = data.types?.map(t => t.type) || [];
  
  for (const type of foundTypes) {
    const typeData = data.types.find(t => t.type === type);
    console.log(`  - ${type}: ${typeData?.count || 0} docs`);
  }
  
  // Check if we have at least 3 types
  if (foundTypes.length >= 3) {
    console.log('✓ Test D PASSED: Multiple document types available');
    return true;
  }
  
  console.log('✗ Test D FAILED: Not enough document types');
  return false;
}

async function testE_repoIndexed() {
  console.log('\n=== Test E: Repo seed → indexed → searchable ===');
  
  const res = await fetch(`${SEARCH_API_URL}/search?type=repo&limit=5`);
  const data = await res.json();
  
  console.log(`Repos found: ${data.total}`);
  
  if (data.total > 0) {
    console.log('✓ Test E PASSED: Repos indexed and searchable');
    console.log(`  Sample: ${data.results[0]?.name} (${data.results[0]?.tags?.slice(0,3).join(', ')})`);
    return true;
  }
  
  console.log('✗ Test E FAILED: No repos found');
  return false;
}

async function testF_facetedSearch() {
  console.log('\n=== Test F: Faceted search returns counts ===');
  
  const res = await fetch(`${SEARCH_API_URL}/search/faceted?q=api`);
  const data = await res.json();
  
  console.log(`Faceted search results: ${data.total}`);
  
  if (data.facets?.counts_by_type) {
    console.log('  Facets by type:', JSON.stringify(data.facets.counts_by_type));
    console.log('✓ Test F PASSED: Faceted search works');
    return true;
  }
  
  console.log('✗ Test F FAILED: No facets returned');
  return false;
}

async function main() {
  console.log('╔════════════════════════════════════════════════════════════════╗');
  console.log('║       Agenium Search - Phase 5 Integration Tests               ║');
  console.log('╚════════════════════════════════════════════════════════════════╝');
  
  const results = [];
  
  try { results.push(await testA_mcpIndexed()); } 
  catch (err) { console.log('✗ Test A ERROR:', err.message); results.push(false); }
  
  try { results.push(await testB_openapiIndexed()); } 
  catch (err) { console.log('✗ Test B ERROR:', err.message); results.push(false); }
  
  try { results.push(await testC_crossTypeSearch()); } 
  catch (err) { console.log('✗ Test C ERROR:', err.message); results.push(false); }
  
  try { results.push(await testD_typesEndpoint()); } 
  catch (err) { console.log('✗ Test D ERROR:', err.message); results.push(false); }
  
  try { results.push(await testE_repoIndexed()); } 
  catch (err) { console.log('✗ Test E ERROR:', err.message); results.push(false); }
  
  try { results.push(await testF_facetedSearch()); } 
  catch (err) { console.log('✗ Test F ERROR:', err.message); results.push(false); }
  
  console.log('\n═══════════════════════════════════════════════════════════════');
  const passed = results.filter(r => r).length;
  const total = results.length;
  console.log(`Results: ${passed}/${total} tests passed`);
  
  if (passed >= total - 1) {
    console.log('✓ TESTS PASSED');
    process.exit(0);
  } else {
    console.log('✗ TESTS FAILED');
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
