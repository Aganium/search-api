# Agenium Search - Makefile

.PHONY: help dev-up dev-down dev-logs dev-health dev-clean test lint build

# Default target
help:
	@echo "Agenium Search - Available targets:"
	@echo ""
	@echo "  Development:"
	@echo "    make dev-up      Start development environment"
	@echo "    make dev-down    Stop development environment"
	@echo "    make dev-logs    Tail all service logs"
	@echo "    make dev-health  Check health of all services"
	@echo "    make dev-clean   Stop and remove all volumes"
	@echo ""
	@echo "  Build:"
	@echo "    make build       Build all services"
	@echo "    make test        Run all tests"
	@echo "    make lint        Run linter"
	@echo ""
	@echo "  Database:"
	@echo "    make db-migrate  Run database migrations"
	@echo "    make db-shell    Open psql shell"
	@echo ""
	@echo "  Quick start:"
	@echo "    cp .env.example .env"
	@echo "    make dev-up"
	@echo "    make dev-health"

# ============================================
# Development
# ============================================

dev-up:
	@./scripts/dev-up.sh

dev-down:
	@./scripts/dev-down.sh

dev-logs:
	@docker compose -f infra/docker/docker-compose.dev.yml logs -f

dev-health:
	@./scripts/dev-health.sh

dev-clean:
	@echo "[dev-clean] Stopping and removing containers + volumes..."
	@docker compose -f infra/docker/docker-compose.dev.yml down -v
	@echo "[dev-clean] ✅ Clean complete"

# ============================================
# Build
# ============================================

build:
	@npm run build

test:
	@npm run test

lint:
	@npm run lint

# ============================================
# Database
# ============================================

db-migrate:
	@docker exec -i agenium-postgres psql -U agenium -d agenium_search < migrations/001_init.sql

db-shell:
	@docker exec -it agenium-postgres psql -U agenium -d agenium_search

# ============================================
# Utility
# ============================================

ps:
	@docker compose -f infra/docker/docker-compose.dev.yml ps

opensearch-status:
	@curl -s http://localhost:9200/_cluster/health | jq .

prometheus-targets:
	@curl -s http://localhost:9090/api/v1/targets | jq '.data.activeTargets[] | {job: .labels.job, health: .health, lastScrape: .lastScrape}'
