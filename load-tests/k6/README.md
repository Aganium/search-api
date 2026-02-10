# k6 Load Tests for agenium-search

## Prerequisites

Install k6: https://k6.io/docs/getting-started/installation/

```bash
# macOS
brew install k6

# Linux (Debian/Ubuntu)
sudo gpg -k
sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update
sudo apt-get install k6

# Docker
docker pull grafana/k6
```

## Test Files

| Test | File | Purpose | Default Rate |
|------|------|---------|--------------|
| Cached Search | `search_cached.js` | Cache hit performance | 500 RPS |
| Uncached Search | `search_uncached.js` | Cache miss performance | 200 RPS |
| Faceted Search | `search_faceted.js` | Aggregation performance | 100 RPS |
| Soak Test | `soak_1h.js` | Long-running stability | 100 RPS |

## Quick Start

```bash
# Start local services
cd ~/agenium-search
make dev-up

# Wait for healthy
./scripts/dev-health.sh

# Run smoke tests (30s each)
k6 run --duration 30s load-tests/k6/search_cached.js
k6 run --duration 30s load-tests/k6/search_uncached.js
k6 run --duration 30s load-tests/k6/search_faceted.js
```

## Full Load Tests

```bash
# Cached: 500 RPS for 2 minutes
k6 run load-tests/k6/search_cached.js

# Uncached: 200 RPS for 2 minutes
k6 run load-tests/k6/search_uncached.js

# Faceted: 100 RPS for 2 minutes
k6 run load-tests/k6/search_faceted.js

# Soak: 100 RPS for 1 hour
k6 run load-tests/k6/soak_1h.js
```

## Custom Configuration

All tests support environment variables:

```bash
# Custom endpoint
SEARCH_API_URL=http://search.example.com k6 run search_cached.js

# Custom rate and duration
RPS=1000 DURATION=5m k6 run search_cached.js

# Combined
SEARCH_API_URL=http://prod.example.com RPS=200 DURATION=10m k6 run search_cached.js
```

## Thresholds (Pass/Fail Criteria)

### Cached Search (`search_cached.js`)
| Metric | Threshold |
|--------|-----------|
| p95 latency | < 200ms |
| p99 latency | < 400ms |
| avg latency | < 100ms |
| error rate | < 1% |

### Uncached Search (`search_uncached.js`)
| Metric | Threshold |
|--------|-----------|
| p95 latency | < 500ms |
| p99 latency | < 800ms |
| avg latency | < 300ms |
| error rate | < 1% |

### Faceted Search (`search_faceted.js`)
| Metric | Threshold |
|--------|-----------|
| p95 latency | < 300ms |
| p99 latency | < 500ms |
| avg latency | < 150ms |
| error rate | < 1% |

### Soak Test (`soak_1h.js`)
| Metric | Threshold |
|--------|-----------|
| p95 latency | < 500ms |
| p99 latency | < 1000ms |
| avg latency | < 250ms |
| error rate | < 1% |

## CI Integration

### Smoke Test (on PR)
```bash
# 30-second smoke with low VUs
k6 run --duration 30s --vus 10 load-tests/k6/search_cached.js
```

### Full Load Test (manual trigger)
```bash
# Run all tests sequentially
for test in search_cached search_uncached search_faceted; do
  k6 run load-tests/k6/${test}.js
done
```

## Output Formats

```bash
# Console (default)
k6 run search_cached.js

# JSON output
k6 run --out json=results.json search_cached.js

# InfluxDB (for Grafana dashboards)
k6 run --out influxdb=http://localhost:8086/k6 search_cached.js

# Multiple outputs
k6 run --out json=results.json --out influxdb=http://localhost:8086/k6 search_cached.js
```

## Docker Usage

```bash
# Using Docker
docker run --rm -i --network=host \
  -v $(pwd)/load-tests/k6:/scripts \
  -e SEARCH_API_URL=http://localhost:8080 \
  grafana/k6 run /scripts/search_cached.js

# With custom duration
docker run --rm -i --network=host \
  -v $(pwd)/load-tests/k6:/scripts \
  -e SEARCH_API_URL=http://localhost:8080 \
  -e DURATION=30s \
  grafana/k6 run /scripts/search_cached.js
```

## Interpreting Results

### Successful Run
```
✓ status 200
✓ has results
✓ latency ok

checks.........................: 100.00% ✓ 30000 ✗ 0
http_req_duration..............: avg=45.2ms min=12ms med=38ms max=234ms p(90)=78ms p(95)=98ms
cached_search_latency..........: avg=45.2ms min=12ms med=38ms max=234ms p(90)=78ms p(95)=98ms
```

### Failed Threshold
```
✗ cached_search_latency
  ↳ p(95)<200..........: 87.3% ✓ 26190 ✗ 3810

FAIL
```

## Troubleshooting

### High Latency
1. Check OpenSearch cluster health
2. Check Redis cache hit ratio
3. Check Postgres connection pool
4. Review slow query logs

### High Error Rate
1. Check service health: `curl /health`
2. Check pod logs: `kubectl logs -l app=search-api`
3. Check resource limits: `kubectl top pods`

### VU Exhaustion
```
WARN[0060] Request Failed  error="context deadline exceeded"
```
Increase `maxVUs` or reduce `rate`.
