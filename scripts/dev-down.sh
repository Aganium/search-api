#!/bin/bash
# Stop Agenium Search development environment
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

cd "$PROJECT_ROOT"

echo "[dev-down] Stopping containers..."
docker compose -f infra/docker/docker-compose.dev.yml down

echo "[dev-down] ✅ Development environment stopped!"
