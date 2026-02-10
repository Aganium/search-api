#!/bin/bash
# Demo script for Phase 3 - DNS → Normalize → Index pipeline
# 
# This script:
# 1. Triggers a crawl of seed agents
# 2. Waits for pipeline completion
# 3. Verifies data in Postgres and OpenSearch
# 4. Runs search queries

set -e

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}╔════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║       Agenium Search - Phase 3 Demo                            ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════════╝${NC}"
echo

# Check services are healthy
echo -e "${YELLOW}[1/6] Checking service health...${NC}"
for service in dns-crawler normalizer indexer search-api; do
  port=""
  case $service in
    dns-crawler) port=8082 ;;
    normalizer)  port=8084 ;;
    indexer)     port=8085 ;;
    search-api)  port=8080 ;;
  esac
  
  if curl -sf "http://localhost:${port}/health" > /dev/null 2>&1; then
    echo -e "  ✓ ${service} healthy"
  else
    echo -e "  ${RED}✗ ${service} not healthy!${NC}"
    exit 1
  fi
done
echo

# Trigger crawl
echo -e "${YELLOW}[2/6] Triggering DNS crawl...${NC}"
CRAWL_RESULT=$(curl -sf -X POST http://localhost:8082/crawl)
echo "  Response: $CRAWL_RESULT"
DISCOVERED=$(echo "$CRAWL_RESULT" | grep -oP '"discovered":\s*\K\d+' || echo "0")
echo -e "  ${GREEN}Discovered: $DISCOVERED agents${NC}"
echo

# Wait for pipeline to process
echo -e "${YELLOW}[3/6] Waiting for pipeline to process (10s)...${NC}"
sleep 10

# Check Postgres row counts
echo -e "${YELLOW}[4/6] Checking Postgres row counts...${NC}"
export PGPASSWORD=${POSTGRES_PASSWORD:-agenium_dev}
PGHOST=${POSTGRES_HOST:-localhost}
PGUSER=${POSTGRES_USER:-agenium}
PGDB=${POSTGRES_DB:-agenium_search}

AGENTS_RAW=$(docker exec agenium-postgres psql -U $PGUSER -d $PGDB -t -c "SELECT COUNT(*) FROM agents_raw" 2>/dev/null | tr -d ' ' || echo "0")
DOCUMENTS=$(docker exec agenium-postgres psql -U $PGUSER -d $PGDB -t -c "SELECT COUNT(*) FROM documents" 2>/dev/null | tr -d ' ' || echo "0")

echo "  agents_raw:  $AGENTS_RAW rows"
echo "  documents:   $DOCUMENTS rows"
echo

# Check OpenSearch doc count
echo -e "${YELLOW}[5/6] Checking OpenSearch document count...${NC}"
OS_COUNT=$(curl -sf "http://localhost:9200/agenium_documents/_count" | grep -oP '"count":\s*\K\d+' || echo "0")
echo "  OpenSearch:  $OS_COUNT documents"
echo

# Run search queries
echo -e "${YELLOW}[6/6] Running search queries...${NC}"
echo
echo -e "${BLUE}Search: ?q=agent${NC}"
curl -sf "http://localhost:8080/search?q=agent" | jq '.' || echo "Query failed"
echo
echo -e "${BLUE}Search: ?q=shannon${NC}"
curl -sf "http://localhost:8080/search?q=shannon" | jq '.' || echo "Query failed"
echo
echo -e "${BLUE}Stats: /stats${NC}"
curl -sf "http://localhost:8080/stats" | jq '.' || echo "Stats failed"
echo

# Summary
echo -e "${BLUE}╔════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║                         SUMMARY                                ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════════╝${NC}"
echo "  Agents discovered:     $DISCOVERED"
echo "  Postgres agents_raw:   $AGENTS_RAW"
echo "  Postgres documents:    $DOCUMENTS"
echo "  OpenSearch indexed:    $OS_COUNT"
echo

if [ "$OS_COUNT" -gt 0 ]; then
  echo -e "${GREEN}✓ Pipeline working! Documents indexed and searchable.${NC}"
else
  echo -e "${RED}✗ No documents indexed. Check service logs.${NC}"
  exit 1
fi
