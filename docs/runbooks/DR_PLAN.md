# Disaster Recovery Plan

## Recovery Objectives

| Metric | Target | Notes |
|--------|--------|-------|
| **RTO** (Recovery Time Objective) | 30 minutes | Time to restore service |
| **RPO** (Recovery Point Objective) | 24 hours | Maximum acceptable data loss |
| **MTTR** (Mean Time To Recovery) | < 1 hour | Average recovery time |

---

## Backup Strategy

### Components Backed Up

| Component | Method | Schedule | Retention | Location |
|-----------|--------|----------|-----------|----------|
| PostgreSQL | pg_dump | Daily 02:00 UTC | 7 days | S3 / PVC |
| OpenSearch | Snapshot | Daily 03:00 UTC | 7 snapshots | S3 / repo |
| Kubernetes Configs | Git | On change | Unlimited | GitHub |
| Secrets | Sealed Secrets | On change | Vault | Encrypted |

### Backup Verification

Run monthly:
```bash
# Test Postgres restore
./scripts/restore-local.sh postgres $(ls -t backups/*.sql.gz | head -1)

# Test OpenSearch restore
curl -X POST http://opensearch:9200/_snapshot/backups/latest/_restore?wait_for_completion=false

# Verify data integrity
curl http://search-api:8080/stats | jq '.document_count'
```

---

## Incident Severity Levels

| Level | Impact | RTO Target | Examples |
|-------|--------|------------|----------|
| **SEV-1** | Complete outage | 15 min | All services down, data loss |
| **SEV-2** | Major degradation | 30 min | Search unavailable, partial data |
| **SEV-3** | Minor impact | 4 hours | Single service down, slow responses |
| **SEV-4** | Minimal | Next business day | Cosmetic, non-critical |

---

## Recovery Scenarios

### Scenario 1: Single Service Failure

**Impact:** One microservice down  
**RTO:** 5 minutes

```bash
# 1. Identify failed service
kubectl get pods -l app.kubernetes.io/part-of=agenium-search | grep -v Running

# 2. Check logs
kubectl logs -l app=<service> --tail=100

# 3. Restart service
kubectl rollout restart deployment <service>

# 4. Verify recovery
kubectl rollout status deployment <service>
curl http://<service>:8080/health
```

### Scenario 2: Database Corruption

**Impact:** Data integrity compromised  
**RTO:** 30 minutes  
**RPO:** 24 hours

```bash
# 1. Stop all writers immediately
kubectl scale deployment dns-crawler agent-prober normalizer indexer search-api --replicas=0

# 2. Assess damage
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT relname, n_dead_tup, n_live_tup FROM pg_stat_user_tables;"

# 3. If minor, repair
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "VACUUM FULL; REINDEX DATABASE agenium_search;"

# 4. If major, restore from backup
kubectl create job pg-restore --from=cronjob/postgres-backup -- /scripts/restore.sh s3://bucket/postgres/LATEST.sql.gz

# 5. Verify data
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT count(*) FROM documents;"

# 6. Restart services
kubectl scale deployment dns-crawler agent-prober normalizer indexer search-api --replicas=1
```

### Scenario 3: OpenSearch Cluster Failure

**Impact:** Search unavailable  
**RTO:** 30 minutes

```bash
# 1. Check cluster status
curl -s http://opensearch:9200/_cluster/health

# 2. If red, check shards
curl -s http://opensearch:9200/_cat/shards?v | grep UNASSIGNED

# 3. Try auto-recovery
curl -X POST http://opensearch:9200/_cluster/reroute?retry_failed=true

# 4. If still red, restore from snapshot
curl -X POST http://opensearch:9200/agenium_documents/_close
curl -X POST http://opensearch:9200/_snapshot/backups/latest/_restore

# 5. Verify
curl -s http://opensearch:9200/_cluster/health
curl -s http://opensearch:9200/_cat/indices?v
```

### Scenario 4: Complete Cluster Loss

**Impact:** All services unavailable  
**RTO:** 30-60 minutes  
**RPO:** 24 hours

```bash
# Phase 1: Infrastructure Recovery (Ops Team)
# - Provision new cluster or restore etcd
# - Verify node health
kubectl get nodes

# Phase 2: Deploy Application
kubectl apply -k k8s/overlays/production

# Phase 3: Wait for Infrastructure
kubectl -n agenium-search wait --for=condition=ready pod -l tier=infra --timeout=300s

# Phase 4: Restore PostgreSQL
kubectl -n agenium-search create job pg-restore --from=cronjob/postgres-backup \
  -- /scripts/restore.sh s3://bucket/postgres/LATEST.sql.gz

# Phase 5: Restore OpenSearch
# Wait for cluster green/yellow, then restore
sleep 60
curl -X POST http://opensearch:9200/_snapshot/backups/latest/_restore

# Phase 6: Verify
./scripts/verify-recovery.sh
```

### Scenario 5: Region/Cloud Failure

**Impact:** Primary region unavailable  
**RTO:** 1-4 hours

**Prerequisites:**
- DR region provisioned
- Cross-region backup replication enabled
- DNS failover configured

```bash
# 1. Failover DNS
# Update DNS records to point to DR region

# 2. Deploy to DR region
kubectl config use-context dr-cluster
kubectl apply -k k8s/overlays/production

# 3. Restore data from cross-region backups
# (Same as Scenario 4, Phase 4-5)

# 4. Verify and announce recovery
```

---

## Restore Steps (Detailed)

### PostgreSQL Restore

```bash
# 1. List available backups
aws s3 ls s3://agenium-search-backups/postgres/ | sort | tail -5

# 2. Download backup
aws s3 cp s3://agenium-search-backups/postgres/20240101_020000.sql.gz /tmp/

# 3. Stop services
kubectl scale deployment --all --replicas=0 -n agenium-search

# 4. Drop and recreate database
kubectl exec -it postgres-0 -- psql -U agenium -c "DROP DATABASE IF EXISTS agenium_search;"
kubectl exec -it postgres-0 -- psql -U agenium -c "CREATE DATABASE agenium_search;"

# 5. Restore
gunzip -c /tmp/20240101_020000.sql.gz | kubectl exec -i postgres-0 -- psql -U agenium -d agenium_search

# 6. Verify
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT count(*) FROM documents;"
```

### OpenSearch Restore

```bash
# 1. List snapshots
curl -s http://opensearch:9200/_snapshot/backups/_all | jq '.snapshots[].snapshot'

# 2. Close indices
curl -X POST http://opensearch:9200/agenium_*/_close

# 3. Restore
curl -X POST 'http://opensearch:9200/_snapshot/backups/snapshot_20240101_030000/_restore?wait_for_completion=true' \
  -H 'Content-Type: application/json' \
  -d '{"indices":"agenium_*","ignore_unavailable":true}'

# 4. Verify
curl -s http://opensearch:9200/_cat/indices/agenium_*?v
curl -s http://opensearch:9200/agenium_documents/_count | jq '.count'
```

---

## Verification Checklist

After any recovery, verify:

### Health Checks
- [ ] `curl /health` returns 200 on all services
- [ ] `curl /ready` returns 200 on all services
- [ ] All pods in Running state
- [ ] No CrashLoopBackOff
- [ ] No pending PVCs

### Data Verification
- [ ] PostgreSQL table counts match expected
- [ ] OpenSearch document count matches expected
- [ ] Test search returns results
- [ ] Recent documents visible

### Functionality Tests
```bash
# Search test
curl "http://search-api:8080/search?q=agent&limit=1" | jq '.results | length'

# Stats test
curl http://search-api:8080/stats | jq '.document_count'

# Faceted search test
curl "http://search-api:8080/search/faceted?q=*" | jq '.counts_by_type'
```

### Monitoring Verification
- [ ] Prometheus targets UP
- [ ] Grafana dashboards loading
- [ ] Alerts not firing
- [ ] Metrics flowing

### Pipeline Verification
- [ ] Crawlers discovering new data
- [ ] Normalizer processing events
- [ ] Indexer writing to OpenSearch
- [ ] Cache hit ratio normal

---

## Rollback Procedure

### Application Rollback

```bash
# Rollback to previous version
kubectl rollout undo deployment search-api
kubectl rollout undo deployment dns-crawler
kubectl rollout undo deployment indexer
# ... repeat for all services

# Or rollback entire namespace
for deploy in $(kubectl get deployments -n agenium-search -o name); do
  kubectl rollout undo $deploy
done

# Verify
kubectl rollout status deployment --all -n agenium-search
```

### Configuration Rollback

```bash
# Get previous ConfigMap from Git
git log --oneline k8s/base/configmaps/

# Restore specific version
git checkout <commit-hash> -- k8s/base/configmaps/app-config.yaml
kubectl apply -f k8s/base/configmaps/app-config.yaml

# Restart services to pick up changes
kubectl rollout restart deployment --all -n agenium-search
```

---

## Communication Checklist

### During Incident
- [ ] Acknowledge alert within 5 minutes
- [ ] Create incident channel
- [ ] Post initial status
- [ ] Update every 15 minutes
- [ ] Notify stakeholders if SEV-1/2

### Post Recovery
- [ ] Announce resolution
- [ ] Document timeline
- [ ] Schedule post-mortem (SEV-1/2)
- [ ] Update runbooks if needed
- [ ] Verify backup schedule running

---

## Contacts

| Role | Contact | Notes |
|------|---------|-------|
| Primary On-Call | PagerDuty | 24/7 |
| Secondary On-Call | PagerDuty escalation | 24/7 |
| Platform Lead | @platform-lead | Business hours |
| Database Admin | @dba-team | For complex DB issues |
| Security | @security-oncall | For security incidents |
| Cloud Provider | Support ticket | For infrastructure issues |

---

## DR Testing Schedule

| Test | Frequency | Last Run | Next Run |
|------|-----------|----------|----------|
| Postgres restore | Monthly | - | TBD |
| OpenSearch restore | Monthly | - | TBD |
| Full DR drill | Quarterly | - | TBD |
| Backup verification | Weekly | - | TBD |
