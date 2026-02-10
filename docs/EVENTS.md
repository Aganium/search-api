# Agenium Search — Event Contracts

> **Version:** 0.1.0  
> **Message Bus:** NATS JetStream

## Event Envelope (All Events)

Every event follows this envelope structure:

```typescript
interface EventEnvelope<T> {
  event_id: string;        // UUIDv7 (time-ordered)
  timestamp: string;       // ISO 8601 UTC
  source_service: string;  // e.g., "dns-crawler"
  trace_id: string;        // OpenTelemetry trace ID
  version: string;         // Schema version, e.g., "1.0.0"
  payload: T;              // Event-specific payload
}
```

## NATS Streams & Subjects

### Stream: `DISCOVERY`

| Subject | Description | Publisher | Consumers |
|---------|-------------|-----------|-----------|
| `dns.agent.discovered` | New agent found in DNS | dns-crawler | agent-prober, normalizer |
| `mcp.discovered` | New MCP server found | mcp-crawler | normalizer |
| `resource.discovered` | New resource found | resource-crawler | normalizer |

### Stream: `PROBING`

| Subject | Description | Publisher | Consumers |
|---------|-------------|-----------|-----------|
| `agent.probe.requested` | Request to probe an agent | dns-crawler, scheduler | agent-prober |
| `agent.probe.completed` | Probe result (success/fail) | agent-prober | normalizer, signals-collector |
| `mcp.probe.requested` | Request to probe MCP server | mcp-crawler, scheduler | mcp-crawler |
| `mcp.probe.completed` | MCP probe result | mcp-crawler | normalizer, signals-collector |

### Stream: `PROCESSING`

| Subject | Description | Publisher | Consumers |
|---------|-------------|-----------|-----------|
| `doc.normalized` | Document ready for indexing | normalizer | indexer |
| `doc.index.requested` | Manual reindex request | search-api (admin) | indexer |
| `doc.indexed` | Document indexed successfully | indexer | (audit) |
| `doc.index.failed` | Indexing failed | indexer | (alerts) |

### Stream: `SIGNALS`

| Subject | Description | Publisher | Consumers |
|---------|-------------|-----------|-----------|
| `signals.updated` | New signal data for a doc | signals-collector | indexer |
| `signals.health.changed` | Health status change | signals-collector | (alerts) |

### Stream: `ADMIN`

| Subject | Description | Publisher | Consumers |
|---------|-------------|-----------|-----------|
| `admin.quarantine.added` | Agent quarantined | search-api | indexer |
| `admin.quarantine.removed` | Agent unquarantined | search-api | indexer |
| `admin.reindex.requested` | Full reindex triggered | search-api | scheduler |

---

## Event Payloads

### dns.agent.discovered

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a6b",
  "timestamp": "2026-02-10T15:30:00.000Z",
  "source_service": "dns-crawler",
  "trace_id": "abc123def456",
  "version": "1.0.0",
  "payload": {
    "agent_uri": "agent://example.agent",
    "dns_record": {
      "type": "TXT",
      "value": "agenium-v1 endpoint=https://example.com:8443 key=ed25519:abc..."
    },
    "discovered_at": "2026-02-10T15:30:00.000Z",
    "dns_source": "185.204.169.26"
  }
}
```

### agent.probe.requested

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a6c",
  "timestamp": "2026-02-10T15:30:01.000Z",
  "source_service": "dns-crawler",
  "trace_id": "abc123def456",
  "version": "1.0.0",
  "payload": {
    "agent_uri": "agent://example.agent",
    "endpoint": "https://example.com:8443",
    "public_key": "ed25519:abc...",
    "priority": "normal",
    "retry_count": 0
  }
}
```

### agent.probe.completed

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a6d",
  "timestamp": "2026-02-10T15:30:05.000Z",
  "source_service": "agent-prober",
  "trace_id": "abc123def456",
  "version": "1.0.0",
  "payload": {
    "agent_uri": "agent://example.agent",
    "success": true,
    "latency_ms": 245,
    "agent_card": {
      "name": "Example Agent",
      "description": "An example autonomous agent",
      "version": "1.0.0",
      "protocol_versions": ["1.0"],
      "capabilities": ["a2a.messaging", "a2a.tasks"],
      "methods": [
        {
          "name": "send_message",
          "description": "Send a message to the agent",
          "input_schema": { "type": "object", "properties": { "content": { "type": "string" } } },
          "output_schema": { "type": "object", "properties": { "message_id": { "type": "string" } } }
        }
      ],
      "tags": ["messaging", "tasks", "automation"]
    },
    "key_verified": true,
    "probed_at": "2026-02-10T15:30:05.000Z"
  }
}
```

### mcp.discovered

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a6e",
  "timestamp": "2026-02-10T15:35:00.000Z",
  "source_service": "mcp-crawler",
  "trace_id": "def456ghi789",
  "version": "1.0.0",
  "payload": {
    "mcp_endpoint": "https://mcp.example.com/v1",
    "source": "registry",
    "registry_url": "https://mcpregistry.io/servers",
    "discovered_at": "2026-02-10T15:35:00.000Z"
  }
}
```

### resource.discovered

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a6f",
  "timestamp": "2026-02-10T15:40:00.000Z",
  "source_service": "resource-crawler",
  "trace_id": "ghi789jkl012",
  "version": "1.0.0",
  "payload": {
    "resource_type": "openapi_spec",
    "source_url": "https://api.example.com/openapi.json",
    "discovered_via": "github",
    "metadata": {
      "repo": "example/api",
      "stars": 1500
    },
    "discovered_at": "2026-02-10T15:40:00.000Z"
  }
}
```

### doc.normalized

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a70",
  "timestamp": "2026-02-10T15:30:10.000Z",
  "source_service": "normalizer",
  "trace_id": "abc123def456",
  "version": "1.0.0",
  "payload": {
    "document": {
      "id": "doc_01952a3b4c5d7e8f9a0b1c2d",
      "type": "agent",
      "name": "Example Agent",
      "description": "An example autonomous agent for messaging and task automation",
      "tags": ["messaging", "tasks", "automation"],
      "source": "dns-crawler",
      "urls": ["https://example.com:8443"],
      "updated_at": "2026-02-10T15:30:10.000Z",
      "agent_uri": "agent://example.agent",
      "endpoint": "https://example.com:8443",
      "public_key": "ed25519:abc...",
      "protocol_versions": ["1.0"],
      "capabilities": ["a2a.messaging", "a2a.tasks"],
      "methods": [
        {
          "name": "send_message",
          "description": "Send a message to the agent",
          "input_schema": {},
          "output_schema": {}
        }
      ]
    },
    "action": "upsert"
  }
}
```

### signals.updated

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a71",
  "timestamp": "2026-02-10T16:00:00.000Z",
  "source_service": "signals-collector",
  "trace_id": "mno345pqr678",
  "version": "1.0.0",
  "payload": {
    "doc_id": "doc_01952a3b4c5d7e8f9a0b1c2d",
    "agent_uri": "agent://example.agent",
    "signals": {
      "health": "healthy",
      "latency_p95": 245,
      "error_rate_24h": 0.001,
      "trust_score": 0.95,
      "popularity_score": 0.72
    },
    "collected_at": "2026-02-10T16:00:00.000Z"
  }
}
```

### admin.quarantine.added

```json
{
  "event_id": "01952a3b-4c5d-7e8f-9a0b-1c2d3e4f5a72",
  "timestamp": "2026-02-10T17:00:00.000Z",
  "source_service": "search-api",
  "trace_id": "stu901vwx234",
  "version": "1.0.0",
  "payload": {
    "agent_uri": "agent://malicious.agent",
    "reason": "key_mismatch",
    "quarantined_by": "admin@example.com",
    "expires_at": null
  }
}
```

---

## JetStream Configuration

### Stream Defaults

```yaml
streams:
  - name: DISCOVERY
    subjects:
      - "dns.agent.discovered"
      - "mcp.discovered"
      - "resource.discovered"
    retention: limits
    max_age: 7d
    max_bytes: 1GB
    storage: file
    replicas: 3
    
  - name: PROBING
    subjects:
      - "agent.probe.requested"
      - "agent.probe.completed"
      - "mcp.probe.requested"
      - "mcp.probe.completed"
    retention: limits
    max_age: 24h
    max_bytes: 500MB
    storage: file
    replicas: 3
    
  - name: PROCESSING
    subjects:
      - "doc.normalized"
      - "doc.index.requested"
      - "doc.indexed"
      - "doc.index.failed"
    retention: limits
    max_age: 7d
    max_bytes: 2GB
    storage: file
    replicas: 3
    
  - name: SIGNALS
    subjects:
      - "signals.updated"
      - "signals.health.changed"
    retention: limits
    max_age: 30d
    max_bytes: 5GB
    storage: file
    replicas: 3
    
  - name: ADMIN
    subjects:
      - "admin.quarantine.added"
      - "admin.quarantine.removed"
      - "admin.reindex.requested"
    retention: limits
    max_age: 90d
    max_bytes: 100MB
    storage: file
    replicas: 3
```

### Consumer Patterns

| Consumer | Stream | Filter | Ack Policy | Max Deliver |
|----------|--------|--------|------------|-------------|
| agent-prober | DISCOVERY | dns.agent.discovered | explicit | 5 |
| normalizer | PROBING | *.probe.completed | explicit | 5 |
| indexer | PROCESSING | doc.normalized | explicit | 10 |
| indexer | SIGNALS | signals.updated | explicit | 3 |

---

## Error Handling

### Dead Letter Queue

Failed messages (after max retries) go to:
- `dlq.{original_subject}` — Same payload + error metadata

### Retry Policy

```typescript
interface RetryPolicy {
  max_retries: number;     // Default: 5
  initial_delay_ms: number; // Default: 1000
  max_delay_ms: number;    // Default: 60000
  backoff_multiplier: number; // Default: 2
}
```

### Circuit Breaker

Services implement circuit breaker for downstream calls:
- **Closed:** Normal operation
- **Open:** After 5 failures in 60s, reject for 30s
- **Half-Open:** Allow 1 request to test recovery
