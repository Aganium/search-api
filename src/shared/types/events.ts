/**
 * Event Types for NATS JetStream
 * @see docs/EVENTS.md
 */

import type { Document, Signals } from './document.js';

/**
 * Event Envelope (all events extend this)
 */
export interface EventEnvelope<T> {
  event_id: string;
  timestamp: string;
  source_service: string;
  trace_id: string;
  version: string;
  payload: T;
}

/**
 * NATS Subjects
 */
export const SUBJECTS = {
  // Discovery
  DNS_AGENT_DISCOVERED: 'dns.agent.discovered',
  MCP_DISCOVERED: 'mcp.discovered',
  RESOURCE_DISCOVERED: 'resource.discovered',

  // Probing
  AGENT_PROBE_REQUESTED: 'agent.probe.requested',
  AGENT_PROBE_COMPLETED: 'agent.probe.completed',
  MCP_PROBE_REQUESTED: 'mcp.probe.requested',
  MCP_PROBE_COMPLETED: 'mcp.probe.completed',

  // Processing
  DOC_NORMALIZED: 'doc.normalized',
  DOC_INDEX_REQUESTED: 'doc.index.requested',
  DOC_INDEXED: 'doc.indexed',
  DOC_INDEX_FAILED: 'doc.index.failed',

  // Signals
  SIGNALS_UPDATED: 'signals.updated',
  SIGNALS_HEALTH_CHANGED: 'signals.health.changed',

  // Admin
  ADMIN_QUARANTINE_ADDED: 'admin.quarantine.added',
  ADMIN_QUARANTINE_REMOVED: 'admin.quarantine.removed',
  ADMIN_REINDEX_REQUESTED: 'admin.reindex.requested',
} as const;

export type Subject = (typeof SUBJECTS)[keyof typeof SUBJECTS];

// --- Payload Types ---

export interface DnsRecord {
  type: string;
  value: string;
}

export interface DnsAgentDiscoveredPayload {
  agent_uri: string;
  dns_record: DnsRecord;
  discovered_at: string;
  dns_source: string;
}

export interface AgentProbeRequestedPayload {
  agent_uri: string;
  endpoint: string;
  public_key?: string;
  priority: 'low' | 'normal' | 'high';
  retry_count: number;
}

export interface AgentCard {
  name: string;
  description: string;
  version: string;
  protocol_versions: string[];
  capabilities: string[];
  methods: Array<{
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
    output_schema: Record<string, unknown>;
  }>;
  tags: string[];
}

export interface AgentProbeCompletedPayload {
  agent_uri: string;
  success: boolean;
  latency_ms?: number;
  error?: string;
  agent_card?: AgentCard;
  key_verified: boolean;
  probed_at: string;
}

export interface McpDiscoveredPayload {
  mcp_endpoint: string;
  source: string;
  registry_url?: string;
  discovered_at: string;
}

export type ResourceType =
  | 'openapi_spec'
  | 'graphql_schema'
  | 'prompt_pack'
  | 'workflow'
  | 'repo'
  | 'package'
  | 'dataset';

export interface ResourceDiscoveredPayload {
  resource_type: ResourceType;
  source_url: string;
  discovered_via: string;
  metadata?: Record<string, unknown>;
  discovered_at: string;
}

export interface DocNormalizedPayload {
  document: Document;
  action: 'insert' | 'upsert' | 'update' | 'delete';
}

export interface DocIndexRequestedPayload {
  scope: 'full' | 'type' | 'ids';
  type?: string;
  ids?: string[];
  force: boolean;
  requested_by: string;
}

export interface SignalsUpdatedPayload {
  doc_id: string;
  agent_uri?: string;
  signals: Partial<Signals>;
  collected_at: string;
}

export type QuarantineReason =
  | 'key_mismatch'
  | 'malicious'
  | 'spam'
  | 'policy_violation'
  | 'manual';

export interface AdminQuarantineAddedPayload {
  agent_uri: string;
  reason: QuarantineReason;
  details?: string;
  quarantined_by: string;
  expires_at: string | null;
}

export interface AdminQuarantineRemovedPayload {
  agent_uri: string;
  lifted_by: string;
  reason?: string;
}

// --- Event Types ---

export type DnsAgentDiscoveredEvent = EventEnvelope<DnsAgentDiscoveredPayload>;
export type AgentProbeRequestedEvent = EventEnvelope<AgentProbeRequestedPayload>;
export type AgentProbeCompletedEvent = EventEnvelope<AgentProbeCompletedPayload>;
export type McpDiscoveredEvent = EventEnvelope<McpDiscoveredPayload>;
export type ResourceDiscoveredEvent = EventEnvelope<ResourceDiscoveredPayload>;
export type DocNormalizedEvent = EventEnvelope<DocNormalizedPayload>;
export type DocIndexRequestedEvent = EventEnvelope<DocIndexRequestedPayload>;
export type SignalsUpdatedEvent = EventEnvelope<SignalsUpdatedPayload>;
export type AdminQuarantineAddedEvent = EventEnvelope<AdminQuarantineAddedPayload>;
export type AdminQuarantineRemovedEvent = EventEnvelope<AdminQuarantineRemovedPayload>;

export type AnyEvent =
  | DnsAgentDiscoveredEvent
  | AgentProbeRequestedEvent
  | AgentProbeCompletedEvent
  | McpDiscoveredEvent
  | ResourceDiscoveredEvent
  | DocNormalizedEvent
  | DocIndexRequestedEvent
  | SignalsUpdatedEvent
  | AdminQuarantineAddedEvent
  | AdminQuarantineRemovedEvent;
