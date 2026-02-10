# Runbook: Indexing Pipeline

## Service Overview

The indexing pipeline consists of:
- **dns-crawler** → Discovers agents from DNS system
- **agent-prober** → Probes agents for capabilities
- **mcp-crawler** → Discovers MCP servers
- **resource-crawler** → Crawls resources (APIs, repos, etc.)
- **normalizer** → Normalizes raw data
- **indexer** → Writes to OpenSearch

## Health Check

```bash
# Check all crawler statuses
for svc in dns-crawler agent-prober normalizer indexer signals-collector; do
  echo -n "$svc: "
  curl -s http://$svc:8080/health 2>/dev/null | jq -r '.status' || echo "UNREACHABLE"
done

# Check indexing stats
curl -s http://search-api:8080/stats | jq '.indexing'

# Check document counts
curl -s http://opensearch:9200/_cat/count/agenium_documents?v
```

---

## Issue: Index Lag (Stale Data)

### Symptoms
- `IndexFreshnessStale` alert firing
- New agents not appearing in search
- Document timestamps old

### Diagnosis
```bash
# 1. Check last indexed time
curl -s http://search-api:8080/stats | jq '.last_indexed_at'

# 2. Check NATS queue depth
kubectl exec -it nats-0 -- nats consumer info PROCESSING indexer

# 3. Check crawler logs
kubectl logs -l app=dns-crawler --tail=50 | grep -E "discovered|error"

# 4. Check normalizer backlog
kubectl logs -l app=normalizer --tail=50 | grep -E "processed|backlog"
```

### Resolution

**If crawler not discovering:**
```bash
# Check DNS system connectivity
curl -s http://185.204.169.26:3000/health

# Trigger manual crawl
curl -X POST http://dns-crawler:8082/crawl/trigger

# Check seed files
cat config/agents.json
```

**If NATS backlog:**
```bash
# Check consumer lag
kubectl exec -it nats-0 -- nats consumer info PROCESSING normalizer
kubectl exec -it nats-0 -- nats consumer info PROCESSING indexer

# Restart consumers
kubectl rollout restart deployment normalizer indexer
```

**If indexer stuck:**
```bash
# Check OpenSearch bulk queue
curl -s http://opensearch:9200/_nodes/stats/thread_pool | jq '.nodes[].thread_pool.bulk'

# Check for rejected bulks
curl -s http://opensearch:9200/_cat/thread_pool?v | grep bulk

# Clear indexer state and restart
kubectl rollout restart deployment indexer
```

---

## Issue: Stuck Crawlers

### Symptoms
- No new discoveries
- Crawler pods restarting
- Timeout errors in logs

### Diagnosis
```bash
# 1. Check pod status
kubectl get pods -l role=worker

# 2. Check crawler metrics
curl -s http://dns-crawler:8082/metrics | grep crawler

# 3. Check outbound connectivity
kubectl exec -it deploy/dns-crawler -- curl -s --connect-timeout 5 http://185.204.169.26:3000/health
```

### Resolution

**If DNS system unreachable:**
```bash
# Check NetworkPolicy
kubectl get networkpolicy allow-workers-egress -o yaml

# Test from inside pod
kubectl exec -it deploy/dns-crawler -- curl -v http://185.204.169.26:3000/health
```

**If probe timeout:**
```bash
# Check agent-prober timeouts
kubectl logs -l app=agent-prober --tail=100 | grep timeout

# Increase timeout (if needed)
kubectl set env deployment/agent-prober PROBE_TIMEOUT_MS=30000
```

**If memory issues:**
```bash
# Check memory usage
kubectl top pods -l role=worker

# Increase limits
kubectl patch deployment dns-crawler -p '{"spec":{"template":{"spec":{"containers":[{"name":"dns-crawler","resources":{"limits":{"memory":"512Mi"}}}]}}}}'
```

---

## Issue: Duplicate Documents

### Symptoms
- Same agent appearing multiple times
- Inconsistent document IDs
- Higher than expected document count

### Diagnosis
```bash
# Check for duplicates
curl -s 'http://opensearch:9200/agenium_documents/_search' \
  -H 'Content-Type: application/json' \
  -d '{"size":0,"aggs":{"dup_uris":{"terms":{"field":"uri.keyword","min_doc_count":2}}}}'
```

### Resolution
```bash
# Delete duplicates (keep latest)
curl -X POST 'http://opensearch:9200/agenium_documents/_delete_by_query' \
  -H 'Content-Type: application/json' \
  -d '{"query":{"bool":{"must":[{"term":{"uri.keyword":"duplicate-uri"}}],"must_not":[{"term":{"_id":"keep-this-id"}}]}}}'

# Re-index from source
curl -X POST http://search-api:8080/admin/reindex/agent://duplicate.agent
```

---

## Metrics to Monitor

| Metric | Healthy Range | Alert Threshold |
|--------|---------------|-----------------|
| `indexer_documents_indexed_total` | Increasing | Flat for >10m |
| `normalizer_queue_depth` | < 100 | > 1000 |
| `dns_crawler_agents_discovered_total` | Increasing | Flat for >30m |
| `agent_prober_probe_success_rate` | > 80% | < 50% |

---

## Rollback Procedure

```bash
# Rollback all crawlers
for svc in dns-crawler agent-prober normalizer indexer; do
  kubectl rollout undo deployment $svc
done

# Verify
kubectl rollout status deployment dns-crawler agent-prober normalizer indexer
```

---

## Manual Re-indexing

```bash
# Re-index all documents (careful - heavy operation)
curl -X POST http://search-api:8080/admin/reindex/all

# Re-index specific type
curl -X POST http://search-api:8080/admin/reindex/type/agent

# Re-index single document
curl -X POST http://search-api:8080/admin/reindex/agent://specific.agent
```
