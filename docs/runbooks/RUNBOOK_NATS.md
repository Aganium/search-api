# Runbook: NATS

## Service Overview

- **Name:** nats
- **Port:** 4222 (client), 6222 (cluster), 8222 (monitor)
- **Replicas:** 1 (staging), 3 (production)
- **Features:** JetStream enabled for durable messaging

## Health Check

```bash
# Server info
kubectl exec -it nats-0 -- nats server info

# Cluster status (if clustered)
kubectl exec -it nats-0 -- nats server ls

# Stream status
kubectl exec -it nats-0 -- nats stream ls

# Consumer status
kubectl exec -it nats-0 -- nats consumer ls PROCESSING
```

---

## Issue: Queue Lag (High Pending Messages)

### Symptoms
- `NATSSlowConsumer` alert
- High pending message count
- Indexing lag

### Diagnosis
```bash
# Check consumer lag for each stream
for stream in DISCOVERY PROBING PROCESSING SIGNALS ADMIN; do
  echo "=== $stream ==="
  kubectl exec -it nats-0 -- nats consumer info $stream || echo "Stream not found"
done

# Check specific consumer
kubectl exec -it nats-0 -- nats consumer info PROCESSING normalizer

# Check message rates
kubectl exec -it nats-0 -- nats stream info PROCESSING
```

### Resolution

**If consumer crashed:**
```bash
# Check consumer pods
kubectl get pods -l role=worker

# Restart slow consumer
kubectl rollout restart deployment normalizer
kubectl rollout restart deployment indexer
```

**If backpressure (producer too fast):**
```bash
# Check crawler rates
kubectl logs -l app=dns-crawler --tail=50 | grep -E "published|rate"

# Slow down crawler if needed
kubectl set env deployment/dns-crawler CRAWL_INTERVAL_MS=600000
```

**If consumer stuck:**
```bash
# Delete and recreate consumer
kubectl exec -it nats-0 -- nats consumer rm PROCESSING normalizer --force
# Consumer will be recreated on service restart
kubectl rollout restart deployment normalizer
```

**Purge old messages (data loss):**
```bash
# Purge stream
kubectl exec -it nats-0 -- nats stream purge PROCESSING --force
```

---

## Issue: Reconnect Storms

### Symptoms
- Many "reconnecting" messages in logs
- Brief service interruptions
- High CPU on NATS

### Diagnosis
```bash
# Check NATS logs
kubectl logs nats-0 --tail=100 | grep -E "connect|disconnect"

# Check cluster health
kubectl exec -it nats-0 -- nats server info | grep -E "connections|cluster"

# Check network policies
kubectl get networkpolicy -o yaml | grep -A20 nats
```

### Resolution

**If network flaky:**
```bash
# Check node network
kubectl get nodes -o wide
kubectl describe node <node-name> | grep -A10 Conditions
```

**If NATS pod restarting:**
```bash
# Check events
kubectl get events --sort-by='.lastTimestamp' | grep nats

# Check resource limits
kubectl describe pod nats-0 | grep -A5 Resources

# Increase limits
kubectl patch statefulset nats -p '{"spec":{"template":{"spec":{"containers":[{"name":"nats","resources":{"limits":{"memory":"1Gi"}}}]}}}}'
```

**Tune client reconnect:**
Services should have exponential backoff. Check application connection settings.

---

## Issue: Cluster Split (Production)

### Symptoms
- `NATSClusterNotHealthy` alert
- Inconsistent message delivery
- Some nodes unreachable

### Diagnosis
```bash
# Check cluster members
kubectl exec -it nats-0 -- nats server ls

# Check each node
for i in 0 1 2; do
  echo "=== nats-$i ==="
  kubectl exec -it nats-$i -- nats server info 2>/dev/null | grep -E "cluster|routes" || echo "UNREACHABLE"
done
```

### Resolution

**If node down:**
```bash
# Check pod
kubectl describe pod nats-1

# Delete and let it recreate
kubectl delete pod nats-1
```

**If network partition:**
```bash
# Check network policies
kubectl get networkpolicy allow-infra-ingress -o yaml

# Ensure cluster ports open
kubectl exec -it nats-0 -- nc -zv nats-1.nats-headless 6222
```

**Force cluster rejoin:**
```bash
# Rolling restart
kubectl rollout restart statefulset nats
kubectl rollout status statefulset nats
```

---

## Stream Management

### Create Stream
```bash
kubectl exec -it nats-0 -- nats stream add NEW_STREAM \
  --subjects="new.>" \
  --retention=limits \
  --max-msgs=100000 \
  --max-age=24h
```

### Backup Stream
```bash
# Export stream config
kubectl exec -it nats-0 -- nats stream info PROCESSING --json > processing_stream.json

# Export messages (for debugging)
kubectl exec -it nats-0 -- nats stream get PROCESSING --last=100
```

### Restore Stream
```bash
# Recreate from config
kubectl exec -it nats-0 -- nats stream add PROCESSING --config=processing_stream.json
```

---

## JetStream Troubleshooting

```bash
# Check JetStream status
kubectl exec -it nats-0 -- nats account info

# Check storage usage
kubectl exec -it nats-0 -- nats server report jetstream

# Check stream details
kubectl exec -it nats-0 -- nats stream info PROCESSING --json | jq '.state'

# Check consumer details
kubectl exec -it nats-0 -- nats consumer info PROCESSING normalizer --json | jq '.delivered,.ack_floor,.num_pending'
```

---

## Rollback Procedure

```bash
# 1. Stop all producers/consumers
kubectl scale deployment dns-crawler agent-prober normalizer indexer --replicas=0

# 2. Delete and recreate streams (if corrupted)
for stream in DISCOVERY PROBING PROCESSING SIGNALS ADMIN; do
  kubectl exec -it nats-0 -- nats stream rm $stream --force || true
done

# 3. Restart NATS
kubectl rollout restart statefulset nats
kubectl rollout status statefulset nats

# 4. Streams will be recreated by services on startup
kubectl scale deployment dns-crawler agent-prober normalizer indexer --replicas=1
```

---

## Metrics

| Metric | Healthy Range |
|--------|---------------|
| `nats_server_cpu` | < 80% |
| `nats_server_mem` | < 80% |
| `nats_consumer_pending_messages` | < 10000 |
| `nats_server_cluster_size` | = 3 (prod) |
| `nats_stream_messages` | Varies |
