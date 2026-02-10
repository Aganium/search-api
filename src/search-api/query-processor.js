/**
 * Query Processor Module
 * 
 * Handles:
 * - Synonym expansion
 * - Capability normalization
 * - Query sanitization
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let synonymsConfig = null;

/**
 * Load synonyms configuration
 */
async function loadSynonyms() {
  if (synonymsConfig) return synonymsConfig;
  
  const paths = [
    '/app/config/synonyms.json',
    path.join(__dirname, '../../config/synonyms.json'),
    './config/synonyms.json',
  ];
  
  for (const configPath of paths) {
    try {
      const content = await fs.readFile(configPath, 'utf-8');
      synonymsConfig = JSON.parse(content);
      console.log(`[query-processor] Loaded synonyms from ${configPath}`);
      return synonymsConfig;
    } catch (err) {
      // Try next path
    }
  }
  
  // Default config if file not found
  synonymsConfig = {
    query_synonyms: {},
    capability_normalization: {},
    max_expansions: 5,
  };
  
  return synonymsConfig;
}

/**
 * Expand query with synonyms
 */
export async function expandQueryWithSynonyms(query, debug = false) {
  const config = await loadSynonyms();
  const synonyms = config.query_synonyms || {};
  const maxExpansions = config.max_expansions || 5;
  
  if (!query || !query.trim()) {
    return { original: query, expanded: query, expansions: [] };
  }
  
  const words = query.toLowerCase().split(/\s+/);
  const expansions = [];
  const expandedTerms = new Set(words);
  
  for (const word of words) {
    // Check if this word has synonyms
    if (synonyms[word]) {
      const wordSynonyms = synonyms[word].slice(0, maxExpansions);
      for (const syn of wordSynonyms) {
        if (!expandedTerms.has(syn.toLowerCase()) && expansions.length < maxExpansions) {
          expandedTerms.add(syn.toLowerCase());
          expansions.push({ original: word, synonym: syn });
        }
      }
    }
    
    // Also check if this word is a synonym value pointing to another term
    for (const [key, values] of Object.entries(synonyms)) {
      if (values.map(v => v.toLowerCase()).includes(word) && !expandedTerms.has(key)) {
        if (expansions.length < maxExpansions) {
          expandedTerms.add(key);
          expansions.push({ original: word, synonym: key });
        }
      }
    }
  }
  
  const expandedQuery = [...expandedTerms].join(' ');
  
  return {
    original: query,
    expanded: expandedQuery,
    expansions,
    debug: debug ? { words, expandedTerms: [...expandedTerms] } : undefined,
  };
}

/**
 * Normalize capability term to canonical form
 */
export async function normalizeCapability(capability, debug = false) {
  const config = await loadSynonyms();
  const normalization = config.capability_normalization || {};
  
  if (!capability) return { original: capability, normalized: capability };
  
  const lowerCap = capability.toLowerCase();
  
  // Direct match
  if (normalization[lowerCap]) {
    return {
      original: capability,
      normalized: normalization[lowerCap],
      matched: true,
    };
  }
  
  // Partial match (contains)
  for (const [key, value] of Object.entries(normalization)) {
    if (lowerCap.includes(key) || key.includes(lowerCap)) {
      return {
        original: capability,
        normalized: value,
        matched: true,
        partial: true,
      };
    }
  }
  
  // No match, return original
  return {
    original: capability,
    normalized: capability,
    matched: false,
  };
}

/**
 * Sanitize query for safety
 */
export function sanitizeQuery(query) {
  if (!query) return '';
  
  // Remove potential injection patterns
  let sanitized = query
    .replace(/[<>{}[\]]/g, '') // Remove brackets
    .replace(/javascript:/gi, '')
    .replace(/on\w+=/gi, '')
    .trim();
  
  // Limit length
  if (sanitized.length > 500) {
    sanitized = sanitized.substring(0, 500);
  }
  
  return sanitized;
}

/**
 * Build OpenSearch query with synonym expansion
 */
export async function buildEnhancedQuery(query, options = {}) {
  const { debug = false, expandSynonyms = true } = options;
  
  // Sanitize
  const sanitized = sanitizeQuery(query);
  
  // Expand with synonyms if enabled
  let queryInfo = { original: sanitized, expanded: sanitized, expansions: [] };
  if (expandSynonyms && sanitized) {
    queryInfo = await expandQueryWithSynonyms(sanitized, debug);
  }
  
  // Build multi_match query
  const fields = [
    'name^3',
    'description',
    'tags^2',
    'agent.capabilities^2',
    'agent.methods.name',
    'agent.methods.description',
    'mcp.tools.name^2',
    'mcp.tools.description',
  ];
  
  const opensearchQuery = {
    multi_match: {
      query: queryInfo.expanded,
      fields,
      type: 'best_fields',
      fuzziness: 'AUTO',
      operator: 'or',
    },
  };
  
  return {
    query: opensearchQuery,
    queryInfo,
  };
}

/**
 * Process and normalize filters
 */
export async function processFilters(filters = {}, debug = false) {
  const processed = { ...filters };
  
  // Normalize capability filter
  if (filters.capability) {
    const normalized = await normalizeCapability(filters.capability, debug);
    processed.capability = normalized.normalized;
    processed._capabilityNormalized = normalized;
  }
  
  return processed;
}

export default {
  expandQueryWithSynonyms,
  normalizeCapability,
  sanitizeQuery,
  buildEnhancedQuery,
  processFilters,
  loadSynonyms,
};
