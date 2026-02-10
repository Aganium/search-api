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

## Quick Start

```bash
# Start infrastructure
npm run infra:up

# Run migrations
npm run db:migrate

# Start development
npm run dev
```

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
- [ ] Phase 2: Infrastructure (Docker, NATS, PG, OpenSearch)
- [ ] Phase 3: Core Services (dns-crawler, normalizer, indexer)
- [ ] Phase 4: Search API
- [ ] Phase 5: Agent Prober + Agenium Integration
- [ ] Phase 6: MCP Crawler
- [ ] Phase 7: Resource Crawler
- [ ] Phase 8: Signals Collector
- [ ] Phase 9: Scheduler
- [ ] Phase 10: Observability + Production Hardening

## License

MIT
