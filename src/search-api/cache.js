/**
 * Cache Module
 * 
 * Redis-based caching for search results.
 * - Key = hash(normalized_query + filters + cursor)
 * - TTL = 10-30 seconds
 */

import { createHash } from 'crypto';

let redis = null;
let cacheEnabled = true;

const DEFAULT_TTL = 15; // seconds
const MAX_TTL = 30;
const MIN_TTL = 10;

/**
 * Initialize cache with Redis client
 */
export function initCache(redisClient) {
  redis = redisClient;
  cacheEnabled = redis !== null;
  console.log(`[cache] Cache ${cacheEnabled ? 'enabled' : 'disabled'}`);
}

/**
 * Generate cache key from query parameters
 */
export function generateCacheKey(query, filters = {}, cursor = null) {
  const keyData = {
    q: (query || '').toLowerCase().trim(),
    type: filters.type || null,
    capability: filters.capability || null,
    health: filters.health || null,
    tags: filters.tags?.sort() || null,
    minTrust: filters.minTrust || null,
    limit: filters.limit || 20,
    cursor: cursor || null,
    sortBy: filters.sortBy || 'relevance',
  };
  
  const hash = createHash('sha256')
    .update(JSON.stringify(keyData))
    .digest('hex')
    .substring(0, 16);
  
  return `search:${hash}`;
}

/**
 * Get cached result
 */
export async function getCached(key) {
  if (!cacheEnabled || !redis) return null;
  
  try {
    const cached = await redis.get(key);
    if (cached) {
      return JSON.parse(cached);
    }
  } catch (err) {
    console.error('[cache] Get error:', err.message);
  }
  
  return null;
}

/**
 * Set cached result
 */
export async function setCached(key, value, ttl = DEFAULT_TTL) {
  if (!cacheEnabled || !redis) return;
  
  try {
    const actualTtl = Math.max(MIN_TTL, Math.min(MAX_TTL, ttl));
    await redis.setEx(key, actualTtl, JSON.stringify(value));
  } catch (err) {
    console.error('[cache] Set error:', err.message);
  }
}

/**
 * Invalidate cache by pattern
 */
export async function invalidatePattern(pattern) {
  if (!cacheEnabled || !redis) return;
  
  try {
    const keys = await redis.keys(`search:${pattern}*`);
    if (keys.length > 0) {
      await redis.del(keys);
      console.log(`[cache] Invalidated ${keys.length} keys`);
    }
  } catch (err) {
    console.error('[cache] Invalidate error:', err.message);
  }
}

/**
 * Get cache stats
 */
export async function getCacheStats() {
  if (!cacheEnabled || !redis) {
    return { enabled: false };
  }
  
  try {
    const keys = await redis.keys('search:*');
    return {
      enabled: true,
      keyCount: keys.length,
    };
  } catch (err) {
    return { enabled: true, error: err.message };
  }
}

export default {
  initCache,
  generateCacheKey,
  getCached,
  setCached,
  invalidatePattern,
  getCacheStats,
};
