# Agenium Search — Ranking Specification

> **Version:** 0.1.0  
> **Status:** Initial Implementation

## Overview

The ranking system combines multiple signals to produce a final score for each document in search results. The goal is to surface the most relevant, reliable, and useful agents/resources.

## Ranking Formula

```
FinalScore = (
    w1 × TextMatch +
    w2 × Availability +
    w3 × Latency +
    w4 × Reliability +
    w5 × Trust +
    w6 × Freshness
) × Penalties
```

### Default Weights (v0.1)

| Weight | Signal | Value | Description |
|--------|--------|-------|-------------|
| w1 | TextMatch | 0.35 | Full-text relevance |
| w2 | Availability | 0.15 | Current health status |
| w3 | Latency | 0.10 | Response time percentile |
| w4 | Reliability | 0.15 | Error rate inverse |
| w5 | Trust | 0.15 | Trust score |
| w6 | Freshness | 0.10 | Recency of update |

**Total: 1.00**

---

## Signal Definitions

### TextMatch (0.0 - 1.0)

OpenSearch BM25 score normalized to 0-1 range.

```
TextMatch = min(1.0, opensearch_score / max_score)
```

Field boosts:
- `name`: 3.0x
- `description`: 1.5x
- `tags`: 2.0x
- `capabilities`: 2.5x
- `methods.name`: 1.5x
- `methods.description`: 1.0x

### Availability (0.0 - 1.0)

Current health status mapped to score:

| Health | Score |
|--------|-------|
| healthy | 1.0 |
| degraded | 0.5 |
| unhealthy | 0.1 |
| unknown | 0.3 |

### Latency (0.0 - 1.0)

Inverse latency score based on p95 response time:

```
Latency = 1.0 - min(1.0, latency_p95 / 5000)
```

| P95 Latency | Score |
|-------------|-------|
| < 100ms | 0.98+ |
| 100-500ms | 0.90-0.98 |
| 500-1000ms | 0.80-0.90 |
| 1000-2000ms | 0.60-0.80 |
| > 5000ms | 0.00 |

### Reliability (0.0 - 1.0)

Inverse error rate over 24 hours:

```
Reliability = 1.0 - error_rate_24h
```

| Error Rate | Score |
|------------|-------|
| 0% | 1.00 |
| < 1% | 0.99+ |
| 1-5% | 0.95-0.99 |
| 5-10% | 0.90-0.95 |
| > 50% | < 0.50 |

### Trust (0.0 - 1.0)

Pre-computed trust score based on:
- Key verification status
- Historical behavior
- Community reports
- Source reputation

```
Trust = signals.trust_score
```

### Freshness (0.0 - 1.0)

Decay function based on last update:

```
days_since_update = (now - updated_at) / (24 * 60 * 60 * 1000)
Freshness = exp(-days_since_update / 30)
```

| Days Since Update | Score |
|-------------------|-------|
| 0 (today) | 1.00 |
| 7 days | 0.79 |
| 14 days | 0.63 |
| 30 days | 0.37 |
| 60 days | 0.14 |
| 90 days | 0.05 |

---

## Penalties

Penalties multiply the final score:

### Quarantine Penalty

```
if (quarantined) {
  return 0  // Do not return in search
}
```

### Trust Failure Penalty

```
if (trust_score < 0.2 || key_mismatch) {
  return 0  // Do not return in search
}
```

### Incomplete Data Penalty

```
if (missing_signals) {
  penalty = 0.8
}
```

### Age Penalty (for static resources)

```
if (type == 'repo' && days_since_commit > 365) {
  penalty *= 0.7
}
```

---

## Query Modifiers

### Type Boost

Different document types have different base relevance:

| Type | Boost |
|------|-------|
| agent | 1.2x |
| mcp_server | 1.1x |
| tool | 1.0x |
| api_spec | 0.9x |
| prompt_pack | 0.8x |
| workflow | 0.9x |
| repo | 0.7x |
| package | 0.8x |

### Capability Match Boost

Exact capability match:
```
if (query.capability in doc.capabilities) {
  boost *= 1.5
}
```

### Tag Match Boost

```
tag_matches = intersection(query.tags, doc.tags).length
boost *= 1 + (0.1 * tag_matches)
```

---

## Implementation

### OpenSearch Query

```json
{
  "query": {
    "function_score": {
      "query": {
        "bool": {
          "must": [
            {
              "multi_match": {
                "query": "{{query}}",
                "fields": ["name^3", "description^1.5", "tags^2", "agent.capabilities^2.5"],
                "type": "best_fields",
                "fuzziness": "AUTO"
              }
            }
          ],
          "filter": [
            { "term": { "signals.health": "healthy" } },
            { "range": { "signals.trust_score": { "gte": 0.2 } } }
          ],
          "must_not": [
            { "term": { "quarantined": true } }
          ]
        }
      },
      "functions": [
        {
          "filter": { "term": { "signals.health": "healthy" } },
          "weight": 1.0
        },
        {
          "filter": { "term": { "signals.health": "degraded" } },
          "weight": 0.5
        },
        {
          "script_score": {
            "script": {
              "source": "1.0 - Math.min(1.0, doc['signals.latency_p95'].value / 5000.0)"
            }
          }
        },
        {
          "script_score": {
            "script": {
              "source": "1.0 - doc['signals.error_rate_24h'].value"
            }
          }
        },
        {
          "field_value_factor": {
            "field": "signals.trust_score",
            "factor": 1.0,
            "modifier": "none",
            "missing": 0.5
          }
        },
        {
          "exp": {
            "updated_at": {
              "scale": "30d",
              "decay": 0.5
            }
          }
        }
      ],
      "score_mode": "sum",
      "boost_mode": "multiply"
    }
  }
}
```

### Scoring in Code

```typescript
interface ScoringParams {
  textMatch: number;      // From OpenSearch
  health: HealthStatus;
  latencyP95: number;
  errorRate24h: number;
  trustScore: number;
  updatedAt: Date;
  quarantined: boolean;
  keyVerified: boolean;
}

function calculateScore(params: ScoringParams): number {
  // Hard exclusions
  if (params.quarantined) return 0;
  if (params.trustScore < 0.2) return 0;
  if (!params.keyVerified && params.trustScore < 0.5) return 0;

  // Calculate component scores
  const availability = healthToScore(params.health);
  const latency = 1.0 - Math.min(1.0, params.latencyP95 / 5000);
  const reliability = 1.0 - params.errorRate24h;
  const trust = params.trustScore;
  const freshness = calculateFreshness(params.updatedAt);

  // Weighted sum
  const score = (
    0.35 * params.textMatch +
    0.15 * availability +
    0.10 * latency +
    0.15 * reliability +
    0.15 * trust +
    0.10 * freshness
  );

  return Math.min(1.0, Math.max(0.0, score));
}

function healthToScore(health: HealthStatus): number {
  switch (health) {
    case 'healthy': return 1.0;
    case 'degraded': return 0.5;
    case 'unhealthy': return 0.1;
    default: return 0.3;
  }
}

function calculateFreshness(updatedAt: Date): number {
  const daysSinceUpdate = (Date.now() - updatedAt.getTime()) / (24 * 60 * 60 * 1000);
  return Math.exp(-daysSinceUpdate / 30);
}
```

---

## Tuning & Calibration

### A/B Testing Fields

Reserved fields for future A/B testing:
- `ranking_version`: Version of ranking algorithm
- `experiment_id`: Active experiment ID
- `experiment_variant`: A/B variant

### Feedback Signals (Future)

Planned signals for ranking improvement:
- Click-through rate per result position
- Time-to-first-action after search
- Explicit user feedback (thumbs up/down)
- Agent usage after discovery

### Weight Adjustment Process

1. Collect search analytics (clicks, conversions)
2. Train linear model on engagement signals
3. Validate on holdout set
4. Deploy new weights with experiment flag
5. Gradual rollout with monitoring

---

## Exclusion Rules

### Hard Exclusions (Never Return)

| Condition | Reason |
|-----------|--------|
| `quarantined = true` | Explicitly blocked |
| `trust_score < 0.2` | Too risky |
| `key_mismatch = true` | Security concern |
| `deleted = true` | No longer exists |

### Soft Exclusions (Demoted Heavily)

| Condition | Penalty |
|-----------|---------|
| `health = unhealthy` | 0.1x |
| `error_rate_24h > 0.5` | 0.2x |
| `no_probe_30d = true` | 0.3x |
| `incomplete_data = true` | 0.5x |

---

## Monitoring

### Key Metrics

- Mean reciprocal rank (MRR) of clicked results
- Normalized discounted cumulative gain (NDCG)
- Zero-result query rate
- Average score distribution per query
- Exclusion rate (quarantine, trust)

### Alerts

- Spike in zero-result queries (>5% increase)
- Shift in score distribution (>10% change)
- High exclusion rate (>20% of results)
