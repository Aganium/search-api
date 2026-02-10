# Disaster Recovery Runbook

## Recovery Targets

| Metric | Target | Description |
|--------|--------|-------------|
| **RTO** | 30 minutes | Recovery Time Objective - time to restore service |
| **RPO** | 24 hours | Recovery Point Objective - max data loss tolerance |

## Backup Schedule

| Component | Frequency | Retention | Location |
|-----------|-----------|-----------|----------|
| PostgreSQL | Daily @ 02:00 UTC | 7 days | S3 / backup PVC |
| OpenSearch | Daily @ 03:00 UTC | 7 days | S3 / snapshot repo |
| ConfigMaps | On change | Git history | GitHub |
| Secrets | Manual | Vault/sealed-secrets | Encrypted storage |

---

## Scenario 1: Search API Down (Single Pod)

**Symptoms:** 
- Intermittent 503 errors
- Some requests succeeding
- HPA not triggered

**Resolution:**
```bash
# 1. Check pod status
kubectl -n agenium-search get pods -l app=search-api

# 2. Check logs for crash reason
kubectl -n agenium-search logs -l app=search-api --tail=100

# 3. If OOMKilled, increase memory
kubectl -n agenium-search patch deployment search-api \
  -p '{"spec":{"template":{"spec":{"containers":[{"name":"search-api","resources":{"limits":{"memory":"2Gi"}}}]}}}}'

# 4. If CrashLoopBackOff, check dependencies
kubectl -n agenium-search exec -it deploy/search-api -- curl -s http://postgres:5432 || echo "Postgres down"
kubectl -n agenium-search exec -it deploy/search-api -- curl -s http://opensearch:9200 || echo "OpenSearch down"

# 5. Force restart
kubectl -n agenium-search rollout restart deployment search-api
```

**RTO:** 5 minutes

---

## Scenario 2: OpenSearch Cluster Red

**Symptoms:**
- Search queries failing
- `OpenSearchClusterRed` alert firing
- Unassigned primary shards

**Resolution:**
```bash
# 1. Check cluster health
curl -s http://opensearch:9200/_cluster/health?pretty

# 2. Check unassigned shards
curl -s http://opensearch:9200/_cat/shards?v | grep UNASSIGNED

# 3. Check node status
curl -s http://opensearch:9200/_cat/nodes?v

# 4. If disk full, clear old indices
curl -s http://opensearch:9200/_cat/indices?v | sort -k3
curl -X DELETE http://opensearch:9200/agenium_documents_old

# 5. If node down, check StatefulSet
kubectl -n agenium-search get pods -l app=opensearch
kubectl -n agenium-search describe pod opensearch-0

# 6. Force shard allocation (last resort)
curl -X POST http://opensearch:9200/_cluster/reroute?retry_failed=true

# 7. If data loss, restore from snapshot
/scripts/restore-opensearch.sh <snapshot_name>
```

**RTO:** 15-30 minutes

---

## Scenario 3: PostgreSQL Data Corruption

**Symptoms:**
- Query errors
- Foreign key violations
- Inconsistent data

**Resolution:**
```bash
# 1. Stop all writers
kubectl -n agenium-search scale deployment dns-crawler agent-prober normalizer indexer --replicas=0

# 2. Check database connectivity
kubectl -n agenium-search exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT 1"

# 3. Check for corruption
kubectl -n agenium-search exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT schemaname, relname, n_dead_tup, n_live_tup 
  FROM pg_stat_user_tables 
  ORDER BY n_dead_tup DESC;"

# 4. If corruption confirmed, restore from backup
# List available backups
aws s3 ls s3://agenium-search-backups/postgres/ --endpoint-url $BACKUP_S3_ENDPOINT

# 5. Stop search-api
kubectl -n agenium-search scale deployment search-api --replicas=0

# 6. Restore database
kubectl -n agenium-search create job postgres-restore --from=cronjob/postgres-backup \
  -- /scripts/restore.sh s3://bucket/postgres/TIMESTAMP.sql.gz

# 7. Verify data
kubectl -n agenium-search exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT COUNT(*) FROM documents;
  SELECT COUNT(*) FROM agents;
  SELECT COUNT(*) FROM crawl_history;"

# 8. Restart services
kubectl -n agenium-search scale deployment dns-crawler agent-prober normalizer indexer search-api --replicas=1
```

**RTO:** 30 minutes  
**RPO:** 24 hours (last backup)

---

## Scenario 4: Complete Cluster Loss

**Symptoms:**
- All pods unavailable
- Kubernetes cluster unreachable
- Node failures

**Resolution:**

### Phase 1: Infrastructure Recovery (Ops Team)
```bash
# 1. Provision new cluster (if needed)
# 2. Restore cluster state from etcd backup
# 3. Verify node health
kubectl get nodes
```

### Phase 2: Namespace Recovery
```bash
# 1. Apply base manifests
kubectl apply -k k8s/overlays/production

# 2. Wait for infrastructure pods
kubectl -n agenium-search wait --for=condition=ready pod -l tier=infra --timeout=300s
```

### Phase 3: Data Recovery
```bash
# 1. Restore PostgreSQL
kubectl -n agenium-search create job postgres-restore --from=cronjob/postgres-backup \
  -- /scripts/restore.sh s3://bucket/postgres/LATEST.sql.gz

# 2. Restore OpenSearch (after Postgres)
kubectl -n agenium-search exec -it deploy/opensearch -- \
  /scripts/restore.sh <latest_snapshot>

# 3. Verify data integrity
curl http://search-api:8080/stats
```

### Phase 4: Service Verification
```bash
# 1. Health checks
curl http://search-api:8080/health
curl http://search-api:8080/ready

# 2. Test search
curl "http://search-api:8080/search?q=test&limit=1"

# 3. Verify all crawlers running
kubectl -n agenium-search get pods -l role=worker
```

**RTO:** 30 minutes (assuming backups available)  
**RPO:** 24 hours

---

## Scenario 5: NATS Message Loss

**Symptoms:**
- Events not processing
- Indexing stopped
- Crawlers publishing but no consumption

**Resolution:**
```bash
# 1. Check NATS cluster health
kubectl -n agenium-search exec -it nats-0 -- nats server info

# 2. Check stream status
kubectl -n agenium-search exec -it nats-0 -- nats stream ls

# 3. If stream corrupted, recreate
kubectl -n agenium-search exec -it nats-0 -- nats stream rm DISCOVERY --force
kubectl -n agenium-search exec -it nats-0 -- nats stream add DISCOVERY \
  --subjects="discovery.>" --retention=limits --max-msgs=100000

# 4. Re-trigger crawl to repopulate
curl -X POST http://dns-crawler:8082/crawl/trigger
```

**RTO:** 10 minutes  
**RPO:** 0 (stateless, re-crawl recovers data)

---

## Recovery Verification Checklist

After any recovery:

- [ ] `curl /health` returns 200 on all services
- [ ] `curl /stats` shows expected document count
- [ ] `curl /search?q=agent` returns results
- [ ] Grafana dashboards show metrics flowing
- [ ] Prometheus alerts cleared
- [ ] All pods in Running state
- [ ] No CrashLoopBackOff
- [ ] HPA functioning (manual scale test)
- [ ] Backup job scheduled for next cycle

---

## Escalation Contacts

| Level | Contact | When |
|-------|---------|------|
| L1 | On-call SRE | First response |
| L2 | Platform Team | Infrastructure issues |
| L3 | Data Team | Data corruption |
| Vendor | Cloud Provider Support | Cluster-level issues |

---

## Post-Incident

1. **Document** the incident in incident tracker
2. **Root Cause Analysis** within 48 hours
3. **Runbook Update** if new scenarios discovered
4. **Backup Verification** - test restore within 1 week
