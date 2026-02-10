/**
 * Prompt Pack Plugin
 * 
 * Ingests prompt pack metadata:
 * - name, tags, categories, model compatibility
 * - prompt count, short summary
 * 
 * Strict redaction for any secrets in prompts.
 */

export async function promptPackPlugin(seed, utils) {
  const { fetchWithTimeout, redactSecrets, truncateText } = utils;
  const { url, name, description, tags, categories, model_compatibility, prompt_count } = seed;
  
  const result = {
    resource_type: 'prompt_pack',
    source_url: url || `local://prompt-pack/${name}`,
    name: name || 'Unknown Prompt Pack',
    description: description || '',
    tags: tags || [],
    data: null,
    discovered_at: new Date().toISOString(),
    success: false,
    error_code: null,
  };
  
  try {
    console.log(`[prompt_pack] Processing ${name}`);
    
    // For URL-based prompts, try to fetch manifest
    if (url && url.startsWith('http')) {
      try {
        const response = await fetchWithTimeout(url);
        if (response.ok) {
          const manifest = await response.json();
          
          result.name = manifest.name || name;
          result.description = truncateText(redactSecrets(manifest.description || description || ''), 1000);
          result.tags = [...new Set([
            ...(tags || []),
            ...(manifest.tags || []),
            ...(manifest.categories || []),
          ])];
          
          result.data = {
            prompt_count: manifest.prompts?.length || manifest.prompt_count || prompt_count || 0,
            categories: manifest.categories || categories || [],
            model_compatibility: manifest.model_compatibility || model_compatibility || ['gpt-4', 'claude'],
            version: manifest.version || '1.0.0',
            author: manifest.author || null,
          };
          
          result.success = true;
          console.log(`[prompt_pack] Fetched manifest for ${result.name}: ${result.data.prompt_count} prompts`);
          return result;
        }
      } catch (err) {
        // Fall through to seed-only mode
      }
    }
    
    // Seed-only mode - use metadata from seed file
    result.description = truncateText(redactSecrets(description || ''), 1000);
    result.data = {
      prompt_count: prompt_count || 0,
      categories: categories || [],
      model_compatibility: model_compatibility || ['gpt-4', 'claude'],
    };
    
    result.success = true;
    console.log(`[prompt_pack] Processed ${result.name} (seed-only mode)`);
    
  } catch (err) {
    console.error(`[prompt_pack] Error processing ${name}:`, err.message);
    result.error_code = err.name === 'AbortError' ? 'TIMEOUT' : 'PROCESS_ERROR';
    result.description = err.message;
  }
  
  return result;
}
