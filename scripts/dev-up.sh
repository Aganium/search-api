#!/bin/bash
# Start Agenium Search development environment
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

cd "$PROJECT_ROOT"

echo "╔══════════════════════════════════════════════════════════════╗"
echo "║          AGENIUM SEARCH - Starting Development Env           ║"
echo "╚══════════════════════════════════════════════════════════════╝"

# Check for .env
if [ ! -f .env ]; then
  echo "[dev-up] Creating .env from .env.example..."
  cp .env.example .env
fi

# Build and start
echo "[dev-up] Building and starting containers..."
docker compose -f infra/docker/docker-compose.dev.yml up --build -d

echo ""
echo "[dev-up] Waiting for services to become healthy..."
sleep 5

# Wait for all services
MAX_WAIT=120
WAITED=0
while [ $WAITED -lt $MAX_WAIT ]; do
  UNHEALTHY=$(docker compose -f infra/docker/docker-compose.dev.yml ps --format json 2>/dev/null | \
    jq -r 'select(.Health != "healthy" and .Health != "" and .State == "running") | .Name' 2>/dev/null | wc -l || echo "0")
  
  if [ "$UNHEALTHY" -eq 0 ]; then
    break
  fi
  
  echo "[dev-up] Waiting for $UNHEALTHY services to become healthy... ($WAITED/$MAX_WAIT s)"
  sleep 5
  WAITED=$((WAITED + 5))
done

echo ""
echo "[dev-up] ✅ Development environment started!"
echo ""
echo "Services:"
echo "  • search-api:       http://localhost:8080"
echo "  • scheduler:        http://localhost:8081"
echo "  • dns-crawler:      http://localhost:8082"
echo "  • agent-prober:     http://localhost:8083"
echo "  • normalizer:       http://localhost:8084"
echo "  • indexer:          http://localhost:8085"
echo "  • signals-collector: http://localhost:8086"
echo "  • mcp-crawler:      http://localhost:8087"
echo "  • resource-crawler: http://localhost:8088"
echo ""
echo "Infrastructure:"
echo "  • PostgreSQL:       localhost:5432"
echo "  • Redis:            localhost:6379"
echo "  • NATS:             localhost:4222 (http: 8222)"
echo "  • OpenSearch:       http://localhost:9200"
echo ""
echo "Observability:"
echo "  • Prometheus:       http://localhost:9090"
echo "  • Grafana:          http://localhost:3000 (admin/admin)"
echo "  • OTel Collector:   localhost:4317 (gRPC), 4318 (HTTP)"
echo ""
echo "Run 'make dev-health' to check all services."
