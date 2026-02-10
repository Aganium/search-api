/**
 * Ranker Module
 * 
 * Implements deterministic ranking with explainable scores.
 * 
 * FinalScore = TextScore * Wt + FreshnessScore * Wf + PopularityScore * Wp + QualityScore * Wq
 */

// Ranking weights by document type
const WEIGHTS = {
  agent: { text: 0.45, freshness: 0.10, popularity: 0.05, quality: 0.40 },
  mcp_server: { text: 0.50, freshness: 0.15, popularity: 0.05, quality: 0.30 },
  // Non-agents: higher text weight
  default: { text: 0.70, freshness: 0.15, popularity: 0.10, quality: 0.05 },
};

// Score caps for quality-based adjustments
const MAX_QUALITY_BOOST = 0.15;  // +15% max if text weak but quality high
const MAX_QUALITY_PENALTY = 0.30; // -30% max if text strong but quality low

/**
 * Calculate freshness score based on updated_at
 * Newer = higher score (exponential decay)
 */
export function calculateFreshnessScore(updatedAt) {
  if (!updatedAt) return 0.3; // baseline for missing
  
  const now = Date.now();
  const updated = new Date(updatedAt).getTime();
  const ageMs = now - updated;
  const ageHours = ageMs / (1000 * 60 * 60);
  
  // Exponential decay: score = e^(-age/halflife)
  // Half-life of 168 hours (1 week)
  const halfLife = 168;
  const score = Math.exp(-ageHours / halfLife);
  
  return Math.max(0, Math.min(1, score));
}

/**
 * Calculate popularity score
 * For repos: based on stars
 * For packages: based on downloads
 * Others: baseline 0.3
 */
export function calculatePopularityScore(doc) {
  const type = doc.type;
  const typeData = doc.type_data || {};
  
  if (type === 'repo') {
    const stars = typeData.stars || 0;
    // Log scale: 100 stars = 0.4, 1000 = 0.6, 10000 = 0.8, 100000 = 1.0
    if (stars === 0) return 0.2;
    return Math.min(1, 0.2 + Math.log10(stars + 1) / 5 * 0.8);
  }
  
  if (type === 'package') {
    const downloads = typeData.downloads_weekly || 0;
    if (downloads === 0) return 0.2;
    return Math.min(1, 0.2 + Math.log10(downloads + 1) / 7 * 0.8);
  }
  
  // Baseline for other types
  return 0.3;
}

/**
 * Calculate quality score for agents
 * Components: trust, health, reliability, latency
 * Phase 7: Also incorporates signals.ext from bug reports
 */
export function calculateAgentQualityScore(doc, signals) {
  const sig = signals || doc.signals || {};
  const signalsExt = doc.type_data?.signals_ext || {};
  
  // Trust gate: return 0 if untrusted
  if (sig.trust_score === 0 || doc.quarantined) {
    return { score: 0, excluded: true, reason: 'trust_gate' };
  }
  
  // Key mismatch gate (Phase 7): auto-exclude if key_mismatch detected in bug reports
  if (signalsExt.key_mismatch_rate > 0) {
    return { score: 0, excluded: true, reason: 'key_mismatch' };
  }
  
  // Health score: healthy=1.0, degraded=0.5, unknown=0.3, unhealthy=0.1
  const healthScores = { healthy: 1.0, degraded: 0.5, unknown: 0.3, unhealthy: 0.1 };
  const healthScore = healthScores[sig.health] || 0.3;
  
  // Reliability score: 1 - error_rate (bounded 0-1)
  const errorRate = parseFloat(sig.error_rate_24h) || 0;
  const reliabilityScore = Math.max(0, Math.min(1, 1 - errorRate));
  
  // Latency score: inverse normalized (lower latency = higher score)
  const latency = sig.latency_p95 || 5000; // default 5s
  // Score: 100ms = 1.0, 1000ms = 0.5, 5000ms = 0.2, 30000ms = 0.05
  const latencyScore = Math.max(0.05, Math.min(1, 1000 / (latency + 100)));
  
  // Trust score (0-1)
  const trustScore = parseFloat(sig.trust_score) || 0.5;
  
  // Phase 7: Extended signals penalties
  // Timeout penalty (from bug reports)
  const timeoutPenalty = signalsExt.timeout_rate_24h || 0;
  // Protocol error penalty (from bug reports)
  const protocolPenalty = signalsExt.protocol_error_rate_24h || 0;
  
  // Combined quality score
  // Base weights: trust=0.35, health=0.30, reliability=0.25, latency=0.10
  let score = trustScore * 0.35 + healthScore * 0.30 + reliabilityScore * 0.25 + latencyScore * 0.10;
  
  // Apply Phase 7 penalties (reduce score based on bug report signals)
  // Max penalty of 20% for timeouts, 15% for protocol errors
  score = score * (1 - timeoutPenalty * 0.2) * (1 - protocolPenalty * 0.15);
  
  return {
    score: Math.max(0, Math.min(1, score)),
    excluded: false,
    breakdown: {
      trust: trustScore,
      health: healthScore,
      reliability: reliabilityScore,
      latency: latencyScore,
      // Phase 7 additions
      timeout_penalty: timeoutPenalty,
      protocol_penalty: protocolPenalty,
      signals_ext: signalsExt.error_total > 0 ? signalsExt : undefined,
    },
  };
}

/**
 * Calculate quality score for non-agents
 * Based on completeness + freshness + source credibility
 * Phase 7: Also penalizes by payment_error_rate for marketplace docs
 */
export function calculateNonAgentQualityScore(doc) {
  const signalsExt = doc.type_data?.signals_ext || {};
  let score = 0.3; // baseline
  
  // Completeness: has description (+0.2), has tags (+0.15), has urls (+0.1)
  if (doc.description && doc.description.length > 20) score += 0.2;
  if (doc.tags && doc.tags.length > 0) score += 0.15;
  if (doc.urls && doc.urls.length > 0) score += 0.1;
  
  // Source credibility bonus
  const trustedSources = ['mcp-crawler', 'resource-crawler', 'dns-crawler'];
  if (trustedSources.includes(doc.source)) {
    score += 0.1;
  }
  
  // Freshness bonus (already in freshness score, small bonus here)
  const age = Date.now() - new Date(doc.updated_at || doc.created_at).getTime();
  if (age < 7 * 24 * 60 * 60 * 1000) { // < 1 week
    score += 0.05;
  }
  
  // Phase 7: Payment error penalty for marketplace-related docs
  const paymentPenalty = signalsExt.payment_error_rate_24h || 0;
  if (paymentPenalty > 0) {
    // Max 25% penalty for payment errors
    score = score * (1 - paymentPenalty * 0.25);
  }
  
  return {
    score: Math.max(0, Math.min(1, score)),
    excluded: false,
    breakdown: {
      completeness: (doc.description?.length > 20 ? 0.2 : 0) + (doc.tags?.length > 0 ? 0.15 : 0),
      source: trustedSources.includes(doc.source) ? 0.1 : 0,
      payment_penalty: paymentPenalty > 0 ? paymentPenalty : undefined,
    },
  };
}

/**
 * Calculate final ranking score
 */
export function calculateFinalScore(doc, textScore, debug = false) {
  const type = doc.type;
  const weights = WEIGHTS[type] || WEIGHTS.default;
  
  // Calculate component scores
  const freshnessScore = calculateFreshnessScore(doc.updated_at);
  const popularityScore = calculatePopularityScore(doc);
  
  let qualityResult;
  if (type === 'agent') {
    qualityResult = calculateAgentQualityScore(doc);
  } else {
    qualityResult = calculateNonAgentQualityScore(doc);
  }
  
  // Check if excluded
  if (qualityResult.excluded) {
    return {
      finalScore: 0,
      excluded: true,
      reason: qualityResult.reason,
      debug: debug ? { textScore, freshnessScore, popularityScore, qualityResult } : undefined,
    };
  }
  
  // Normalize text score (BM25 scores can vary widely, normalize to 0-1)
  const normalizedTextScore = Math.min(1, textScore / 10);
  
  // Calculate raw final score
  let rawScore = 
    normalizedTextScore * weights.text +
    freshnessScore * weights.freshness +
    popularityScore * weights.popularity +
    qualityResult.score * weights.quality;
  
  // Apply caps
  // If text weak but quality high: boost
  if (normalizedTextScore < 0.3 && qualityResult.score > 0.7) {
    rawScore = Math.min(rawScore * (1 + MAX_QUALITY_BOOST), rawScore + 0.1);
  }
  
  // If text strong but quality low: demote
  if (normalizedTextScore > 0.7 && qualityResult.score < 0.3) {
    rawScore = rawScore * (1 - MAX_QUALITY_PENALTY);
  }
  
  const finalScore = Math.max(0, Math.min(1, rawScore));
  
  return {
    finalScore,
    excluded: false,
    debug: debug ? {
      weights,
      components: {
        text: { raw: textScore, normalized: normalizedTextScore, weighted: normalizedTextScore * weights.text },
        freshness: { raw: freshnessScore, weighted: freshnessScore * weights.freshness },
        popularity: { raw: popularityScore, weighted: popularityScore * weights.popularity },
        quality: { raw: qualityResult.score, weighted: qualityResult.score * weights.quality, breakdown: qualityResult.breakdown },
      },
      rawScore,
      finalScore,
    } : undefined,
  };
}

/**
 * Rank a list of search results
 */
export function rankResults(results, debug = false) {
  const ranked = results
    .map(result => {
      const scoreResult = calculateFinalScore(result, result.score || 0, debug);
      return {
        ...result,
        ranking: {
          finalScore: scoreResult.finalScore,
          excluded: scoreResult.excluded,
          reason: scoreResult.reason,
          debug: scoreResult.debug,
        },
      };
    })
    .filter(r => !r.ranking.excluded) // Remove excluded results
    .sort((a, b) => {
      // Primary: finalScore desc
      if (b.ranking.finalScore !== a.ranking.finalScore) {
        return b.ranking.finalScore - a.ranking.finalScore;
      }
      // Tie-breaker: updated_at desc
      return new Date(b.updated_at || 0) - new Date(a.updated_at || 0);
    });
  
  return ranked;
}

export { WEIGHTS };

export default {
  calculateFinalScore,
  calculateFreshnessScore,
  calculatePopularityScore,
  calculateAgentQualityScore,
  calculateNonAgentQualityScore,
  rankResults,
  WEIGHTS,
};
