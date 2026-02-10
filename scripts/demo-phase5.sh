#!/bin/bash
# Phase 5 Demo Script - Cross-Type Search
# 
# Demonstrates indexing and searching across multiple document types:
# - Agents (from DNS)
# - MCP Servers
# - API Specs (OpenAPI)
# - Repos
# - Prompt Packs
# - Workflows

set -e

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

echo -e "${BLUE}╔════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║       Agenium Search - Phase 5 Demo (Cross-Type Search)        ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════════╝${NC}"
echo

# 1. Show current index state
echo -e "${YELLOW}[1/6] Current Index State${NC}"
echo -e "${CYAN}GET /types${NC}"
curl -sf "http://localhost:8080/types" | jq '.types[] | "\(.type): \(.count) docs"'
echo

# 2. Search across types: "translate"
echo -e "${YELLOW}[2/6] Cross-Type Search: ?q=api${NC}"
echo -e "${CYAN}GET /search?q=api&limit=5${NC}"
curl -sf "http://localhost:8080/search?q=api&limit=5" | jq '{
  total: .total,
  results: [.results[] | {type, name, tags: .tags[:3]}]
}'
echo

# 3. Type-specific search: MCP + github
echo -e "${YELLOW}[3/6] Type Filter: MCP servers with 'github'${NC}"
echo -e "${CYAN}GET /search?type=mcp_server&q=github${NC}"
curl -sf "http://localhost:8080/search?type=mcp_server&q=github" | jq '{
  total: .total,
  results: [.results[] | {name, tags, auth_mode: .type_data.auth_mode}]
}'
echo

# 4. Type-specific search: API specs + payment
echo -e "${YELLOW}[4/6] Type Filter: API specs with 'payment'${NC}"
echo -e "${CYAN}GET /search?type=api_spec&q=payment${NC}"
curl -sf "http://localhost:8080/search?type=api_spec&q=payment" | jq '{
  total: .total,
  results: [.results[] | {name, tags, endpoints: .type_data.endpoints_count}]
}'
echo

# 5. Faceted search
echo -e "${YELLOW}[5/6] Faceted Search: ?q=ai${NC}"
echo -e "${CYAN}GET /search/faceted?q=ai${NC}"
curl -sf "http://localhost:8080/search/faceted?q=ai" | jq '{
  total: .total,
  facets: .facets
}'
echo

# 6. Stats summary
echo -e "${YELLOW}[6/6] Index Statistics${NC}"
echo -e "${CYAN}GET /stats${NC}"
curl -sf "http://localhost:8080/stats" | jq '{
  total: .opensearch.total,
  by_type: .opensearch.by_type,
  by_health: .opensearch.by_health,
  last_updated: .opensearch.last_updated
}'
echo

# Summary
echo -e "${BLUE}╔════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║                         DEMO COMPLETE                          ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════════╝${NC}"
echo
echo -e "${GREEN}✓ Cross-type unified search working${NC}"
echo -e "${GREEN}✓ Type filters working${NC}"
echo -e "${GREEN}✓ Faceted search working${NC}"
