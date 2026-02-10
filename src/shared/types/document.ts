/**
 * Canonical Document Types for Agenium Search
 * @see docs/SCHEMA.md
 */

export type DocumentType =
  | 'agent'
  | 'mcp_server'
  | 'tool'
  | 'api_spec'
  | 'prompt_pack'
  | 'workflow'
  | 'repo'
  | 'package'
  | 'dataset';

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown';

export interface Signals {
  health: HealthStatus;
  latency_p95: number | null;
  error_rate_24h: number | null;
  trust_score: number;
  popularity_score: number;
}

export interface AgentMethod {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
}

export interface AgentFields {
  agent_uri: string;
  endpoint: string;
  public_key: string;
  protocol_versions: string[];
  capabilities: string[];
  methods: AgentMethod[];
}

export interface McpTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface McpFields {
  mcp_endpoint: string;
  tools: McpTool[];
  auth_mode: 'none' | 'api_key' | 'oauth' | 'mtls';
  capabilities: string[];
  mcp_version: string;
}

export interface ToolFields {
  tool_type: 'cli' | 'api' | 'library' | 'service';
  install_command: string | null;
  usage_example: string | null;
  platforms: string[];
  languages: string[];
}

export interface ApiSpecFields {
  spec_format: 'openapi' | 'graphql' | 'grpc' | 'asyncapi';
  spec_version: string;
  base_url: string;
  endpoints_count: number;
  auth_methods: string[];
}

export interface PromptPackFields {
  prompt_count: number;
  categories: string[];
  model_compatibility: string[];
}

export interface WorkflowFields {
  workflow_type: 'n8n' | 'langchain' | 'custom';
  steps_count: number;
  integrations: string[];
}

export interface RepoFields {
  repo_url: string;
  stars: number;
  forks: number;
  language: string;
  last_commit: Date;
}

export interface PackageFields {
  registry: 'npm' | 'pypi' | 'crates' | 'go';
  package_name: string;
  latest_version: string;
  downloads_weekly: number;
}

export interface DatasetFields {
  format: 'json' | 'csv' | 'parquet' | 'other';
  size_bytes: number;
  rows_count: number | null;
  license: string;
}

/**
 * Canonical Document
 */
export interface Document {
  id: string;
  type: DocumentType;
  name: string;
  description: string;
  tags: string[];
  source: string;
  urls: string[];
  created_at: Date;
  updated_at: Date;
  signals: Signals;

  // Type-specific fields (only one populated)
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

/**
 * Search Result with score
 */
export interface SearchResult extends Document {
  score: number;
}

/**
 * Search Response
 */
export interface SearchResponse {
  results: SearchResult[];
  meta: {
    total: number;
    limit: number;
    cursor: string | null;
    took_ms: number;
  };
}
