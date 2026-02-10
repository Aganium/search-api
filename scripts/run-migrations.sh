#!/bin/bash
# Run PostgreSQL migrations
set -e

PGHOST="${POSTGRES_HOST:-postgres}"
PGPORT="${POSTGRES_PORT:-5432}"
PGUSER="${POSTGRES_USER:-agenium}"
PGPASSWORD="${POSTGRES_PASSWORD:-agenium_dev}"
PGDATABASE="${POSTGRES_DB:-agenium_search}"

export PGPASSWORD

echo "[migrations] Waiting for PostgreSQL at $PGHOST:$PGPORT..."
until pg_isready -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -q; do
  echo "[migrations] PostgreSQL not ready, waiting..."
  sleep 2
done

echo "[migrations] PostgreSQL is ready!"
echo "[migrations] Running migrations..."

for migration in /migrations/*.sql; do
  if [ -f "$migration" ]; then
    name=$(basename "$migration")
    echo "[migrations] Applying: $name"
    psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -f "$migration" 2>&1 || true
  fi
done

echo "[migrations] Listing tables:"
psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -c "\dt"

echo "[migrations] Complete!"
