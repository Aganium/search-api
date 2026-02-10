# Agenium Search — Database Schema

> **Version:** 0.1.0  
> **Database:** PostgreSQL 16+

## Document Model

### Canonical Document (All Types)

```typescript
interface Document {
  // Core fields (all types)
  id: string;                    // UUIDv7
  type: DocumentType;            // enum
  name: string;
  description: string;
  tags: string[];
  source: string;                // crawler that found it
  urls: string[];
  created_at: Date;
  updated_at: Date;
  
  // Signals (computed/updated)
  signals: {
    health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
    latency_p95: number | null;      // ms
    error_rate_24h: number | null;   // 0.0-1.0
    trust_score: number;             // 0.0-1.0
    popularity_score: number;        // 0.0-1.0
  };
  
  // Type-specific fields (see below)
  agent?: AgentFields;
  mcp?: McpFields;
  tool?: ToolFields;
  api_spec?: ApiSpecFields;
  prompt_pack?: PromptPackFields;
  workflow?: WorkflowFields;
  repo?: RepoFields;
  package?: PackageFields;
  dataset?: DatasetFields;
}

type DocumentType = 
  | 'agent' 
  | 'mcp_server' 
  | 'tool' 
  | 'api_spec' 
  | 'prompt_pack' 
  | 'workflow' 
  | 'repo' 
  | 'package' 
  | 'dataset';
```

### Agent Fields

```typescript
interface AgentFields {
  agent_uri: string;              // agent://name
  endpoint: string;               // https://...
  public_key: string;             // ed25519:...
  protocol_versions: string[];    // ["1.0", "1.1"]
  capabilities: string[];         // ["a2a.messaging", ...]
  methods: AgentMethod[];
}

interface AgentMethod {
  name: string;
  description: string;
  input_schema: object;           // JSON Schema
  output_schema: object;          // JSON Schema
}
```

### MCP Server Fields

```typescript
interface McpFields {
  mcp_endpoint: string;
  tools: McpTool[];
  auth_mode: 'none' | 'api_key' | 'oauth' | 'mtls';
  capabilities: string[];
  mcp_version: string;
}

interface McpTool {
  name: string;
  description: string;
  input_schema: object;
}
```

### Tool Fields

```typescript
interface ToolFields {
  tool_type: 'cli' | 'api' | 'library' | 'service';
  install_command: string | null;
  usage_example: string | null;
  platforms: string[];            // ["linux", "macos", "windows"]
  languages: string[];
}
```

### API Spec Fields

```typescript
interface ApiSpecFields {
  spec_format: 'openapi' | 'graphql' | 'grpc' | 'asyncapi';
  spec_version: string;
  base_url: string;
  endpoints_count: number;
  auth_methods: string[];
}
```

### Other Fields

```typescript
interface PromptPackFields {
  prompt_count: number;
  categories: string[];
  model_compatibility: string[];
}

interface WorkflowFields {
  workflow_type: 'n8n' | 'langchain' | 'custom';
  steps_count: number;
  integrations: string[];
}

interface RepoFields {
  repo_url: string;
  stars: number;
  forks: number;
  language: string;
  last_commit: Date;
}

interface PackageFields {
  registry: 'npm' | 'pypi' | 'crates' | 'go';
  package_name: string;
  latest_version: string;
  downloads_weekly: number;
}

interface DatasetFields {
  format: 'json' | 'csv' | 'parquet' | 'other';
  size_bytes: number;
  rows_count: number | null;
  license: string;
}
```

---

## PostgreSQL DDL

### Extensions

```sql
-- Required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";     -- Trigram for text search
CREATE EXTENSION IF NOT EXISTS "btree_gin";   -- GIN index support
```

### Enums

```sql
-- Document types
CREATE TYPE document_type AS ENUM (
  'agent',
  'mcp_server',
  'tool',
  'api_spec',
  'prompt_pack',
  'workflow',
  'repo',
  'package',
  'dataset'
);

-- Health status
CREATE TYPE health_status AS ENUM (
  'healthy',
  'degraded',
  'unhealthy',
  'unknown'
);

-- Crawl job status
CREATE TYPE job_status AS ENUM (
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled'
);
```

### Core Tables

```sql
-- Canonical documents table
CREATE TABLE documents (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  type              document_type NOT NULL,
  name              VARCHAR(255) NOT NULL,
  description       TEXT,
  tags              TEXT[] DEFAULT '{}',
  source            VARCHAR(100) NOT NULL,
  urls              TEXT[] DEFAULT '{}',
  
  -- Signals (denormalized for query performance)
  health            health_status DEFAULT 'unknown',
  latency_p95       INTEGER,                          -- milliseconds
  error_rate_24h    DECIMAL(5,4),                     -- 0.0000-1.0000
  trust_score       DECIMAL(3,2) DEFAULT 0.50,        -- 0.00-1.00
  popularity_score  DECIMAL(3,2) DEFAULT 0.00,        -- 0.00-1.00
  
  -- Type-specific JSON (flexible schema)
  type_data         JSONB NOT NULL DEFAULT '{}',
  
  -- Metadata
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW(),
  indexed_at        TIMESTAMPTZ,
  
  -- Search optimization
  search_vector     TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(array_to_string(tags, ' '), '')), 'C')
  ) STORED
);

-- Indexes for documents
CREATE INDEX idx_documents_type ON documents(type);
CREATE INDEX idx_documents_tags ON documents USING GIN(tags);
CREATE INDEX idx_documents_health ON documents(health);
CREATE INDEX idx_documents_trust ON documents(trust_score DESC);
CREATE INDEX idx_documents_updated ON documents(updated_at DESC);
CREATE INDEX idx_documents_search ON documents USING GIN(search_vector);
CREATE INDEX idx_documents_type_data ON documents USING GIN(type_data jsonb_path_ops);
```

### Raw Data Tables

```sql
-- Raw agent data from DNS crawler
CREATE TABLE agents_raw (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  agent_uri         VARCHAR(255) UNIQUE NOT NULL,
  dns_record        JSONB NOT NULL,
  endpoint          VARCHAR(500),
  public_key        TEXT,
  last_seen         TIMESTAMPTZ DEFAULT NOW(),
  probe_data        JSONB,
  probe_success     BOOLEAN,
  probe_error       TEXT,
  probed_at         TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_agents_raw_uri ON agents_raw(agent_uri);
CREATE INDEX idx_agents_raw_last_seen ON agents_raw(last_seen DESC);

-- Raw MCP server data
CREATE TABLE mcp_raw (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  mcp_endpoint      VARCHAR(500) UNIQUE NOT NULL,
  source            VARCHAR(100) NOT NULL,
  source_metadata   JSONB,
  probe_data        JSONB,
  probe_success     BOOLEAN,
  probe_error       TEXT,
  probed_at         TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_mcp_raw_endpoint ON mcp_raw(mcp_endpoint);

-- Raw resource data (OpenAPI, repos, packages, etc.)
CREATE TABLE resources_raw (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  resource_type     VARCHAR(50) NOT NULL,
  source_url        VARCHAR(1000) UNIQUE NOT NULL,
  source            VARCHAR(100) NOT NULL,
  source_metadata   JSONB,
  fetched_data      JSONB,
  fetch_success     BOOLEAN,
  fetch_error       TEXT,
  fetched_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_resources_raw_type ON resources_raw(resource_type);
CREATE INDEX idx_resources_raw_url ON resources_raw(source_url);
```

### Crawl Job Tables

```sql
-- Crawl job definitions
CREATE TABLE crawl_jobs (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  job_type          VARCHAR(50) NOT NULL,           -- dns, mcp, resource
  job_config        JSONB NOT NULL DEFAULT '{}',
  schedule_cron     VARCHAR(100),                   -- NULL = one-time
  enabled           BOOLEAN DEFAULT true,
  last_run_id       UUID,
  next_run_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_crawl_jobs_type ON crawl_jobs(job_type);
CREATE INDEX idx_crawl_jobs_enabled ON crawl_jobs(enabled);
CREATE INDEX idx_crawl_jobs_next_run ON crawl_jobs(next_run_at);

-- Crawl run history
CREATE TABLE crawl_runs (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  job_id            UUID REFERENCES crawl_jobs(id) ON DELETE CASCADE,
  status            job_status DEFAULT 'pending',
  started_at        TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  items_found       INTEGER DEFAULT 0,
  items_processed   INTEGER DEFAULT 0,
  items_failed      INTEGER DEFAULT 0,
  error             TEXT,
  metrics           JSONB DEFAULT '{}',
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_crawl_runs_job ON crawl_runs(job_id);
CREATE INDEX idx_crawl_runs_status ON crawl_runs(status);
CREATE INDEX idx_crawl_runs_started ON crawl_runs(started_at DESC);
```

### Signals Table

```sql
-- Historical signals data
CREATE TABLE signals (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  doc_id            UUID REFERENCES documents(id) ON DELETE CASCADE,
  agent_uri         VARCHAR(255),
  
  -- Signal values
  health            health_status,
  latency_p95       INTEGER,
  error_rate        DECIMAL(5,4),
  trust_score       DECIMAL(3,2),
  popularity_score  DECIMAL(3,2),
  
  -- Collection metadata
  collected_at      TIMESTAMPTZ DEFAULT NOW(),
  collector_run_id  UUID
);

-- Partition by time for efficient retention
CREATE INDEX idx_signals_doc ON signals(doc_id);
CREATE INDEX idx_signals_agent ON signals(agent_uri);
CREATE INDEX idx_signals_collected ON signals(collected_at DESC);
```

### Quarantine Table

```sql
-- Quarantined agents/resources
CREATE TABLE quarantines (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  agent_uri         VARCHAR(255) UNIQUE NOT NULL,
  doc_id            UUID REFERENCES documents(id) ON DELETE SET NULL,
  reason            VARCHAR(100) NOT NULL,
  details           TEXT,
  quarantined_by    VARCHAR(255) NOT NULL,
  quarantined_at    TIMESTAMPTZ DEFAULT NOW(),
  expires_at        TIMESTAMPTZ,                    -- NULL = permanent
  lifted            BOOLEAN DEFAULT false,
  lifted_at         TIMESTAMPTZ,
  lifted_by         VARCHAR(255)
);

CREATE INDEX idx_quarantines_agent ON quarantines(agent_uri);
CREATE INDEX idx_quarantines_active ON quarantines(lifted) WHERE NOT lifted;
```

### Audit Log

```sql
-- Admin action audit log
CREATE TABLE audit_log (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  action            VARCHAR(100) NOT NULL,
  actor             VARCHAR(255) NOT NULL,
  target_type       VARCHAR(50),
  target_id         VARCHAR(255),
  details           JSONB DEFAULT '{}',
  ip_address        INET,
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_audit_log_action ON audit_log(action);
CREATE INDEX idx_audit_log_actor ON audit_log(actor);
CREATE INDEX idx_audit_log_created ON audit_log(created_at DESC);
```

### Utility Functions

```sql
-- UUID v7 generation (time-ordered)
CREATE OR REPLACE FUNCTION uuid_generate_v7()
RETURNS UUID AS $$
DECLARE
  unix_ts_ms BIGINT;
  uuid_bytes BYTEA;
BEGIN
  unix_ts_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
  uuid_bytes := substring(int8send(unix_ts_ms) from 3 for 6);
  uuid_bytes := uuid_bytes || gen_random_bytes(10);
  uuid_bytes := set_byte(uuid_bytes, 6, (get_byte(uuid_bytes, 6) & 15) | 112);
  uuid_bytes := set_byte(uuid_bytes, 8, (get_byte(uuid_bytes, 8) & 63) | 128);
  RETURN encode(uuid_bytes, 'hex')::UUID;
END;
$$ LANGUAGE plpgsql VOLATILE;

-- Update timestamp trigger
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply to all tables with updated_at
CREATE TRIGGER documents_updated_at
  BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER agents_raw_updated_at
  BEFORE UPDATE ON agents_raw
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER mcp_raw_updated_at
  BEFORE UPDATE ON mcp_raw
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER resources_raw_updated_at
  BEFORE UPDATE ON resources_raw
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
```

---

## OpenSearch Mapping

```json
{
  "settings": {
    "number_of_shards": 3,
    "number_of_replicas": 1,
    "analysis": {
      "analyzer": {
        "tag_analyzer": {
          "type": "custom",
          "tokenizer": "keyword",
          "filter": ["lowercase"]
        }
      }
    }
  },
  "mappings": {
    "properties": {
      "id": { "type": "keyword" },
      "type": { "type": "keyword" },
      "name": { 
        "type": "text",
        "fields": {
          "keyword": { "type": "keyword" }
        }
      },
      "description": { "type": "text" },
      "tags": { 
        "type": "keyword",
        "normalizer": "lowercase"
      },
      "source": { "type": "keyword" },
      "urls": { "type": "keyword" },
      "created_at": { "type": "date" },
      "updated_at": { "type": "date" },
      
      "signals": {
        "properties": {
          "health": { "type": "keyword" },
          "latency_p95": { "type": "integer" },
          "error_rate_24h": { "type": "float" },
          "trust_score": { "type": "float" },
          "popularity_score": { "type": "float" }
        }
      },
      
      "agent": {
        "properties": {
          "agent_uri": { "type": "keyword" },
          "endpoint": { "type": "keyword" },
          "public_key": { "type": "keyword" },
          "protocol_versions": { "type": "keyword" },
          "capabilities": { "type": "keyword" },
          "methods": {
            "type": "nested",
            "properties": {
              "name": { "type": "keyword" },
              "description": { "type": "text" }
            }
          }
        }
      },
      
      "mcp": {
        "properties": {
          "mcp_endpoint": { "type": "keyword" },
          "auth_mode": { "type": "keyword" },
          "capabilities": { "type": "keyword" },
          "tools": {
            "type": "nested",
            "properties": {
              "name": { "type": "keyword" },
              "description": { "type": "text" }
            }
          }
        }
      },
      
      "ranking_score": { "type": "float" }
    }
  }
}
```

---

## Data Retention

| Table | Retention | Cleanup |
|-------|-----------|---------|
| documents | Indefinite | Manual archive |
| agents_raw | 90 days | Cron job |
| mcp_raw | 90 days | Cron job |
| resources_raw | 90 days | Cron job |
| crawl_runs | 30 days | Cron job |
| signals | 90 days | Partition drop |
| audit_log | 1 year | Archive to S3 |
| quarantines | Indefinite | Manual |
