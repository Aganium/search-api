# Incident Response Playbook

## Severity Levels

| Severity | Definition | Response Time | Examples |
|----------|------------|---------------|----------|
| **SEV-1** | Complete outage | 15 minutes | All search failing, data loss |
| **SEV-2** | Partial outage | 30 minutes | >10% errors, degraded latency |
| **SEV-3** | Minor issue | 4 hours | Single worker down, warnings |
| **SEV-4** | Low priority | Next business day | Dashboard issues, docs |

---

## Alert Response Matrix

### Critical Alerts (SEV-1/SEV-2)

| Alert | Immediate Action | Escalation |
|-------|------------------|------------|
| `SearchAPIAvailabilitySLOBreach` | Check pods, check dependencies | L2 if >5min |
| `OpenSearchClusterRed` | Check shards, check disk | L2 immediate |
| `ServiceDown` | Restart, check logs | L2 if restart fails |
| `PostgresConnectionsHigh` | Kill idle, increase limits | L2 if >90% |

### Warning Alerts (SEV-3)

| Alert | Response | Escalation |
|-------|----------|------------|
| `SearchLatencyP95High` | Check cache, check load | L1 monitoring |
| `IndexFreshnessStale` | Check crawlers, check NATS | L2 if >30min |
| `OpenSearchClusterYellow` | Monitor, plan maintenance | L1 if >2h |
| `PodRestartingFrequently` | Check logs, OOM? | L2 if >5 restarts |

---

## Incident Workflow

### 1. Detection (0-5 minutes)
```
┌─────────────────────────────────────────────────────────┐
│  Alert Fires → PagerDuty/Slack → Acknowledge Alert      │
└─────────────────────────────────────────────────────────┘
```

**Actions:**
- Acknowledge alert in monitoring system
- Open incident channel: `#incident-YYYYMMDD-HHmm`
- Post initial status: "Investigating [ALERT_NAME]"

### 2. Triage (5-15 minutes)

**Quick Checks:**
```bash
# Service health
curl -s http://search-api:8080/health | jq .

# Recent errors
kubectl -n agenium-search logs -l app=search-api --since=5m | grep -i error | tail -20

# Pod status
kubectl -n agenium-search get pods -o wide

# Resource pressure
kubectl -n agenium-search top pods
```

**Determine:**
- [ ] What's broken? (search, indexing, specific feature)
- [ ] When did it start? (correlate with deployments)
- [ ] How many users affected? (error rate)
- [ ] Is it getting worse? (trend)

### 3. Mitigation (15-30 minutes)

**Common Mitigations:**

```bash
# Restart problematic pods
kubectl -n agenium-search rollout restart deployment search-api

# Scale up if load-related
kubectl -n agenium-search scale deployment search-api --replicas=5

# Disable problematic feature
kubectl -n agenium-search set env deployment/search-api FEATURE_X_ENABLED=false

# Rollback recent deployment
kubectl -n agenium-search rollout undo deployment search-api

# Drain traffic from bad node
kubectl drain <node-name> --ignore-daemonsets
```

### 4. Resolution

**Verify Fix:**
```bash
# Health check
curl http://search-api:8080/health

# Test search
curl "http://search-api:8080/search?q=test" | jq '.results | length'

# Check error rate
curl -s http://prometheus:9090/api/v1/query?query='rate(http_requests_total{code=~"5.."}[5m])'
```

**Communicate:**
- Post resolution in incident channel
- Update status page
- Notify stakeholders

### 5. Post-Incident

**Within 24 hours:**
- [ ] Create incident report
- [ ] Identify root cause
- [ ] List action items

**Within 1 week:**
- [ ] Complete post-mortem document
- [ ] Implement preventive measures
- [ ] Update runbooks if needed

---

## Debugging Commands Cheatsheet

### Service Health
```bash
# All service health at once
for svc in search-api dns-crawler agent-prober normalizer indexer signals-collector; do
  echo -n "$svc: "
  kubectl -n agenium-search exec deploy/$svc -- curl -s localhost:8080/health 2>/dev/null || echo "FAILED"
done
```

### Log Analysis
```bash
# Errors across all services
kubectl -n agenium-search logs -l app.kubernetes.io/part-of=agenium-search --since=10m | grep -E "error|Error|ERROR" | sort | uniq -c | sort -rn

# Slow requests
kubectl -n agenium-search logs -l app=search-api --since=10m | grep "duration" | awk -F'duration=' '{print $2}' | sort -n | tail -20
```

### Database Checks
```bash
# Active queries
kubectl -n agenium-search exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT pid, now() - pg_stat_activity.query_start AS duration, query 
  FROM pg_stat_activity 
  WHERE state = 'active' 
  ORDER BY duration DESC;"

# Connection count
kubectl -n agenium-search exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT count(*) FROM pg_stat_activity;"

# Table sizes
kubectl -n agenium-search exec -it postgres-0 -- psql -U agenium -d agenium_search -c "
  SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) 
  FROM pg_catalog.pg_statio_user_tables 
  ORDER BY pg_total_relation_size(relid) DESC;"
```

### OpenSearch Checks
```bash
# Cluster health
curl -s http://opensearch:9200/_cluster/health?pretty

# Index stats
curl -s http://opensearch:9200/_cat/indices?v&s=store.size:desc

# Hot threads
curl -s http://opensearch:9200/_nodes/hot_threads

# Pending tasks
curl -s http://opensearch:9200/_cluster/pending_tasks
```

### NATS Checks
```bash
# Server info
kubectl -n agenium-search exec -it nats-0 -- nats server info

# Stream lag
kubectl -n agenium-search exec -it nats-0 -- nats consumer info PROCESSING normalizer

# Publish test
kubectl -n agenium-search exec -it nats-0 -- nats pub test.ping "hello"
```

### Resource Pressure
```bash
# Pod resource usage
kubectl -n agenium-search top pods --sort-by=memory

# Node resource usage
kubectl top nodes

# PVC usage
kubectl -n agenium-search exec -it postgres-0 -- df -h /var/lib/postgresql/data
```

---

## Communication Templates

### Initial Alert
```
🚨 INCIDENT: [Alert Name]
Time: [HH:MM UTC]
Severity: SEV-[N]
Impact: [Brief description]
Status: Investigating
Updates: #incident-YYYYMMDD
```

### Status Update
```
📊 UPDATE: [Incident Name]
Time: [HH:MM UTC]
Status: [Investigating | Identified | Mitigating | Resolved]
Impact: [Current impact]
ETA: [If known]
Next update: [Time]
```

### Resolution
```
✅ RESOLVED: [Incident Name]
Time: [HH:MM UTC]
Duration: [X hours Y minutes]
Root Cause: [Brief]
Resolution: [What fixed it]
Follow-up: [Action items]
```

---

## Emergency Contacts

| Role | Contact | Availability |
|------|---------|--------------|
| On-call Primary | PagerDuty rotation | 24/7 |
| On-call Secondary | PagerDuty escalation | 24/7 |
| Platform Lead | @platform-lead | Business hours |
| Security | @security-team | 24/7 for SEV-1 |
