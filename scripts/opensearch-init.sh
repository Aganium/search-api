#!/bin/bash
# Initialize OpenSearch index with mappings
set -e

OPENSEARCH_URL="${OPENSEARCH_URL:-http://opensearch:9200}"
INDEX_NAME="${OPENSEARCH_INDEX:-agenium_documents}"

echo "[opensearch-init] Waiting for OpenSearch at $OPENSEARCH_URL..."
until curl -s -o /dev/null -w "%{http_code}" "$OPENSEARCH_URL/_cluster/health" | grep -q "200"; do
  echo "[opensearch-init] OpenSearch not ready, waiting..."
  sleep 5
done

echo "[opensearch-init] OpenSearch is ready!"

# Check if index exists
if curl -s -o /dev/null -w "%{http_code}" "$OPENSEARCH_URL/$INDEX_NAME" | grep -q "200"; then
  echo "[opensearch-init] Index '$INDEX_NAME' already exists"
else
  echo "[opensearch-init] Creating index '$INDEX_NAME'..."
  
  curl -X PUT "$OPENSEARCH_URL/$INDEX_NAME" \
    -H "Content-Type: application/json" \
    -d '{
      "settings": {
        "number_of_shards": 1,
        "number_of_replicas": 0,
        "analysis": {
          "analyzer": {
            "tag_analyzer": {
              "type": "custom",
              "tokenizer": "keyword",
              "filter": ["lowercase"]
            }
          }
        }
      },
      "mappings": {
        "properties": {
          "id": { "type": "keyword" },
          "type": { "type": "keyword" },
          "name": { 
            "type": "text",
            "fields": {
              "keyword": { "type": "keyword" }
            }
          },
          "description": { "type": "text" },
          "tags": { 
            "type": "keyword"
          },
          "source": { "type": "keyword" },
          "urls": { "type": "keyword" },
          "created_at": { "type": "date" },
          "updated_at": { "type": "date" },
          
          "signals": {
            "properties": {
              "health": { "type": "keyword" },
              "latency_p95": { "type": "integer" },
              "error_rate_24h": { "type": "float" },
              "trust_score": { "type": "float" },
              "popularity_score": { "type": "float" }
            }
          },
          
          "agent": {
            "properties": {
              "agent_uri": { "type": "keyword" },
              "endpoint": { "type": "keyword" },
              "public_key": { "type": "keyword" },
              "protocol_versions": { "type": "keyword" },
              "capabilities": { "type": "keyword" },
              "methods": {
                "type": "nested",
                "properties": {
                  "name": { "type": "keyword" },
                  "description": { "type": "text" }
                }
              }
            }
          },
          
          "mcp": {
            "properties": {
              "mcp_endpoint": { "type": "keyword" },
              "auth_mode": { "type": "keyword" },
              "capabilities": { "type": "keyword" },
              "tools": {
                "type": "nested",
                "properties": {
                  "name": { "type": "keyword" },
                  "description": { "type": "text" }
                }
              }
            }
          },
          
          "ranking_score": { "type": "float" }
        }
      }
    }'
  
  echo ""
  echo "[opensearch-init] Index '$INDEX_NAME' created successfully!"
fi

# Show index info
echo "[opensearch-init] Index info:"
curl -s "$OPENSEARCH_URL/$INDEX_NAME" | head -c 500
echo ""
echo "[opensearch-init] Complete!"
