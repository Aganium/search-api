#!/bin/bash
# Phase 7 Demo Script - Bug Server Integration & Reliability Signals
set -e

BUG_SERVER_URL="${BUG_SERVER_URL:-http://localhost:3200}"
SEARCH_API_URL="${SEARCH_API_URL:-http://localhost:8080}"
SIGNALS_COLLECTOR_URL="${SIGNALS_COLLECTOR_URL:-http://localhost:8086}"
OPENSEARCH_URL="${OPENSEARCH_URL:-http://localhost:9200}"
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
BUG_TOKEN="${BUG_SERVER_TOKEN:-test_token}"
ADMIN_TOKEN="${ADMIN_TOKEN:-dev_admin_token}"

echo "═══════════════════════════════════════════════════════════════"
echo "        Phase 7 Demo: Bug Server Integration"
echo "═══════════════════════════════════════════════════════════════"
echo ""

# Check if bug server is running
echo "=== Step 1: Check Bug Server ==="
BUG_HEALTH=$(curl -s "$BUG_SERVER_URL/health" || echo '{"error":"not running"}')
echo "Bug server health: $BUG_HEALTH"
if echo "$BUG_HEALTH" | grep -q "error"; then
    echo "❌ Bug server not available at $BUG_SERVER_URL"
    echo "   Start it with: docker compose -f infra/docker/docker-compose.dev.yml --profile phase7 up -d bug-server-mock"
    exit 1
fi
echo "✓ Bug server running"
echo ""

# Create test agents in OpenSearch first
echo "=== Step 2: Create Test Agents in Index ==="

# Agent: example.agent (will get timeout/protocol errors)
curl -s -X PUT "$OPENSEARCH_URL/agenium_documents/_doc/demo_example_agent?refresh=true" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "demo_example_agent",
    "type": "agent",
    "name": "example.agent",
    "description": "Demo agent for Phase 7 testing",
    "tags": ["demo", "test"],
    "source": "demo",
    "urls": [],
    "agent": {"uri": "agent://example.agent", "capabilities": ["test"]},
    "signals": {"health": "healthy", "trust_score": 0.9, "latency_p95": 100},
    "type_data": {"agent_uri": "agent://example.agent"},
    "updated_at": "'$(date -u +%Y-%m-%dT%H:%M:%SZ)'"
  }' | jq -r '.result'

# Agent: bad.agent (will get key mismatch)
curl -s -X PUT "$OPENSEARCH_URL/agenium_documents/_doc/demo_bad_agent?refresh=true" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "demo_bad_agent",
    "type": "agent",
    "name": "bad.agent",
    "description": "Demo agent with key mismatch",
    "tags": ["demo", "bad"],
    "source": "demo",
    "urls": [],
    "agent": {"uri": "agent://bad.agent", "capabilities": ["test"]},
    "signals": {"health": "healthy", "trust_score": 0.8, "latency_p95": 200},
    "type_data": {"agent_uri": "agent://bad.agent"},
    "updated_at": "'$(date -u +%Y-%m-%dT%H:%M:%SZ)'"
  }' | jq -r '.result'

# Agent: shannon.agent (will get payment errors)
curl -s -X PUT "$OPENSEARCH_URL/agenium_documents/_doc/demo_shannon_agent?refresh=true" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "demo_shannon_agent",
    "type": "agent",
    "name": "shannon.agent",
    "description": "Demo agent for payment error testing",
    "tags": ["demo", "payment"],
    "source": "demo",
    "urls": [],
    "agent": {"uri": "agent://shannon.agent", "capabilities": ["payment"]},
    "signals": {"health": "healthy", "trust_score": 0.85, "latency_p95": 150},
    "type_data": {"agent_uri": "agent://shannon.agent", "domain": "shannon.agent"},
    "updated_at": "'$(date -u +%Y-%m-%dT%H:%M:%SZ)'"
  }' | jq -r '.result'

echo "✓ Test agents created in OpenSearch"
echo ""

# Clear existing bug reports and seed new ones
echo "=== Step 3: Seed Bug Reports ==="

# Clear existing reports (if mock server)
curl -s -X DELETE "$BUG_SERVER_URL/api/reports" \
  -H "Authorization: Bearer $BUG_TOKEN" 2>/dev/null || true

# 2 timeouts for agent://example.agent
echo "  Seeding 2 DNS_TIMEOUT for agent://example.agent..."
TRACE1=$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid)
for i in 1 2; do
  curl -s -X POST "$BUG_SERVER_URL/api/reports" \
    -H "Authorization: Bearer $BUG_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{
      \"agent_uri\": \"agent://example.agent\",
      \"error_code\": \"DNS_TIMEOUT\",
      \"message\": \"DNS resolution timed out $i\",
      \"source\": \"agenium\",
      \"trace_id\": \"$TRACE1\"
    }" | jq -r '.id' || echo "  (seeded)"
done

# 1 protocol error for agent://example.agent
echo "  Seeding 1 PROTOCOL_ERROR for agent://example.agent..."
curl -s -X POST "$BUG_SERVER_URL/api/reports" \
  -H "Authorization: Bearer $BUG_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"agent_uri\": \"agent://example.agent\",
    \"error_code\": \"PROTOCOL_ERROR\",
    \"message\": \"Protocol handshake failed\",
    \"source\": \"agenium\",
    \"trace_id\": \"$TRACE1\"
  }" | jq -r '.id' || echo "  (seeded)"

# 3 payment errors for shannon.agent
echo "  Seeding 3 PAYMENT_FAILED for shannon.agent..."
for i in 1 2 3; do
  curl -s -X POST "$BUG_SERVER_URL/api/reports" \
    -H "Authorization: Bearer $BUG_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{
      \"domain\": \"shannon.agent\",
      \"agent_uri\": \"agent://shannon.agent\",
      \"error_code\": \"PAYMENT_FAILED\",
      \"message\": \"Payment transaction failed $i\",
      \"source\": \"marketplace\"
    }" | jq -r '.id' || echo "  (seeded)"
done

# 1 key mismatch for agent://bad.agent
echo "  Seeding 1 KEY_MISMATCH for agent://bad.agent..."
curl -s -X POST "$BUG_SERVER_URL/api/reports" \
  -H "Authorization: Bearer $BUG_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"agent_uri\": \"agent://bad.agent\",
    \"error_code\": \"KEY_MISMATCH\",
    \"message\": \"Public key verification failed\",
    \"source\": \"dns\"
  }" | jq -r '.id' || echo "  (seeded)"

echo "✓ Bug reports seeded (7 total)"
echo ""

# Verify bug reports
echo "=== Step 4: Verify Bug Reports in Server ==="
STATS=$(curl -s "$BUG_SERVER_URL/api/stats" -H "Authorization: Bearer $BUG_TOKEN")
echo "$STATS" | jq '.'
echo ""

# Trigger manual poll
echo "=== Step 5: Trigger Bug Poll Cycle ==="
POLL_RESULT=$(curl -s -X POST "$SIGNALS_COLLECTOR_URL/poll/bug")
echo "Poll result: $POLL_RESULT"
sleep 2
echo "✓ Poll cycle completed"
echo ""

# Check Postgres for signals
echo "=== Step 6: Evidence - Postgres Signals ==="
echo "  (Checking documents table for signals_ext)..."
PGPASSWORD=agenium_dev psql -h $POSTGRES_HOST -U agenium -d agenium_search -c \
  "SELECT id, name, trust_score, type_data->'signals_ext' as signals_ext FROM documents WHERE name IN ('example.agent', 'bad.agent', 'shannon.agent') LIMIT 5;" 2>/dev/null || \
  echo "  (Postgres check skipped - run from within docker network)"
echo ""

# Check quarantines
echo "=== Step 7: Evidence - Quarantine for bad.agent ==="
QUARANTINES=$(curl -s "$SEARCH_API_URL/admin/quarantines" -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$QUARANTINES" | jq '.'
echo ""

# Search with debug - example.agent
echo "=== Step 8: Search with Reliability Penalty ==="
echo "  GET /search?type=agent&q=example&debug=1"
SEARCH_RESULT=$(curl -s "$SEARCH_API_URL/search?type=agent&q=example&debug=1&no_cache=1")
echo "$SEARCH_RESULT" | jq '{
  total: .total,
  results: [.results[:2][] | {
    name: .name,
    finalScore: .finalScore,
    trust_score: .signals.trust_score,
    penalties: .rankingDebug.components.quality.breakdown | {timeout_penalty, protocol_penalty, payment_penalty} | with_entries(select(.value != null))
  }]
}'
echo ""

# Check bad.agent is excluded
echo "=== Step 9: Verify bad.agent Excluded ==="
BAD_SEARCH=$(curl -s "$SEARCH_API_URL/search?q=bad.agent&no_cache=1")
BAD_COUNT=$(echo "$BAD_SEARCH" | jq '.results | map(select(.name == "bad.agent")) | length')
echo "  Search for 'bad.agent': $BAD_COUNT results (should be 0 if quarantined/excluded)"
if [ "$BAD_COUNT" = "0" ]; then
  echo "  ✓ bad.agent correctly excluded from search"
else
  echo "  ⚠ bad.agent still in results (may need manual quarantine)"
fi
echo ""

# Agent issues endpoint
echo "=== Step 10: Agent Issues Endpoint ==="
echo "  GET /agents/agent://example.agent/issues"
ISSUES=$(curl -s "$SEARCH_API_URL/agents/agent%3A%2F%2Fexample.agent/issues" -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$ISSUES" | jq '{
  agent_uri: .agent_uri,
  bug_reports_count: (.bug_reports.total // "N/A (bug server disabled)"),
  signals_ext: .signals_ext
}'
echo ""

# Correlation endpoint
echo "=== Step 11: Correlation Trace Endpoint ==="
echo "  GET /correlations/trace/$TRACE1"
CORR=$(curl -s "$SEARCH_API_URL/correlations/trace/$TRACE1" -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$CORR" | jq '{
  trace_id: .trace_id,
  reports_count: (.reports | length // "N/A"),
  error: .error
}'
echo ""

# Agent signals endpoint (public)
echo "=== Step 12: Agent Signals Endpoint (Public) ==="
echo "  GET /agents/agent://example.agent/signals"
SIGNALS=$(curl -s "$SEARCH_API_URL/agents/agent%3A%2F%2Fexample.agent/signals")
echo "$SIGNALS" | jq '.'
echo ""

echo "═══════════════════════════════════════════════════════════════"
echo "                    Demo Complete"
echo "═══════════════════════════════════════════════════════════════"
echo ""
echo "Summary:"
echo "  - Bug reports seeded: 7"
echo "  - example.agent: 2 timeouts + 1 protocol error → reliability penalty"
echo "  - shannon.agent: 3 payment errors → payment penalty"
echo "  - bad.agent: 1 key mismatch → excluded/quarantined"
echo ""
