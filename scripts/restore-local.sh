#!/usr/bin/env bash
# restore-local.sh - Restore from backup in local dev environment
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"

# Default values
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
POSTGRES_PORT="${POSTGRES_PORT:-5432}"
POSTGRES_USER="${POSTGRES_USER:-agenium}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-agenium_dev}"
POSTGRES_DB="${POSTGRES_DB:-agenium_search}"
OPENSEARCH_URL="${OPENSEARCH_URL:-http://localhost:9200}"

usage() {
    echo "Usage: $0 <postgres|opensearch> <backup_file_or_snapshot>"
    echo ""
    echo "Examples:"
    echo "  $0 postgres ./backups/agenium_search_20240101.sql.gz"
    echo "  $0 opensearch snapshot_20240101_120000"
    echo ""
    echo "Environment variables:"
    echo "  POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB"
    echo "  OPENSEARCH_URL"
    exit 1
}

restore_postgres() {
    local backup_file="$1"
    
    if [ ! -f "$backup_file" ]; then
        echo "Error: Backup file not found: $backup_file"
        exit 1
    fi
    
    echo "=== PostgreSQL Restore ==="
    echo "Host: $POSTGRES_HOST:$POSTGRES_PORT"
    echo "Database: $POSTGRES_DB"
    echo "Backup: $backup_file"
    echo ""
    
    read -p "This will OVERWRITE the database. Continue? [y/N] " confirm
    if [ "$confirm" != "y" ] && [ "$confirm" != "Y" ]; then
        echo "Aborted."
        exit 0
    fi
    
    echo ""
    echo "Stopping services that use the database..."
    docker compose -f "$ROOT_DIR/infra/docker/docker-compose.dev.yml" stop \
        search-api dns-crawler agent-prober normalizer indexer signals-collector 2>/dev/null || true
    
    echo "Restoring database..."
    if [[ "$backup_file" == *.gz ]]; then
        gunzip -c "$backup_file" | PGPASSWORD="$POSTGRES_PASSWORD" psql \
            -h "$POSTGRES_HOST" \
            -p "$POSTGRES_PORT" \
            -U "$POSTGRES_USER" \
            -d "$POSTGRES_DB"
    else
        PGPASSWORD="$POSTGRES_PASSWORD" psql \
            -h "$POSTGRES_HOST" \
            -p "$POSTGRES_PORT" \
            -U "$POSTGRES_USER" \
            -d "$POSTGRES_DB" \
            -f "$backup_file"
    fi
    
    echo ""
    echo "Verifying restore..."
    PGPASSWORD="$POSTGRES_PASSWORD" psql \
        -h "$POSTGRES_HOST" \
        -p "$POSTGRES_PORT" \
        -U "$POSTGRES_USER" \
        -d "$POSTGRES_DB" \
        -c "SELECT COUNT(*) as documents FROM documents; SELECT COUNT(*) as agents FROM agents;"
    
    echo ""
    echo "Restarting services..."
    docker compose -f "$ROOT_DIR/infra/docker/docker-compose.dev.yml" start \
        search-api dns-crawler agent-prober normalizer indexer signals-collector 2>/dev/null || true
    
    echo ""
    echo "✓ PostgreSQL restore complete"
}

restore_opensearch() {
    local snapshot_name="$1"
    local repo_name="agenium-backups"
    
    echo "=== OpenSearch Restore ==="
    echo "URL: $OPENSEARCH_URL"
    echo "Snapshot: $snapshot_name"
    echo ""
    
    # Check if snapshot exists
    echo "Checking snapshot..."
    if ! curl -sf "$OPENSEARCH_URL/_snapshot/$repo_name/$snapshot_name" >/dev/null 2>&1; then
        echo "Snapshot not found. Available snapshots:"
        curl -s "$OPENSEARCH_URL/_snapshot/$repo_name/_all" | jq -r '.snapshots[].snapshot' 2>/dev/null || echo "No snapshots found"
        exit 1
    fi
    
    read -p "This will CLOSE and REPLACE existing indices. Continue? [y/N] " confirm
    if [ "$confirm" != "y" ] && [ "$confirm" != "Y" ]; then
        echo "Aborted."
        exit 0
    fi
    
    echo ""
    echo "Closing existing indices..."
    curl -s -X POST "$OPENSEARCH_URL/agenium_*/_close" || true
    
    echo ""
    echo "Restoring snapshot..."
    curl -s -X POST "$OPENSEARCH_URL/_snapshot/$repo_name/$snapshot_name/_restore?wait_for_completion=true" \
        -H "Content-Type: application/json" \
        -d '{
            "indices": "agenium_*",
            "ignore_unavailable": true,
            "include_global_state": false
        }' | jq .
    
    echo ""
    echo "Verifying restore..."
    curl -s "$OPENSEARCH_URL/_cat/indices/agenium_*?v"
    
    echo ""
    echo "Document count:"
    curl -s "$OPENSEARCH_URL/agenium_documents/_count" | jq .count
    
    echo ""
    echo "✓ OpenSearch restore complete"
}

# Main
if [ $# -lt 2 ]; then
    usage
fi

case "$1" in
    postgres|pg)
        restore_postgres "$2"
        ;;
    opensearch|os|es)
        restore_opensearch "$2"
        ;;
    *)
        echo "Unknown restore type: $1"
        usage
        ;;
esac
