-- Migration: 001_init.sql
-- Agenium Search - Initial Schema (Phase 1)

-- Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "btree_gin";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Document types enum
DO $$ BEGIN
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
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Health status enum
DO $$ BEGIN
  CREATE TYPE health_status AS ENUM (
    'healthy',
    'degraded',
    'unhealthy',
    'unknown'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Job status enum
DO $$ BEGIN
  CREATE TYPE job_status AS ENUM (
    'pending',
    'running',
    'completed',
    'failed',
    'cancelled'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- UUID v7 generation function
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

-- Update timestamp trigger function
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================
-- DOCUMENTS TABLE (Canonical)
-- ============================================
CREATE TABLE IF NOT EXISTS documents (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  type              document_type NOT NULL,
  name              VARCHAR(255) NOT NULL,
  description       TEXT,
  tags              TEXT[] DEFAULT '{}',
  source            VARCHAR(100) NOT NULL,
  urls              TEXT[] DEFAULT '{}',
  
  -- Signals (denormalized for query performance)
  health            health_status DEFAULT 'unknown',
  latency_p95       INTEGER,
  error_rate_24h    DECIMAL(5,4),
  trust_score       DECIMAL(3,2) DEFAULT 0.50,
  popularity_score  DECIMAL(3,2) DEFAULT 0.00,
  
  -- Type-specific JSON
  type_data         JSONB NOT NULL DEFAULT '{}',
  
  -- Metadata
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW(),
  indexed_at        TIMESTAMPTZ,
  
  -- Search optimization (computed via trigger, not generated column due to tsvector volatility)
  search_vector     TSVECTOR
);

-- Indexes for documents
CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(type);
CREATE INDEX IF NOT EXISTS idx_documents_tags ON documents USING GIN(tags);
CREATE INDEX IF NOT EXISTS idx_documents_health ON documents(health);
CREATE INDEX IF NOT EXISTS idx_documents_trust ON documents(trust_score DESC);
CREATE INDEX IF NOT EXISTS idx_documents_updated ON documents(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_documents_search ON documents USING GIN(search_vector);
CREATE INDEX IF NOT EXISTS idx_documents_type_data ON documents USING GIN(type_data jsonb_path_ops);

-- ============================================
-- AGENTS_RAW TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS agents_raw (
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

CREATE INDEX IF NOT EXISTS idx_agents_raw_uri ON agents_raw(agent_uri);
CREATE INDEX IF NOT EXISTS idx_agents_raw_last_seen ON agents_raw(last_seen DESC);

-- ============================================
-- MCP_RAW TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS mcp_raw (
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

CREATE INDEX IF NOT EXISTS idx_mcp_raw_endpoint ON mcp_raw(mcp_endpoint);

-- ============================================
-- RESOURCES_RAW TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS resources_raw (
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

CREATE INDEX IF NOT EXISTS idx_resources_raw_type ON resources_raw(resource_type);
CREATE INDEX IF NOT EXISTS idx_resources_raw_url ON resources_raw(source_url);

-- ============================================
-- CRAWL_JOBS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS crawl_jobs (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  job_type          VARCHAR(50) NOT NULL,
  job_config        JSONB NOT NULL DEFAULT '{}',
  schedule_cron     VARCHAR(100),
  enabled           BOOLEAN DEFAULT true,
  last_run_id       UUID,
  next_run_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_crawl_jobs_type ON crawl_jobs(job_type);
CREATE INDEX IF NOT EXISTS idx_crawl_jobs_enabled ON crawl_jobs(enabled);
CREATE INDEX IF NOT EXISTS idx_crawl_jobs_next_run ON crawl_jobs(next_run_at);

-- ============================================
-- CRAWL_RUNS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS crawl_runs (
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

CREATE INDEX IF NOT EXISTS idx_crawl_runs_job ON crawl_runs(job_id);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_status ON crawl_runs(status);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_started ON crawl_runs(started_at DESC);

-- ============================================
-- SIGNALS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS signals (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  doc_id            UUID REFERENCES documents(id) ON DELETE CASCADE,
  agent_uri         VARCHAR(255),
  
  health            health_status,
  latency_p95       INTEGER,
  error_rate        DECIMAL(5,4),
  trust_score       DECIMAL(3,2),
  popularity_score  DECIMAL(3,2),
  
  collected_at      TIMESTAMPTZ DEFAULT NOW(),
  collector_run_id  UUID
);

CREATE INDEX IF NOT EXISTS idx_signals_doc ON signals(doc_id);
CREATE INDEX IF NOT EXISTS idx_signals_agent ON signals(agent_uri);
CREATE INDEX IF NOT EXISTS idx_signals_collected ON signals(collected_at DESC);

-- ============================================
-- QUARANTINES TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS quarantines (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  agent_uri         VARCHAR(255) UNIQUE NOT NULL,
  doc_id            UUID REFERENCES documents(id) ON DELETE SET NULL,
  reason            VARCHAR(100) NOT NULL,
  details           TEXT,
  quarantined_by    VARCHAR(255) NOT NULL,
  quarantined_at    TIMESTAMPTZ DEFAULT NOW(),
  expires_at        TIMESTAMPTZ,
  lifted            BOOLEAN DEFAULT false,
  lifted_at         TIMESTAMPTZ,
  lifted_by         VARCHAR(255)
);

CREATE INDEX IF NOT EXISTS idx_quarantines_agent ON quarantines(agent_uri);
CREATE INDEX IF NOT EXISTS idx_quarantines_active ON quarantines(lifted) WHERE NOT lifted;

-- ============================================
-- AUDIT_LOG TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS audit_log (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  action            VARCHAR(100) NOT NULL,
  actor             VARCHAR(255) NOT NULL,
  target_type       VARCHAR(50),
  target_id         VARCHAR(255),
  details           JSONB DEFAULT '{}',
  ip_address        INET,
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor);
CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);

-- ============================================
-- TRIGGERS
-- ============================================
-- Update search_vector trigger function
CREATE OR REPLACE FUNCTION update_search_vector()
RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('english', coalesce(NEW.name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.description, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(array_to_string(NEW.tags, ' '), '')), 'C');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS documents_updated_at ON documents;
CREATE TRIGGER documents_updated_at
  BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS documents_search_vector ON documents;
CREATE TRIGGER documents_search_vector
  BEFORE INSERT OR UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION update_search_vector();

DROP TRIGGER IF EXISTS agents_raw_updated_at ON agents_raw;
CREATE TRIGGER agents_raw_updated_at
  BEFORE UPDATE ON agents_raw
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS mcp_raw_updated_at ON mcp_raw;
CREATE TRIGGER mcp_raw_updated_at
  BEFORE UPDATE ON mcp_raw
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS resources_raw_updated_at ON resources_raw;
CREATE TRIGGER resources_raw_updated_at
  BEFORE UPDATE ON resources_raw
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ============================================
-- MIGRATIONS TRACKING TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS _migrations (
  id                SERIAL PRIMARY KEY,
  name              VARCHAR(255) UNIQUE NOT NULL,
  applied_at        TIMESTAMPTZ DEFAULT NOW()
);

-- Record this migration
INSERT INTO _migrations (name) VALUES ('001_init.sql')
ON CONFLICT (name) DO NOTHING;

-- Log completion
DO $$ BEGIN
  RAISE NOTICE 'Migration 001_init.sql applied successfully';
END $$;
