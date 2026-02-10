# Runbook: Search API

## Service Overview

- **Name:** search-api
- **Port:** 8080
- **Replicas:** 2 (staging), 3+ (production)
- **Dependencies:** PostgreSQL, OpenSearch, Redis, NATS

## Health Check

```bash
# Quick health
curl -s http://search-api:8080/health | jq .

# Detailed readiness
curl -s http://search-api:8080/ready | jq .

# Stats
curl -s http://search-api:8080/stats | jq .
```

---

## Issue: Latency Spike

### Symptoms
- p95 latency > 200ms (cached) or > 500ms (uncached)
- `SearchLatencyP95High` alert firing
- Slow dashboard loading

### Diagnosis
```bash
# 1. Check cache hit ratio
curl -s http://search-api:8080/stats | jq '.cache'

# 2. Check OpenSearch latency
curl -s http://opensearch:9200/_nodes/stats/indices | jq '.nodes[].indices.search'

# 3. Check active queries
curl -s http://opensearch:9200/_tasks?actions=*search*

# 4. Check Redis connectivity
redis-cli -h redis ping
redis-cli -h redis info | grep connected
```

### Resolution

**If cache miss rate high:**
```bash
# Warm cache
curl "http://search-api:8080/search?q=agent&limit=100"
curl "http://search-api:8080/search?q=mcp&limit=100"

# Check Redis memory
redis-cli -h redis info memory
```

**If OpenSearch slow:**
```bash
# Check cluster health
curl -s http://opensearch:9200/_cluster/health

# Check hot threads
curl -s http://opensearch:9200/_nodes/hot_threads

# Force merge if fragmented
curl -X POST "http://opensearch:9200/agenium_documents/_forcemerge?max_num_segments=1"
```

**If connection pool exhausted:**
```bash
# Check Postgres connections
kubectl exec -it postgres-0 -- psql -U agenium -c "SELECT count(*) FROM pg_stat_activity;"

# Restart to reset pools
kubectl rollout restart deployment search-api
```

---

## Issue: 5xx Errors

### Symptoms
- HTTP 500/502/503 responses
- `SearchAPIAvailabilitySLOBreach` alert
- Client timeouts

### Diagnosis
```bash
# 1. Check pod status
kubectl get pods -l app=search-api

# 2. Check recent logs
kubectl logs -l app=search-api --tail=100 | grep -i error

# 3. Check events
kubectl get events --sort-by='.lastTimestamp' | grep search-api

# 4. Check resource usage
kubectl top pods -l app=search-api
```

### Resolution

**If OOMKilled:**
```bash
# Increase memory limit
kubectl patch deployment search-api -p '{"spec":{"template":{"spec":{"containers":[{"name":"search-api","resources":{"limits":{"memory":"2Gi"}}}]}}}}'
```

**If dependency down:**
```bash
# Check each dependency
for svc in postgres:5432 redis:6379 opensearch:9200 nats:4222; do
  host=$(echo $svc | cut -d: -f1)
  port=$(echo $svc | cut -d: -f2)
  nc -zv $host $port 2>&1 | head -1
done
```

**If crash loop:**
```bash
# Get crash reason
kubectl describe pod -l app=search-api | grep -A5 "Last State"

# Check previous logs
kubectl logs -l app=search-api --previous --tail=50
```

---

## Issue: Cache Invalidation Problems

### Symptoms
- Stale search results
- Updates not reflecting
- Inconsistent results

### Diagnosis
```bash
# Check cache TTL
curl -s http://search-api:8080/stats | jq '.cache.ttl'

# Check Redis keys
redis-cli -h redis keys "search:*" | wc -l
```

### Resolution
```bash
# Flush all search cache
redis-cli -h redis keys "search:*" | xargs redis-cli -h redis del

# Or specific query
redis-cli -h redis del "search:agent:10:0"

# Force re-index specific doc
curl -X POST "http://search-api:8080/admin/reindex/agent://example.agent"
```

---

## Rollback Procedure

```bash
# 1. Get previous revision
kubectl rollout history deployment search-api

# 2. Rollback to previous
kubectl rollout undo deployment search-api

# 3. Or rollback to specific revision
kubectl rollout undo deployment search-api --to-revision=2

# 4. Verify
kubectl rollout status deployment search-api
```

---

## Scaling

```bash
# Manual scale
kubectl scale deployment search-api --replicas=5

# Check HPA status
kubectl get hpa search-api-hpa

# Describe HPA
kubectl describe hpa search-api-hpa
```

---

## Communication Checklist

- [ ] Acknowledge alert
- [ ] Post in #incidents channel
- [ ] Identify severity (SEV-1/2/3)
- [ ] Begin diagnosis
- [ ] Update status every 15 minutes
- [ ] Notify when resolved
- [ ] Schedule post-mortem if SEV-1/2
