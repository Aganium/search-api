/**
 * Content Sanity Module
 * 
 * Validates and sanitizes documents before indexing.
 * 
 * Rules:
 * - Truncate descriptions to 4KB
 * - Drop documents with 0 meaningful fields (name only)
 * - Reject tags > 64 chars or > 50 tags
 * - Apply source credibility penalty
 */

// Limits
export const LIMITS = {
  MAX_DESCRIPTION_BYTES: 4096, // 4KB
  MAX_TAG_LENGTH: 64,
  MAX_TAGS_COUNT: 50,
  MIN_MEANINGFUL_FIELDS: 2, // Must have name + at least one of: description, tags, urls
};

// Trusted sources (no penalty)
export const TRUSTED_SOURCES = [
  'dns-crawler',
  'mcp-crawler',
  'resource-crawler',
  'agent-prober',
  'admin',
];

// Source credibility penalties (applied to trust_score)
export const SOURCE_PENALTIES = {
  unknown: 0.1,   // 10% penalty
  external: 0.05, // 5% penalty
  unverified: 0.15, // 15% penalty
};

/**
 * Validate and sanitize a document
 * Returns { valid: true, doc } or { valid: false, reason }
 */
export function validateDocument(doc) {
  const errors = [];
  const warnings = [];
  const sanitized = { ...doc };
  
  // 1. Check for name (required)
  if (!sanitized.name || sanitized.name.trim() === '') {
    return { valid: false, reason: 'missing_name', errors: ['name is required'] };
  }
  
  // 2. Truncate description to 4KB
  if (sanitized.description) {
    const descBytes = Buffer.byteLength(sanitized.description, 'utf8');
    if (descBytes > LIMITS.MAX_DESCRIPTION_BYTES) {
      // Truncate (simple, may break multi-byte chars at boundary)
      sanitized.description = sanitized.description.substring(0, LIMITS.MAX_DESCRIPTION_BYTES);
      warnings.push(`description truncated from ${descBytes} to ${LIMITS.MAX_DESCRIPTION_BYTES} bytes`);
    }
  }
  
  // 3. Validate tags
  if (sanitized.tags) {
    // Filter out invalid tags
    const validTags = [];
    const rejectedTags = [];
    
    for (const tag of sanitized.tags) {
      if (typeof tag !== 'string') {
        rejectedTags.push({ tag, reason: 'not a string' });
        continue;
      }
      
      if (tag.length > LIMITS.MAX_TAG_LENGTH) {
        rejectedTags.push({ tag: tag.substring(0, 20) + '...', reason: 'exceeds 64 chars' });
        continue;
      }
      
      // Sanitize tag (lowercase, remove special chars)
      const cleanTag = tag.toLowerCase().replace(/[^a-z0-9-_.]/g, '').trim();
      if (cleanTag.length > 0) {
        validTags.push(cleanTag);
      }
    }
    
    // Limit to max tags
    if (validTags.length > LIMITS.MAX_TAGS_COUNT) {
      warnings.push(`tags truncated from ${validTags.length} to ${LIMITS.MAX_TAGS_COUNT}`);
      sanitized.tags = validTags.slice(0, LIMITS.MAX_TAGS_COUNT);
    } else {
      sanitized.tags = validTags;
    }
    
    if (rejectedTags.length > 0) {
      warnings.push(`${rejectedTags.length} tags rejected: ${rejectedTags.map(t => t.reason).join(', ')}`);
    }
  } else {
    sanitized.tags = [];
  }
  
  // 4. Check for meaningful fields
  const meaningfulFields = [];
  if (sanitized.name && sanitized.name.trim()) meaningfulFields.push('name');
  if (sanitized.description && sanitized.description.trim().length > 10) meaningfulFields.push('description');
  if (sanitized.tags && sanitized.tags.length > 0) meaningfulFields.push('tags');
  if (sanitized.urls && sanitized.urls.length > 0) meaningfulFields.push('urls');
  
  if (meaningfulFields.length < LIMITS.MIN_MEANINGFUL_FIELDS) {
    return {
      valid: false,
      reason: 'insufficient_content',
      errors: [`only ${meaningfulFields.length} meaningful fields (need ${LIMITS.MIN_MEANINGFUL_FIELDS}): ${meaningfulFields.join(', ')}`],
    };
  }
  
  // 5. Calculate source credibility adjustment
  const sourceAdjustment = calculateSourceCredibility(sanitized.source);
  sanitized._sourceCredibility = sourceAdjustment;
  
  return {
    valid: true,
    doc: sanitized,
    warnings: warnings.length > 0 ? warnings : undefined,
    sourceCredibility: sourceAdjustment,
  };
}

/**
 * Calculate source credibility multiplier
 * Returns { trusted: bool, penalty: number, multiplier: number }
 */
export function calculateSourceCredibility(source) {
  if (!source) {
    return { trusted: false, penalty: SOURCE_PENALTIES.unknown, multiplier: 1 - SOURCE_PENALTIES.unknown };
  }
  
  if (TRUSTED_SOURCES.includes(source)) {
    return { trusted: true, penalty: 0, multiplier: 1.0 };
  }
  
  // Unknown/external sources get penalty
  const penalty = SOURCE_PENALTIES[source] || SOURCE_PENALTIES.unknown;
  return { trusted: false, penalty, multiplier: 1 - penalty };
}

/**
 * Batch validate documents
 * Returns { valid: [...], invalid: [...] }
 */
export function validateBatch(docs) {
  const valid = [];
  const invalid = [];
  
  for (const doc of docs) {
    const result = validateDocument(doc);
    if (result.valid) {
      valid.push({ original: doc, sanitized: result.doc, warnings: result.warnings });
    } else {
      invalid.push({ doc, reason: result.reason, errors: result.errors });
    }
  }
  
  return { valid, invalid };
}

/**
 * Check if content looks like spam
 * Simple heuristics: repeated patterns, excessive URLs, etc.
 */
export function detectSpam(doc) {
  const indicators = [];
  let score = 0;
  
  // Check for repeated content in description
  if (doc.description) {
    const words = doc.description.toLowerCase().split(/\s+/);
    const wordCounts = {};
    for (const word of words) {
      wordCounts[word] = (wordCounts[word] || 0) + 1;
    }
    
    // High repetition rate
    const totalWords = words.length;
    const uniqueWords = Object.keys(wordCounts).length;
    const repetitionRate = 1 - (uniqueWords / Math.max(totalWords, 1));
    
    if (repetitionRate > 0.7 && totalWords > 20) {
      indicators.push('high_repetition');
      score += 30;
    }
    
    // Excessive URLs
    const urlCount = (doc.description.match(/https?:\/\//gi) || []).length;
    if (urlCount > 5) {
      indicators.push('excessive_urls');
      score += 20;
    }
    
    // All caps
    const capsRatio = (doc.description.match(/[A-Z]/g) || []).length / Math.max(doc.description.length, 1);
    if (capsRatio > 0.5 && doc.description.length > 50) {
      indicators.push('excessive_caps');
      score += 15;
    }
  }
  
  // Suspicious tags
  if (doc.tags) {
    const suspiciousTags = doc.tags.filter(t => 
      /\d{10,}/.test(t) || // Long numbers
      /[a-f0-9]{32,}/i.test(t) || // Hashes
      t.length > 50
    );
    
    if (suspiciousTags.length > 3) {
      indicators.push('suspicious_tags');
      score += 25;
    }
  }
  
  return {
    isSpam: score >= 50,
    score,
    indicators,
  };
}

export default {
  LIMITS,
  TRUSTED_SOURCES,
  SOURCE_PENALTIES,
  validateDocument,
  validateBatch,
  calculateSourceCredibility,
  detectSpam,
};
