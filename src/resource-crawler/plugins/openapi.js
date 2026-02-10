/**
 * OpenAPI Plugin
 * 
 * Parses OpenAPI 3.x specs and extracts:
 * - title, description, servers[], paths, tags
 */

export async function openapiPlugin(seed, utils) {
  const { fetchWithTimeout, redactSecrets, truncateText, maxResponseBytes } = utils;
  const { url, name, description, tags } = seed;
  
  const result = {
    resource_type: 'api_spec',
    source_url: url,
    name: name || 'Unknown API',
    description: description || '',
    tags: tags || [],
    data: null,
    discovered_at: new Date().toISOString(),
    success: false,
    error_code: null,
  };
  
  try {
    console.log(`[openapi] Fetching ${url}`);
    
    const response = await fetchWithTimeout(url);
    
    if (!response.ok) {
      result.error_code = 'FETCH_FAILED';
      result.description = `HTTP ${response.status}`;
      return result;
    }
    
    let text = await response.text();
    if (text.length > maxResponseBytes) {
      text = text.substring(0, maxResponseBytes);
    }
    
    // Try to parse as JSON first, then YAML
    let spec;
    try {
      spec = JSON.parse(text);
    } catch (e) {
      // Could be YAML but we don't parse it in MVP
      result.error_code = 'PARSE_ERROR';
      result.description = 'Not valid JSON (YAML not supported in MVP)';
      return result;
    }
    
    // Extract OpenAPI info
    const info = spec.info || {};
    result.name = info.title || name || 'Unknown API';
    result.description = truncateText(redactSecrets(info.description || description || ''), 5000);
    
    // Extract servers
    const servers = (spec.servers || []).map(s => s.url);
    
    // Extract paths and operations
    const paths = spec.paths || {};
    const operations = [];
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (typeof op === 'object' && op.operationId) {
          operations.push({
            path,
            method: method.toUpperCase(),
            operationId: op.operationId,
            summary: truncateText(op.summary || '', 200),
            tags: op.tags || [],
          });
        }
      }
    }
    
    // Extract tags
    const specTags = (spec.tags || []).map(t => t.name);
    result.tags = [...new Set([...(tags || []), ...specTags])];
    
    result.data = {
      spec_format: 'openapi',
      spec_version: spec.openapi || spec.swagger || 'unknown',
      base_url: servers[0] || '',
      servers,
      endpoints_count: operations.length,
      operations: operations.slice(0, 50), // Limit to 50 operations
      auth_methods: extractAuthMethods(spec),
    };
    
    result.success = true;
    console.log(`[openapi] Parsed ${result.name}: ${operations.length} operations`);
    
  } catch (err) {
    console.error(`[openapi] Error fetching ${url}:`, err.message);
    result.error_code = err.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_ERROR';
    result.description = err.message;
  }
  
  return result;
}

function extractAuthMethods(spec) {
  const methods = [];
  const securitySchemes = spec.components?.securitySchemes || spec.securityDefinitions || {};
  
  for (const [name, scheme] of Object.entries(securitySchemes)) {
    if (scheme.type === 'apiKey') methods.push('api_key');
    if (scheme.type === 'http' && scheme.scheme === 'bearer') methods.push('bearer');
    if (scheme.type === 'oauth2') methods.push('oauth2');
    if (scheme.type === 'http' && scheme.scheme === 'basic') methods.push('basic');
  }
  
  return [...new Set(methods)];
}
