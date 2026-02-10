# Runbook: OpenSearch

## Service Overview

- **Name:** opensearch
- **Port:** 9200 (HTTP), 9300 (transport)
- **Replicas:** 1 (staging), 3 (production)
- **Storage:** 20Gi (staging), 50Gi per node (production)

## Health Check

```bash
# Cluster health
curl -s http://opensearch:9200/_cluster/health?pretty

# Node status
curl -s http://opensearch:9200/_cat/nodes?v

# Index status
curl -s http://opensearch:9200/_cat/indices?v

# Shard allocation
curl -s http://opensearch:9200/_cat/shards?v
```

---

## Issue: Cluster Red

### Symptoms
- `OpenSearchClusterRed` alert firing
- Search queries failing
- Unassigned primary shards

### Diagnosis
```bash
# 1. Check health
curl -s http://opensearch:9200/_cluster/health | jq .

# 2. Find unassigned shards
curl -s http://opensearch:9200/_cat/shards?v | grep UNASSIGNED

# 3. Get allocation explanation
curl -s 'http://opensearch:9200/_cluster/allocation/explain?pretty' \
  -H 'Content-Type: application/json' \
  -d '{"index":"agenium_documents","shard":0,"primary":true}'

# 4. Check node status
curl -s http://opensearch:9200/_cat/nodes?v=true&h=name,heap.percent,disk.used_percent,node.role
```

### Resolution

**If disk full:**
```bash
# Check disk usage
curl -s http://opensearch:9200/_cat/allocation?v

# Delete old indices
curl -s http://opensearch:9200/_cat/indices?v | sort -k3 | head -5
curl -X DELETE http://opensearch:9200/old_index_name

# Lower disk watermark temporarily
curl -X PUT http://opensearch:9200/_cluster/settings \
  -H 'Content-Type: application/json' \
  -d '{"transient":{"cluster.routing.allocation.disk.watermark.high":"95%"}}'
```

**If node down:**
```bash
# Check pod status
kubectl get pods -l app=opensearch

# Check pod logs
kubectl logs opensearch-0 --tail=100

# Describe for events
kubectl describe pod opensearch-0

# If corrupted, delete PVC and let it rebuild
kubectl delete pvc data-opensearch-0  # DANGEROUS - data loss
```

**If shard corruption:**
```bash
# Try to recover unassigned shards
curl -X POST http://opensearch:9200/_cluster/reroute?retry_failed=true

# If still stuck, allocate empty primary (data loss for that shard)
curl -X POST 'http://opensearch:9200/_cluster/reroute' \
  -H 'Content-Type: application/json' \
  -d '{"commands":[{"allocate_empty_primary":{"index":"agenium_documents","shard":0,"node":"opensearch-0","accept_data_loss":true}}]}'
```

---

## Issue: Disk Full

### Symptoms
- `OpenSearchDiskSpaceLow` alert
- Index writes failing
- Cluster going read-only

### Diagnosis
```bash
# Check disk allocation
curl -s http://opensearch:9200/_cat/allocation?v

# Check index sizes
curl -s http://opensearch:9200/_cat/indices?v&s=store.size:desc
```

### Resolution

```bash
# 1. Delete old/unused indices
curl -X DELETE http://opensearch:9200/old_index_name

# 2. Force merge to reclaim space
curl -X POST http://opensearch:9200/agenium_documents/_forcemerge?max_num_segments=1

# 3. If read-only, unlock
curl -X PUT http://opensearch:9200/_all/_settings \
  -H 'Content-Type: application/json' \
  -d '{"index.blocks.read_only_allow_delete":null}'

# 4. Expand PVC (if supported)
kubectl patch pvc data-opensearch-0 -p '{"spec":{"resources":{"requests":{"storage":"100Gi"}}}}'
```

---

## Issue: Shard Problems

### Symptoms
- Yellow cluster (missing replicas)
- Slow queries
- Uneven shard distribution

### Diagnosis
```bash
# Check shard allocation
curl -s http://opensearch:9200/_cat/shards?v

# Check shard sizes
curl -s http://opensearch:9200/_cat/shards?v&s=store:desc

# Check segment count
curl -s http://opensearch:9200/_cat/segments/agenium_documents?v
```

### Resolution

**If too many shards:**
```bash
# Reduce shard count by reindexing
curl -X PUT http://opensearch:9200/agenium_documents_new \
  -H 'Content-Type: application/json' \
  -d '{"settings":{"number_of_shards":3,"number_of_replicas":1}}'

curl -X POST http://opensearch:9200/_reindex \
  -H 'Content-Type: application/json' \
  -d '{"source":{"index":"agenium_documents"},"dest":{"index":"agenium_documents_new"}}'

# Swap aliases
curl -X POST http://opensearch:9200/_aliases \
  -H 'Content-Type: application/json' \
  -d '{"actions":[{"remove":{"index":"agenium_documents","alias":"docs"}},{"add":{"index":"agenium_documents_new","alias":"docs"}}]}'
```

**If uneven distribution:**
```bash
# Rebalance shards
curl -X POST http://opensearch:9200/_cluster/reroute?retry_failed=true

# Move specific shard
curl -X POST http://opensearch:9200/_cluster/reroute \
  -H 'Content-Type: application/json' \
  -d '{"commands":[{"move":{"index":"agenium_documents","shard":0,"from_node":"opensearch-0","to_node":"opensearch-1"}}]}'
```

---

## Backup & Restore

### Create Manual Snapshot
```bash
# Register repository (if not exists)
curl -X PUT http://opensearch:9200/_snapshot/backups \
  -H 'Content-Type: application/json' \
  -d '{"type":"fs","settings":{"location":"/snapshots"}}'

# Create snapshot
curl -X PUT http://opensearch:9200/_snapshot/backups/manual_$(date +%Y%m%d)?wait_for_completion=true
```

### Restore from Snapshot
```bash
# List snapshots
curl -s http://opensearch:9200/_snapshot/backups/_all | jq '.snapshots[].snapshot'

# Close indices
curl -X POST http://opensearch:9200/agenium_documents/_close

# Restore
curl -X POST http://opensearch:9200/_snapshot/backups/snapshot_name/_restore

# Verify
curl -s http://opensearch:9200/_cat/indices?v
```

---

## Performance Tuning

```bash
# Check slow log
curl -s http://opensearch:9200/agenium_documents/_settings | jq '.[].settings.index.search.slowlog'

# Enable slow log
curl -X PUT http://opensearch:9200/agenium_documents/_settings \
  -H 'Content-Type: application/json' \
  -d '{"index.search.slowlog.threshold.query.warn":"10s","index.search.slowlog.threshold.query.info":"5s"}'

# Check thread pools
curl -s http://opensearch:9200/_cat/thread_pool?v

# Check pending tasks
curl -s http://opensearch:9200/_cluster/pending_tasks
```

---

## Rollback Procedure

```bash
# If cluster corrupted beyond repair:
# 1. Scale down all consumers
kubectl scale deployment indexer --replicas=0

# 2. Delete and recreate StatefulSet (data loss)
kubectl delete statefulset opensearch
kubectl delete pvc -l app=opensearch
kubectl apply -k k8s/overlays/production

# 3. Restore from backup
# (See Backup & Restore section)

# 4. Scale up consumers
kubectl scale deployment indexer --replicas=1
```
