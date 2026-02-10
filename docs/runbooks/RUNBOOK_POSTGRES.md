# Runbook: PostgreSQL

## Service Overview

- **Name:** postgres
- **Port:** 5432
- **Database:** agenium_search
- **Storage:** 10Gi (staging), 50Gi (production)

## Health Check

```bash
# Quick connectivity test
kubectl exec -it postgres-0 -- pg_isready -U agenium

# Connection count
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT count(*) FROM pg_stat_activity;"

# Database size
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT pg_size_pretty(pg_database_size('agenium_search'));"

# Table sizes
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) as size
  FROM pg_catalog.pg_statio_user_tables 
  ORDER BY pg_total_relation_size(relid) DESC 
  LIMIT 10;"
```

---

## Issue: Connection Exhaustion

### Symptoms
- `PostgresConnectionsHigh` alert
- "too many connections" errors
- Services unable to connect

### Diagnosis
```bash
# Current connections
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT state, count(*) 
  FROM pg_stat_activity 
  GROUP BY state;"

# Connections by application
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT application_name, count(*) 
  FROM pg_stat_activity 
  GROUP BY application_name 
  ORDER BY count DESC;"

# Check max connections
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SHOW max_connections;"
```

### Resolution

**Kill idle connections:**
```bash
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT pg_terminate_backend(pid) 
  FROM pg_stat_activity 
  WHERE state = 'idle' 
    AND query_start < now() - interval '10 minutes'
    AND pid <> pg_backend_pid();"
```

**Increase max connections:**
```bash
# Edit ConfigMap or restart with higher limit
kubectl exec -it postgres-0 -- psql -U agenium -c "ALTER SYSTEM SET max_connections = 200;"
kubectl rollout restart statefulset postgres
```

**Restart leaking service:**
```bash
# Find which service is leaking
kubectl logs -l app=search-api --tail=100 | grep -i "connection"

# Restart it
kubectl rollout restart deployment search-api
```

---

## Issue: Slow Queries

### Symptoms
- High latency in search-api
- Queries timing out
- High CPU on postgres pod

### Diagnosis
```bash
# Check running queries
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT pid, now() - query_start AS duration, state, query 
  FROM pg_stat_activity 
  WHERE state = 'active' 
  ORDER BY duration DESC 
  LIMIT 10;"

# Check query statistics
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT query, calls, total_time/calls as avg_time, rows 
  FROM pg_stat_statements 
  ORDER BY total_time DESC 
  LIMIT 10;"
```

### Resolution

**Kill long-running query:**
```bash
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT pg_cancel_backend(<pid>);"
# Or force terminate:
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT pg_terminate_backend(<pid>);"
```

**Add missing index:**
```bash
# Check for sequential scans
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT relname, seq_scan, idx_scan 
  FROM pg_stat_user_tables 
  WHERE seq_scan > 100 
  ORDER BY seq_scan DESC;"

# Create index (example)
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  CREATE INDEX CONCURRENTLY idx_documents_uri ON documents(uri);"
```

**Vacuum & Analyze:**
```bash
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "VACUUM ANALYZE;"
```

---

## Issue: Disk Full

### Symptoms
- Write errors
- "no space left on device"
- Database going read-only

### Diagnosis
```bash
# Check disk usage
kubectl exec -it postgres-0 -- df -h /var/lib/postgresql/data

# Check WAL files
kubectl exec -it postgres-0 -- ls -la /var/lib/postgresql/data/pg_wal/

# Check table bloat
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT relname, n_dead_tup, n_live_tup, 
         round(n_dead_tup::numeric / (n_live_tup + 1) * 100, 2) as dead_ratio
  FROM pg_stat_user_tables 
  ORDER BY n_dead_tup DESC 
  LIMIT 10;"
```

### Resolution

**Clean up WAL:**
```bash
# Force checkpoint
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "CHECKPOINT;"

# Remove old WAL (careful!)
kubectl exec -it postgres-0 -- pg_archivecleanup /var/lib/postgresql/data/pg_wal $(ls /var/lib/postgresql/data/pg_wal/*.backup | tail -1)
```

**Vacuum full (downtime required):**
```bash
# Warning: This locks tables
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "VACUUM FULL documents;"
```

**Expand PVC:**
```bash
kubectl patch pvc data-postgres-0 -p '{"spec":{"resources":{"requests":{"storage":"100Gi"}}}}'
```

---

## Issue: Deadlocks

### Symptoms
- `PostgresDeadlocks` alert
- Transaction failures
- Retry loops in application logs

### Diagnosis
```bash
# Check deadlock count
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT datname, deadlocks FROM pg_stat_database WHERE datname = 'agenium_search';"

# Check locks
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT blocked_locks.pid AS blocked_pid,
         blocking_locks.pid AS blocking_pid,
         blocked_activity.query AS blocked_query
  FROM pg_catalog.pg_locks blocked_locks
  JOIN pg_catalog.pg_stat_activity blocked_activity ON blocked_activity.pid = blocked_locks.pid
  JOIN pg_catalog.pg_locks blocking_locks ON blocking_locks.locktype = blocked_locks.locktype
  WHERE NOT blocked_locks.granted;"
```

### Resolution

**Terminate blocking transaction:**
```bash
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT pg_terminate_backend(<blocking_pid>);"
```

**Review application code** for transaction ordering issues.

---

## Backup & Restore

### Manual Backup
```bash
# Create backup
kubectl exec -it postgres-0 -- pg_dump -U agenium -d agenium_search | gzip > backup_$(date +%Y%m%d).sql.gz
```

### Restore
```bash
# Stop writers
kubectl scale deployment dns-crawler agent-prober normalizer indexer --replicas=0

# Restore
gunzip -c backup_20240101.sql.gz | kubectl exec -i postgres-0 -- psql -U agenium -d agenium_search

# Start writers
kubectl scale deployment dns-crawler agent-prober normalizer indexer --replicas=1
```

---

## Rollback Procedure

```bash
# 1. Stop all writers
kubectl scale deployment dns-crawler agent-prober normalizer indexer search-api --replicas=0

# 2. Restore from backup
./scripts/restore-local.sh postgres /path/to/backup.sql.gz

# 3. Verify data
kubectl exec -it postgres-0 -- psql -U agenium -d agenium_search -c "SELECT count(*) FROM documents;"

# 4. Restart services
kubectl scale deployment dns-crawler agent-prober normalizer indexer search-api --replicas=1
```
