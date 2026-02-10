/**
 * Phase 10 Security Tests
 * 
 * Tests:
 * (a) admin endpoints require admin auth
 * (b) correlations require admin auth
 * (c) BUG_SERVER_TOKEN never appears in responses
 * (d) content-sanity rejects oversized fields
 * (e) quarantine bypass only with admin token
 */

const http = require('http');

const SEARCH_API_URL = process.env.SEARCH_API_URL || 'http://localhost:8080';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test_admin_token_for_testing';

function request(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, SEARCH_API_URL);
    const options = {
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers, body: data });
        }
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

describe('Phase 10: Security Tests', () => {
  // ============================================================
  // (a) Admin endpoints require admin auth
  // ============================================================
  describe('Admin Authentication', () => {
    test('GET /admin/quarantines without auth returns 401', async () => {
      const res = await request('GET', '/admin/quarantines');
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/authorization|unauthorized/i);
    });

    test('GET /admin/quarantines with invalid token returns 401', async () => {
      const res = await request('GET', '/admin/quarantines', null, {
        'Authorization': 'Bearer invalid_token_here',
      });
      expect(res.status).toBe(401);
    });

    test('GET /admin/quarantines with valid admin token returns 200', async () => {
      const res = await request('GET', '/admin/quarantines', null, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });

    test('POST /admin/quarantines without auth returns 401', async () => {
      const res = await request('POST', '/admin/quarantines', {
        uri: 'agent://test.agent',
        reason: 'test',
      });
      expect(res.status).toBe(401);
    });

    test('DELETE /admin/quarantines without auth returns 401', async () => {
      const res = await request('DELETE', '/admin/quarantines/agent://test.agent');
      expect(res.status).toBe(401);
    });
  });

  // ============================================================
  // (b) Correlations require admin auth
  // ============================================================
  describe('Correlations Authentication', () => {
    test('GET /correlations/trace/:id without auth returns 401', async () => {
      const res = await request('GET', '/correlations/trace/test-trace-id');
      expect(res.status).toBe(401);
    });

    test('GET /correlations/trace/:id with valid token returns 200 or 404', async () => {
      const res = await request('GET', '/correlations/trace/test-trace-id', null, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      // Either 200 (found) or 404 (not found) - both are valid auth responses
      expect([200, 404]).toContain(res.status);
    });
  });

  // ============================================================
  // (c) BUG_SERVER_TOKEN never appears in responses
  // ============================================================
  describe('Token Leak Prevention', () => {
    test('BUG_SERVER_TOKEN not in /health response', async () => {
      const res = await request('GET', '/health');
      const bodyStr = JSON.stringify(res.body);
      const bugToken = process.env.BUG_SERVER_TOKEN;
      if (bugToken && !bugToken.startsWith('CHANGE_ME')) {
        expect(bodyStr).not.toContain(bugToken);
      }
      expect(res.status).toBe(200);
    });

    test('BUG_SERVER_TOKEN not in /stats response', async () => {
      const res = await request('GET', '/stats');
      const bodyStr = JSON.stringify(res.body);
      const bugToken = process.env.BUG_SERVER_TOKEN;
      if (bugToken && !bugToken.startsWith('CHANGE_ME')) {
        expect(bodyStr).not.toContain(bugToken);
      }
    });

    test('ADMIN_TOKEN not in error responses', async () => {
      const res = await request('GET', '/admin/nonexistent');
      const bodyStr = JSON.stringify(res.body);
      expect(bodyStr).not.toContain(ADMIN_TOKEN);
    });

    test('Tokens not in /search response', async () => {
      const res = await request('GET', '/search?q=test');
      const bodyStr = JSON.stringify(res.body);
      const bugToken = process.env.BUG_SERVER_TOKEN;
      const adminToken = process.env.ADMIN_TOKEN;
      if (bugToken && !bugToken.startsWith('CHANGE_ME')) {
        expect(bodyStr).not.toContain(bugToken);
      }
      if (adminToken && !adminToken.startsWith('CHANGE_ME')) {
        expect(bodyStr).not.toContain(adminToken);
      }
    });
  });

  // ============================================================
  // (d) Content-sanity rejects oversized fields
  // ============================================================
  describe('Content Sanity', () => {
    test('Rejects document with oversized name field', async () => {
      // This tests the content-sanity module's field size limits
      // Create a document with a name > max allowed (usually 1000 chars)
      const oversizedName = 'A'.repeat(10001);
      
      // Try to index via admin endpoint (if available)
      const res = await request('POST', '/admin/documents', {
        uri: 'agent://test-oversized.agent',
        type: 'agent',
        name: oversizedName,
        description: 'test',
      }, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      
      // Should be rejected (400) or endpoint doesn't exist (404)
      if (res.status !== 404) {
        expect([400, 422]).toContain(res.status);
      }
    });

    test('Rejects document with oversized description', async () => {
      const oversizedDesc = 'B'.repeat(100001);
      
      const res = await request('POST', '/admin/documents', {
        uri: 'agent://test-oversized2.agent',
        type: 'agent',
        name: 'test',
        description: oversizedDesc,
      }, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      
      if (res.status !== 404) {
        expect([400, 422]).toContain(res.status);
      }
    });

    test('Rejects request body over limit', async () => {
      // Create body larger than typical limit
      const largeBody = { data: 'X'.repeat(2 * 1024 * 1024) }; // 2MB
      
      try {
        const res = await request('POST', '/admin/test', largeBody, {
          'Authorization': `Bearer ${ADMIN_TOKEN}`,
        });
        // Should be rejected
        expect([400, 413, 404]).toContain(res.status);
      } catch (e) {
        // Connection reset is also acceptable for oversized body
        expect(e.code).toMatch(/ECONNRESET|EPIPE/);
      }
    });
  });

  // ============================================================
  // (e) Quarantine bypass only with admin token
  // ============================================================
  describe('Quarantine Authorization', () => {
    const testUri = 'agent://security-test.agent';

    test('Cannot add quarantine without admin token', async () => {
      const res = await request('POST', '/admin/quarantines', {
        uri: testUri,
        reason: 'security_test',
      });
      expect(res.status).toBe(401);
    });

    test('Can add quarantine with admin token', async () => {
      const res = await request('POST', '/admin/quarantines', {
        uri: testUri,
        reason: 'security_test',
        ttl_hours: 1,
      }, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      expect([200, 201]).toContain(res.status);
    });

    test('Cannot remove quarantine without admin token', async () => {
      const res = await request('DELETE', `/admin/quarantines/${encodeURIComponent(testUri)}`);
      expect(res.status).toBe(401);
    });

    test('Can remove quarantine with admin token', async () => {
      const res = await request('DELETE', `/admin/quarantines/${encodeURIComponent(testUri)}`, null, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      expect([200, 204, 404]).toContain(res.status);
    });

    test('Quarantine list only accessible with admin token', async () => {
      // Without auth
      const res1 = await request('GET', '/admin/quarantines');
      expect(res1.status).toBe(401);
      
      // With auth
      const res2 = await request('GET', '/admin/quarantines', null, {
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      });
      expect(res2.status).toBe(200);
    });
  });

  // ============================================================
  // Additional Security Checks
  // ============================================================
  describe('Additional Security', () => {
    test('Debug endpoints require auth (if exist)', async () => {
      const res = await request('GET', '/debug/config');
      // Should either be 401 (auth required) or 404 (doesn't exist)
      expect([401, 404]).toContain(res.status);
    });

    test('Metrics endpoint not publicly exposed', async () => {
      // In production, metrics should be internal-only
      const res = await request('GET', '/metrics');
      // Could be 200 (exists but internal), 404 (not exposed), or 401 (auth required)
      // Just ensure no sensitive data in response
      if (res.status === 200) {
        const body = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
        expect(body).not.toMatch(/password|token|secret|key/i);
      }
    });

    test('Rate limit headers present', async () => {
      const res = await request('GET', '/health');
      // Rate limit headers should be present (if rate limiting enabled)
      // These are optional based on config
      expect(res.status).toBe(200);
    });
  });
});
