# Agenium Search — Architecture

> **Version:** 0.1.0  
> **Status:** Phase 1 — Contracts & Interfaces

## Overview

Agenium Search is a production microservice system that indexes and searches:
- **Agents** discovered via DNS System (agent:// protocol)
- **Agent Capabilities** probed via Agenium (HTTP/2 + mTLS)
- **MCP Servers** and their tools/schemas
- **Resources**: OpenAPI specs, repos, packages, prompt packs, workflows, datasets

## Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────────────────────┐
│                              AGENIUM SEARCH SYSTEM                                  │
├─────────────────────────────────────────────────────────────────────────────────────┤
│                                                                                     │
│  ┌──────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐   │
│  │  DNS System  │     │    Agents    │     │ MCP Servers  │     │  Resources   │   │
│  │ 185.204.x.x  │     │  agent://    │     │   mcp://     │     │ OpenAPI/Git  │   │
│  └──────┬───────┘     └──────┬───────┘     └──────┬───────┘     └──────┬───────┘   │
│         │                    │                    │                    │           │
│         ▼                    ▼                    ▼                    ▼           │
│  ┌──────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐   │
│  │ dns-crawler  │     │agent-prober  │     │ mcp-crawler  │     │resource-crawl│   │
│  │              │     │              │     │              │     │              │   │
│  └──────┬───────┘     └──────┬───────┘     └──────┬───────┘     └──────┬───────┘   │
│         │                    │                    │                    │           │
│         └────────────────────┼────────────────────┼────────────────────┘           │
│                              ▼                    ▼                                │
│                    ┌─────────────────────────────────────┐                         │
│                    │             NATS JetStream          │                         │
│                    │         (Event Bus / Queue)         │                         │
│                    └─────────────────┬───────────────────┘                         │
│                                      │                                             │
│              ┌───────────────────────┼───────────────────────┐                     │
│              ▼                       ▼                       ▼                     │
│    ┌──────────────┐        ┌──────────────┐        ┌──────────────┐               │
│    │  normalizer  │        │   indexer    │        │  signals-    │               │
│    │              │───────▶│              │◀───────│  collector   │               │
│    └──────────────┘        └──────┬───────┘        └──────────────┘               │
│                                   │                                                │
│              ┌────────────────────┼────────────────────┐                           │
│              ▼                    ▼                    ▼                           │
│    ┌──────────────┐     ┌──────────────┐     ┌──────────────┐                     │
│    │  PostgreSQL  │     │  OpenSearch  │     │    Redis     │                     │
│    │   (SoR)      │     │   (Index)    │     │ (Cache/Lock) │                     │
│    └──────────────┘     └──────────────┘     └──────────────┘                     │
│                                   │                                                │
│                                   ▼                                                │
│                         ┌──────────────┐                                          │
│                         │  search-api  │◀──── JWT Auth (External)                 │
│                         │              │◀──── mTLS (Internal)                     │
│                         └──────┬───────┘                                          │
│                                │                                                   │
│                    ┌───────────┼───────────┐                                      │
│                    ▼           ▼           ▼                                      │
│              GET /search   GET /docs   Admin APIs                                 │
│                                                                                    │
├─────────────────────────────────────────────────────────────────────────────────────┤
│                         OBSERVABILITY LAYER                                        │
│  ┌──────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐   │
│  │ OpenTelemetry│────▶│    Jaeger    │     │  Prometheus  │────▶│   Grafana    │   │
│  │   (Traces)   │     │              │     │  (Metrics)   │     │              │   │
│  └──────────────┘     └──────────────┘     └──────────────┘     └──────────────┘   │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

## Data Flow

### 1. Discovery Flow
```
dns-crawler ──dns.agent.discovered──▶ NATS
                                         │
agent-prober ◀─agent.probe.requested─────┘
     │
     └──agent.probe.completed──▶ NATS ──▶ normalizer
```

### 2. Indexing Flow
```
normalizer ──doc.normalized──▶ NATS ──▶ indexer
                                           │
                                           ├──▶ PostgreSQL (canonical)
                                           └──▶ OpenSearch (search index)
```

### 3. Search Flow
```
Client ──GET /search──▶ search-api
                            │
                            ├──▶ Redis (cache check)
                            ├──▶ OpenSearch (query)
                            └──▶ PostgreSQL (hydration if needed)
```

### 4. Signals Flow
```
signals-collector ──periodic──▶ probe agents/resources
         │
         └──signals.updated──▶ NATS ──▶ indexer (update scores)
```

## Service Communication

| From | To | Protocol | Auth |
|------|-----|----------|------|
| External Clients | search-api | HTTPS | JWT |
| search-api | OpenSearch | HTTPS | mTLS |
| search-api | PostgreSQL | TCP | mTLS |
| search-api | Redis | TCP | AUTH |
| Any Service | NATS | TCP | mTLS + NKey |
| agent-prober | Agents | HTTP/2 | mTLS (Agenium) |
| dns-crawler | DNS System | HTTPS | mTLS |

## Technology Stack

| Component | Technology | Version | Purpose |
|-----------|------------|---------|---------|
| Message Bus | NATS JetStream | 2.10+ | Event-driven messaging |
| Database | PostgreSQL | 16+ | System of Record |
| Search | OpenSearch | 2.x | Full-text + vector search |
| Cache | Redis | 7+ | Caching, rate-limit, locks |
| Runtime | Node.js | 22 LTS | Service runtime |
| Observability | OpenTelemetry | 1.x | Distributed tracing |
| Metrics | Prometheus | 2.x | Metrics collection |
| Dashboards | Grafana | 10+ | Visualization |

## Security Model

### External API (search-api)
- **Authentication:** JWT (RS256)
- **Rate Limiting:** Redis-based, per-client
- **CORS:** Configurable whitelist

### Internal Services
- **mTLS:** All service-to-service communication
- **Network Policies:** K8s NetworkPolicy for pod isolation
- **Secrets:** Kubernetes Secrets / HashiCorp Vault

### Data Security
- **Quarantine:** Agents failing trust checks are quarantined
- **Key Verification:** Public key pinning for known agents
- **Audit Log:** All admin actions logged

## Deployment Model

- **Container Runtime:** Docker
- **Orchestration:** Kubernetes (optional docker-compose for dev)
- **Scaling:** Horizontal scaling for all stateless services
- **Health Checks:** Liveness + Readiness probes on all services

## Configuration

All services read configuration from:
1. Environment variables (12-factor)
2. ConfigMaps (Kubernetes)
3. Defaults in code (safe fallbacks)

Key configuration namespaces:
- `POSTGRES_*` — Database connection
- `OPENSEARCH_*` — Search engine
- `REDIS_*` — Cache/locks
- `NATS_*` — Message bus
- `OTEL_*` — OpenTelemetry
- `JWT_*` — Authentication
- `MTLS_*` — Certificates
