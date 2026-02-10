# Agenium Search

> **Production Agent Search Engine**

A microservice system that indexes and enables search for:
- **Agents** discovered via DNS System (agent:// protocol)
- **Agent Capabilities** probed via Agenium (HTTP/2 + mTLS)
- **MCP Servers** and their tools/schemas
- **Resources**: OpenAPI specs, repos, packages, prompt packs, workflows, datasets

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AGENIUM SEARCH                               │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  Crawlers          Message Bus       Processors       Data Stores   │
│  ┌──────────┐      ┌─────────┐      ┌──────────┐    ┌───────────┐  │
│  │dns-crawl │─────▶│  NATS   │─────▶│normalizer│───▶│PostgreSQL │  │
│  │mcp-crawl │─────▶│JetStream│─────▶│ indexer  │───▶│OpenSearch │  │
│  │res-crawl │      └─────────┘      │ signals  │    │  Redis    │  │
│  └──────────┘                       └──────────┘    └───────────┘  │
│                                                            │        │
│                                                     ┌──────▼──────┐ │
│                                                     │ search-api  │ │
│                                                     └─────────────┘ │
└─────────────────────────────────────────────────────────────────────┘
```

## Services

| Service | Purpose |
|---------|---------|
| `search-api` | REST API for search + admin operations |
| `dns-crawler` | Discovers agents from DNS System |
| `agent-prober` | Probes agents via Agenium (HTTP/2 + mTLS) |
| `mcp-crawler` | Discovers and probes MCP servers |
| `resource-crawler` | Discovers OpenAPI specs, repos, packages |
| `normalizer` | Transforms raw data to canonical documents |
| `indexer` | Writes to PostgreSQL and OpenSearch |
| `signals-collector` | Collects health/latency/trust signals |
| `scheduler` | Orchestrates crawl jobs |

## Technology Stack

- **Message Bus:** NATS JetStream
- **Database:** PostgreSQL 16+
- **Search:** OpenSearch 2.x
- **Cache:** Redis 7+
- **Runtime:** Node.js 22 LTS
- **Observability:** OpenTelemetry + Prometheus + Grafana

## Security

- **External API:** JWT (RS256)
- **Internal:** mTLS for all service-to-service
- **Network:** Kubernetes NetworkPolicy ready

## Quick Start (Local Dev - Phase 2)

```bash
# 1. Copy environment file
cp .env.example .env

# 2. Start all services
make dev-up

# 3. Verify everything is healthy
make dev-health

# 4. (Optional) View logs
make dev-logs

# 5. Stop when done
make dev-down
```

### Service URLs

| Service | URL |
|---------|-----|
| search-api | http://localhost:8080 |
| scheduler | http://localhost:8081 |
| dns-crawler | http://localhost:8082 |
| agent-prober | http://localhost:8083 |
| normalizer | http://localhost:8084 |
| indexer | http://localhost:8085 |
| signals-collector | http://localhost:8086 |
| mcp-crawler | http://localhost:8087 |
| resource-crawler | http://localhost:8088 |
| PostgreSQL | localhost:5432 |
| Redis | localhost:6379 |
| NATS | localhost:4222 |
| OpenSearch | http://localhost:9200 |
| Prometheus | http://localhost:9090 |
| Grafana | http://localhost:3000 (admin/admin) |

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [API Specification](docs/API.md)
- [Database Schema](docs/SCHEMA.md)
- [Event Contracts](docs/EVENTS.md)
- [Ranking Algorithm](docs/RANKING.md)

## Project Structure

```
agenium-search/
├── docs/                    # Documentation
│   ├── ARCHITECTURE.md
│   ├── API.md
│   ├── SCHEMA.md
│   ├── EVENTS.md
│   └── RANKING.md
├── contracts/               # JSON Schemas
│   ├── document.schema.json
│   └── events.schema.json
├── src/                     # Services (workspaces)
│   ├── search-api/
│   ├── dns-crawler/
│   ├── agent-prober/
│   ├── mcp-crawler/
│   ├── resource-crawler/
│   ├── normalizer/
│   ├── indexer/
│   ├── signals-collector/
│   ├── scheduler/
│   └── shared/              # Shared utilities
├── infra/                   # Infrastructure
│   ├── docker/
│   ├── k8s/
│   └── scripts/
└── tests/                   # Integration tests
```

## Development Status

- [x] Phase 1: Contracts, Schemas, Service Interfaces
- [x] Phase 2: Infrastructure (Docker, NATS, PG, OpenSearch, Observability)
- [ ] Phase 3: Core Services (dns-crawler, normalizer, indexer)
- [ ] Phase 4: Search API
- [ ] Phase 5: Agent Prober + Agenium Integration
- [ ] Phase 6: MCP Crawler
- [ ] Phase 7: Resource Crawler
- [ ] Phase 8: Signals Collector
- [ ] Phase 9: Scheduler
- [ ] Phase 10: Production Hardening

## License

MIT
