# Agenium Search — API Specification

> **Version:** 0.1.0  
> **Base URL:** `https://api.agenium-search.io/v1`

## Authentication

### Public Endpoints
- `GET /search` — Rate-limited by IP
- `GET /docs/:id` — Rate-limited by IP

### Authenticated Endpoints
- `GET /agents/:agent_uri` — Requires JWT
- `GET /stats` — Requires JWT
- `POST /admin/*` — Requires JWT with admin role

### JWT Structure

```json
{
  "sub": "user-id",
  "iat": 1707580800,
  "exp": 1707667200,
  "roles": ["user", "admin"],
  "client_id": "client-123"
}
```

### Headers

```http
Authorization: Bearer <jwt_token>
X-Request-ID: <uuid>              # Optional, for tracing
X-API-Version: 2026-02-10         # Optional, for versioning
```

---

## Public Endpoints

### GET /search

Search for agents, MCP servers, tools, and resources.

**Query Parameters:**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `q` | string | No | - | Full-text search query |
| `type` | string | No | - | Filter by document type |
| `capability` | string[] | No | - | Filter by capabilities (repeated) |
| `tags` | string[] | No | - | Filter by tags (repeated) |
| `health` | string | No | - | Filter by health: healthy, degraded, unhealthy |
| `min_trust` | number | No | 0.0 | Minimum trust score (0.0-1.0) |
| `sort` | string | No | relevance | Sort by: relevance, trust, popularity, updated |
| `limit` | number | No | 20 | Results per page (max 100) |
| `cursor` | string | No | - | Pagination cursor |

**Example Request:**

```bash
curl "https://api.agenium-search.io/v1/search?q=messaging&type=agent&capability=a2a.messaging&limit=10"
```

**Response:**

```json
{
  "results": [
    {
      "id": "doc_01952a3b4c5d7e8f9a0b1c2d",
      "type": "agent",
      "name": "Example Agent",
      "description": "An example autonomous agent for messaging",
      "tags": ["messaging", "automation"],
      "urls": ["https://example.com:8443"],
      "updated_at": "2026-02-10T15:30:10.000Z",
      "signals": {
        "health": "healthy",
        "latency_p95": 245,
        "trust_score": 0.95,
        "popularity_score": 0.72
      },
      "agent": {
        "agent_uri": "agent://example.agent",
        "capabilities": ["a2a.messaging", "a2a.tasks"],
        "protocol_versions": ["1.0"]
      },
      "score": 0.95
    }
  ],
  "meta": {
    "total": 42,
    "limit": 10,
    "cursor": "eyJvZmZzZXQiOjEwfQ==",
    "took_ms": 12
  }
}
```

**Response Codes:**

| Code | Description |
|------|-------------|
| 200 | Success |
| 400 | Invalid query parameters |
| 429 | Rate limit exceeded |
| 500 | Internal server error |

---

### GET /docs/:id

Get a single document by ID.

**Path Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `id` | string | Document UUID |

**Example Request:**

```bash
curl "https://api.agenium-search.io/v1/docs/doc_01952a3b4c5d7e8f9a0b1c2d"
```

**Response:**

```json
{
  "id": "doc_01952a3b4c5d7e8f9a0b1c2d",
  "type": "agent",
  "name": "Example Agent",
  "description": "An example autonomous agent for messaging and task automation",
  "tags": ["messaging", "tasks", "automation"],
  "source": "dns-crawler",
  "urls": ["https://example.com:8443"],
  "created_at": "2026-02-10T15:00:00.000Z",
  "updated_at": "2026-02-10T15:30:10.000Z",
  "signals": {
    "health": "healthy",
    "latency_p95": 245,
    "error_rate_24h": 0.001,
    "trust_score": 0.95,
    "popularity_score": 0.72
  },
  "agent": {
    "agent_uri": "agent://example.agent",
    "endpoint": "https://example.com:8443",
    "public_key": "ed25519:abc...",
    "protocol_versions": ["1.0"],
    "capabilities": ["a2a.messaging", "a2a.tasks"],
    "methods": [
      {
        "name": "send_message",
        "description": "Send a message to the agent",
        "input_schema": {
          "type": "object",
          "properties": {
            "content": { "type": "string" }
          },
          "required": ["content"]
        },
        "output_schema": {
          "type": "object",
          "properties": {
            "message_id": { "type": "string" }
          }
        }
      }
    ]
  }
}
```

**Response Codes:**

| Code | Description |
|------|-------------|
| 200 | Success |
| 404 | Document not found |
| 429 | Rate limit exceeded |

---

## Authenticated Endpoints

### GET /agents/:agent_uri

Get agent details by agent URI.

**Path Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `agent_uri` | string | URL-encoded agent URI (e.g., `agent%3A%2F%2Fexample.agent`) |

**Example Request:**

```bash
curl -H "Authorization: Bearer <token>" \
  "https://api.agenium-search.io/v1/agents/agent%3A%2F%2Fexample.agent"
```

**Response:**

Same as GET /docs/:id for agent type, plus additional fields:

```json
{
  "...": "same as /docs/:id",
  "raw_data": {
    "dns_record": {
      "type": "TXT",
      "value": "agenium-v1 endpoint=..."
    },
    "last_probe": {
      "success": true,
      "latency_ms": 245,
      "probed_at": "2026-02-10T15:30:05.000Z"
    }
  },
  "history": {
    "first_seen": "2026-02-01T00:00:00.000Z",
    "probe_count": 1440,
    "uptime_30d": 0.997
  }
}
```

---

### GET /stats

Get system statistics.

**Example Request:**

```bash
curl -H "Authorization: Bearer <token>" \
  "https://api.agenium-search.io/v1/stats"
```

**Response:**

```json
{
  "counts": {
    "total_documents": 15420,
    "by_type": {
      "agent": 2340,
      "mcp_server": 1200,
      "tool": 5430,
      "api_spec": 3210,
      "prompt_pack": 890,
      "workflow": 650,
      "repo": 1200,
      "package": 500
    }
  },
  "health": {
    "agents_healthy": 2100,
    "agents_degraded": 180,
    "agents_unhealthy": 60
  },
  "crawl": {
    "last_dns_crawl": "2026-02-10T15:00:00.000Z",
    "last_mcp_crawl": "2026-02-10T14:00:00.000Z",
    "pending_probes": 45
  },
  "updated_at": "2026-02-10T15:45:00.000Z"
}
```

---

## Admin Endpoints

All admin endpoints require JWT with `admin` role.

### POST /admin/reindex

Trigger a full or partial reindex.

**Request Body:**

```json
{
  "scope": "full",           // full | type | ids
  "type": "agent",           // Required if scope=type
  "ids": ["id1", "id2"],     // Required if scope=ids
  "force": false             // Re-probe before indexing
}
```

**Response:**

```json
{
  "job_id": "job_01952a3b4c5d7e8f9a0b1c2d",
  "status": "queued",
  "estimated_duration_s": 3600,
  "created_at": "2026-02-10T16:00:00.000Z"
}
```

---

### POST /admin/quarantine/:agent_uri

Quarantine an agent (exclude from search results).

**Path Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `agent_uri` | string | URL-encoded agent URI |

**Request Body:**

```json
{
  "reason": "key_mismatch",
  "details": "Public key changed without proper rotation",
  "expires_at": null          // null = permanent
}
```

**Response:**

```json
{
  "quarantine_id": "quar_01952a3b4c5d7e8f9a0b1c2d",
  "agent_uri": "agent://malicious.agent",
  "reason": "key_mismatch",
  "quarantined_at": "2026-02-10T16:00:00.000Z",
  "expires_at": null
}
```

---

### DELETE /admin/quarantine/:agent_uri

Remove agent from quarantine.

**Response:**

```json
{
  "agent_uri": "agent://example.agent",
  "lifted": true,
  "lifted_at": "2026-02-10T17:00:00.000Z"
}
```

---

### GET /admin/jobs

List crawl and index jobs.

**Query Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `status` | string | - | Filter by status |
| `type` | string | - | Filter by job type |
| `limit` | number | 50 | Results per page |

**Response:**

```json
{
  "jobs": [
    {
      "id": "job_01952a3b4c5d7e8f9a0b1c2d",
      "type": "dns_crawl",
      "status": "running",
      "started_at": "2026-02-10T15:00:00.000Z",
      "progress": {
        "found": 250,
        "processed": 180,
        "failed": 2
      }
    }
  ],
  "meta": {
    "total": 15,
    "limit": 50
  }
}
```

---

### GET /admin/jobs/:id

Get job details.

**Response:**

```json
{
  "id": "job_01952a3b4c5d7e8f9a0b1c2d",
  "type": "dns_crawl",
  "status": "completed",
  "config": {
    "dns_source": "185.204.169.26"
  },
  "started_at": "2026-02-10T15:00:00.000Z",
  "completed_at": "2026-02-10T15:45:00.000Z",
  "metrics": {
    "duration_s": 2700,
    "found": 2500,
    "processed": 2480,
    "failed": 20
  },
  "errors": [
    {
      "agent_uri": "agent://broken.agent",
      "error": "Connection refused"
    }
  ]
}
```

---

### POST /admin/jobs/:id/cancel

Cancel a running job.

**Response:**

```json
{
  "id": "job_01952a3b4c5d7e8f9a0b1c2d",
  "status": "cancelled",
  "cancelled_at": "2026-02-10T15:30:00.000Z"
}
```

---

## Rate Limiting

### Public Endpoints

| Endpoint | Limit | Window |
|----------|-------|--------|
| GET /search | 100 | 1 minute |
| GET /docs/:id | 200 | 1 minute |

### Authenticated Endpoints

| Endpoint | Limit | Window |
|----------|-------|--------|
| GET /agents/* | 500 | 1 minute |
| GET /stats | 60 | 1 minute |
| POST /admin/* | 30 | 1 minute |

### Rate Limit Headers

```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1707580860
```

---

## Error Responses

All errors follow this structure:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid query parameter",
    "details": [
      {
        "field": "limit",
        "message": "Must be between 1 and 100"
      }
    ],
    "request_id": "req_01952a3b4c5d7e8f9a0b1c2d"
  }
}
```

### Error Codes

| Code | HTTP Status | Description |
|------|-------------|-------------|
| `VALIDATION_ERROR` | 400 | Invalid request parameters |
| `UNAUTHORIZED` | 401 | Missing or invalid token |
| `FORBIDDEN` | 403 | Insufficient permissions |
| `NOT_FOUND` | 404 | Resource not found |
| `RATE_LIMITED` | 429 | Too many requests |
| `INTERNAL_ERROR` | 500 | Server error |
| `SERVICE_UNAVAILABLE` | 503 | Temporary unavailability |

---

## Webhooks (Future)

Reserved for future implementation:

```
POST /webhooks/register
GET /webhooks
DELETE /webhooks/:id
```

Events:
- `agent.discovered`
- `agent.health.changed`
- `agent.quarantined`
