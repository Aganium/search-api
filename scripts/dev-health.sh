#!/bin/bash
# Check health of all Agenium Search services
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

cd "$PROJECT_ROOT"

echo "╔══════════════════════════════════════════════════════════════╗"
echo "║             AGENIUM SEARCH - Health Check                    ║"
echo "╚══════════════════════════════════════════════════════════════╝"
echo ""

FAILED=0

# Function to check service health
check_service() {
  local name=$1
  local url=$2
  local response
  
  response=$(curl -s -o /dev/null -w "%{http_code}" "$url" 2>/dev/null || echo "000")
  
  if [ "$response" = "200" ]; then
    echo "  ✅ $name"
    return 0
  else
    echo "  ❌ $name (HTTP $response)"
    return 1
  fi
}

# Function to check infra
check_infra() {
  local name=$1
  local cmd=$2
  
  if eval "$cmd" > /dev/null 2>&1; then
    echo "  ✅ $name"
    return 0
  else
    echo "  ❌ $name"
    return 1
  fi
}

echo "Infrastructure:"
check_infra "PostgreSQL" "docker exec agenium-postgres pg_isready -U agenium" || FAILED=$((FAILED + 1))
check_infra "Redis" "docker exec agenium-redis redis-cli ping" || FAILED=$((FAILED + 1))
check_infra "NATS" "curl -s http://localhost:8222/healthz" || FAILED=$((FAILED + 1))
check_infra "OpenSearch" "curl -s http://localhost:9200/_cluster/health" || FAILED=$((FAILED + 1))

echo ""
echo "Observability:"
check_service "Prometheus" "http://localhost:9090/-/healthy" || FAILED=$((FAILED + 1))
check_service "Grafana" "http://localhost:3000/api/health" || FAILED=$((FAILED + 1))
check_service "OTel Collector" "http://localhost:8888/metrics" || FAILED=$((FAILED + 1))

echo ""
echo "Application Services:"
check_service "search-api" "http://localhost:8080/health" || FAILED=$((FAILED + 1))
check_service "scheduler" "http://localhost:8081/health" || FAILED=$((FAILED + 1))
check_service "dns-crawler" "http://localhost:8082/health" || FAILED=$((FAILED + 1))
check_service "agent-prober" "http://localhost:8083/health" || FAILED=$((FAILED + 1))
check_service "normalizer" "http://localhost:8084/health" || FAILED=$((FAILED + 1))
check_service "indexer" "http://localhost:8085/health" || FAILED=$((FAILED + 1))
check_service "signals-collector" "http://localhost:8086/health" || FAILED=$((FAILED + 1))
check_service "mcp-crawler" "http://localhost:8087/health" || FAILED=$((FAILED + 1))
check_service "resource-crawler" "http://localhost:8088/health" || FAILED=$((FAILED + 1))

echo ""
echo "────────────────────────────────────────────────────────────────"

if [ $FAILED -eq 0 ]; then
  echo "✅ ALL SERVICES HEALTHY"
  exit 0
else
  echo "❌ $FAILED SERVICE(S) UNHEALTHY"
  exit 1
fi
