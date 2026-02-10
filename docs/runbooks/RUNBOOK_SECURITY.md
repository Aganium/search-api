# Runbook: Security

## Overview

Security-related incidents for agenium-search:
- Key mismatch outbreaks (agents with invalid certificates)
- Quarantine flood (mass flagging)
- Abuse detection and response
- Trust score anomalies

---

## Issue: Key Mismatch Outbreak

### Symptoms
- Multiple agents failing trust verification
- `key_mismatch` flags appearing in logs
- Search results showing many untrusted agents

### Diagnosis
```bash
# Check recent key mismatches
curl -s 'http://search-api:8080/search?q=*&limit=100' | jq '[.results[] | select(.trust_score < 0.5)] | length'

# Check prober logs for verification failures
kubectl logs -l app=agent-prober --tail=200 | grep -i "key_mismatch\|verification failed"

# Check signals collector
kubectl logs -l app=signals-collector --tail=100 | grep -i "trust\|key"
```

### Analysis
```bash
# Get list of mismatched agents
curl -s 'http://opensearch:9200/agenium_documents/_search' \
  -H 'Content-Type: application/json' \
  -d '{"query":{"term":{"flags.key_mismatch":true}},"size":50}' | jq '.hits.hits[]._source.uri'

# Check if related to specific DNS zone
curl -s 'http://opensearch:9200/agenium_documents/_search' \
  -H 'Content-Type: application/json' \
  -d '{"query":{"term":{"flags.key_mismatch":true}},"aggs":{"by_zone":{"terms":{"field":"zone.keyword"}}}}' | jq '.aggregations.by_zone.buckets'
```

### Resolution

**If DNS System key rotation:**
```bash
# This is expected during key rotation
# Wait for agents to update their keys
# No action needed unless persists >24h
```

**If malicious agents:**
```bash
# Quarantine affected agents
curl -X POST 'http://search-api:8080/admin/quarantines' \
  -H 'Content-Type: application/json' \
  -d '{"uri":"agent://malicious.agent","reason":"key_mismatch_abuse","ttl_hours":168}'

# Bulk quarantine by pattern
for uri in $(curl -s 'http://opensearch:9200/agenium_documents/_search' \
  -H 'Content-Type: application/json' \
  -d '{"query":{"term":{"flags.key_mismatch":true}},"_source":["uri"],"size":100}' | jq -r '.hits.hits[]._source.uri'); do
  curl -X POST 'http://search-api:8080/admin/quarantines' \
    -H 'Content-Type: application/json' \
    -d "{\"uri\":\"$uri\",\"reason\":\"key_mismatch_outbreak\"}"
done
```

**If prober misconfigured:**
```bash
# Check prober config
kubectl get configmap agenium-search-config -o yaml | grep -i "trust\|key\|verify"

# Verify prober is using correct trust root
kubectl logs -l app=agent-prober --tail=50 | grep -i "trust_root\|certificate"
```

---

## Issue: Quarantine Flood

### Symptoms
- Sudden spike in quarantined agents
- Legitimate agents being blocked
- Admin alerts about mass quarantine

### Diagnosis
```bash
# Count current quarantines
curl -s http://search-api:8080/admin/quarantines | jq 'length'

# Recent quarantine activity
curl -s http://search-api:8080/admin/quarantines | jq 'sort_by(.created_at) | reverse | .[0:10]'

# Check who triggered quarantines
kubectl logs -l app=search-api --tail=200 | grep -i quarantine
```

### Resolution

**If false positives (automated system error):**
```bash
# List all recent quarantines
curl -s http://search-api:8080/admin/quarantines | jq '.[] | select(.reason == "automated_flag")'

# Remove false positive quarantines
curl -X DELETE 'http://search-api:8080/admin/quarantines/agent://legitimate.agent'

# Bulk remove by reason
for uri in $(curl -s http://search-api:8080/admin/quarantines | jq -r '.[] | select(.reason == "false_positive_reason") | .uri'); do
  curl -X DELETE "http://search-api:8080/admin/quarantines/$(echo $uri | jq -sRr @uri)"
done
```

**If abuse attack (someone flooding quarantine API):**
```bash
# Check API access logs
kubectl logs -l app=search-api --tail=500 | grep -i "POST.*quarantine" | awk '{print $1}' | sort | uniq -c | sort -rn

# If single IP, block at ingress
kubectl annotate ingress agenium-search-admin-ingress \
  nginx.ingress.kubernetes.io/whitelist-source-range="10.0.0.0/8,192.168.0.0/16"

# Revoke compromised admin token
kubectl create secret generic agenium-search-secrets \
  --from-literal=ADMIN_TOKEN=$(openssl rand -hex 32) \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl rollout restart deployment search-api
```

---

## Issue: Trust Score Anomalies

### Symptoms
- Legitimate agents with low trust scores
- Trust scores not updating
- Inconsistent trust between search and direct lookup

### Diagnosis
```bash
# Check trust score distribution
curl -s 'http://opensearch:9200/agenium_documents/_search' \
  -H 'Content-Type: application/json' \
  -d '{"size":0,"aggs":{"trust_ranges":{"histogram":{"field":"trust_score","interval":0.1}}}}' | jq '.aggregations.trust_ranges.buckets'

# Check specific agent trust
curl -s "http://search-api:8080/documents/agent://suspect.agent" | jq '.trust_score,.flags'

# Check prober metrics
curl -s http://agent-prober:8083/metrics | grep trust
```

### Resolution

**If trust calculation wrong:**
```bash
# Force re-probe
curl -X POST http://agent-prober:8083/probe/agent://suspect.agent

# Check prober logs
kubectl logs -l app=agent-prober --tail=50 | grep "suspect.agent"
```

**If signals stale:**
```bash
# Check signals collector
kubectl logs -l app=signals-collector --tail=100 | grep -i "trust\|signal"

# Force signals refresh
curl -X POST http://signals-collector:8086/refresh/agent://suspect.agent
```

---

## Security Incident Response

### Severity Levels

| Level | Definition | Response Time | Examples |
|-------|------------|---------------|----------|
| SEV-1 | Data breach, service compromise | 15 min | Unauthorized access, data exfiltration |
| SEV-2 | Active attack, partial impact | 30 min | DDoS, credential compromise |
| SEV-3 | Suspicious activity | 4 hours | Unusual patterns, failed auth attempts |

### Incident Checklist

1. **Contain**
   - [ ] Isolate affected components
   - [ ] Revoke compromised credentials
   - [ ] Block malicious IPs

2. **Assess**
   - [ ] Determine scope of impact
   - [ ] Identify affected data/users
   - [ ] Preserve evidence (logs, snapshots)

3. **Remediate**
   - [ ] Patch vulnerability
   - [ ] Reset credentials
   - [ ] Deploy fixes

4. **Communicate**
   - [ ] Internal notification
   - [ ] External notification (if required)
   - [ ] Status updates

5. **Post-Incident**
   - [ ] Document timeline
   - [ ] Root cause analysis
   - [ ] Preventive measures

---

## Security Configuration

### Verify Network Policies
```bash
# Check default deny
kubectl get networkpolicy default-deny-all -o yaml

# Test connectivity (should fail)
kubectl run test --rm -it --image=busybox -- wget -q --timeout=2 http://postgres:5432 || echo "Blocked (expected)"
```

### Verify RBAC
```bash
# Check service accounts
kubectl get serviceaccounts -n agenium-search

# Check permissions
kubectl auth can-i --list --as=system:serviceaccount:agenium-search:search-api
```

### Audit Secrets
```bash
# List secrets (don't print values)
kubectl get secrets -n agenium-search

# Check secret age
kubectl get secrets -n agenium-search -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.creationTimestamp}{"\n"}{end}'
```

---

## Emergency Contacts

| Role | Contact | When |
|------|---------|------|
| Security Team | @security-oncall | All security incidents |
| Platform Team | @platform-oncall | Infrastructure compromise |
| Legal | legal@company.com | Data breach, compliance |
