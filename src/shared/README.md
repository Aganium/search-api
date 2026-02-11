# Shared Modules

Common utilities for AGENIUM-SEARCH services.

## Bug Client

Secure bug reporting to the central bug server.

### Setup

```typescript
import { initBugClient, reportBug } from '../shared/bug-client.js';

// Initialize at service startup
initBugClient({
  serverUrl: process.env.BUG_SERVER_URL ?? 'http://130.185.123.153:3100',
  authToken: process.env.BUG_SERVER_TOKEN ?? '',
  hmacSecret: process.env.BUG_SERVER_HMAC_SECRET,
  enabled: process.env.BUG_SERVER_ENABLED === '1',
});
```

### Usage

```typescript
import { reportBug, getBugClient } from '../shared/bug-client.js';

// Quick report (non-blocking, auto-batched)
reportBug('dns-crawler', new Error('Failed to fetch agent card'), {
  errorType: 'crawler',
  errorCode: 'DNS_FETCH_FAILED',
  context: { agentDomain: 'example.agent' },
});

// Synchronous report (blocking, returns response)
const client = getBugClient();
const result = await client?.reportSync({
  serviceName: 'search-api',
  serviceVersion: '0.1.0',
  errorType: 'search',
  errorCode: 'OPENSEARCH_TIMEOUT',
  errorMessage: 'Query timed out after 5000ms',
  context: { query: 'test search', took: 5123 },
});
```

### Security Features

1. **Bearer Token Auth** - Standard authentication
2. **HMAC-SHA256 Signing** - Request integrity verification
3. **Timestamp Validation** - Replay protection (5 min window)
4. **Nonce** - Request uniqueness
5. **Secret Redaction** - Auto-redacts API keys, passwords, tokens from error messages
6. **Circuit Breaker** - Prevents cascading failures (5 failures → 60s cooldown)

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `BUG_SERVER_URL` | Yes | Bug server URL (e.g., `http://130.185.123.153:3100`) |
| `BUG_SERVER_TOKEN` | Yes | Bearer auth token |
| `BUG_SERVER_HMAC_SECRET` | No | HMAC signing secret (recommended) |
| `BUG_SERVER_ENABLED` | No | Set to `1` to enable (default: `0`) |

### Error Types

- `crawler` - DNS/MCP/resource crawler errors
- `indexer` - OpenSearch indexing errors
- `search` - Query/search API errors
- `infra` - Infrastructure (DB, Redis, NATS) errors
- `timeout` - Timeout errors
- `internal` - Unexpected errors
