/**
 * Authentication & Authorization Middleware
 * 
 * Supports:
 * - Bearer token (ADMIN_TOKEN)
 * - JWT with role claims (role=admin)
 * - Multiple JWT keys (kid for rotation)
 */

const crypto = require('crypto');

// JWT key cache (supports rotation via kid)
let jwtKeys = null;

// Audit log buffer
const auditLog = [];
const MAX_AUDIT_ENTRIES = 10000;

/**
 * Load JWT keys from environment
 * Format: JSON array of {kid, alg, publicKey (base64)}
 */
function loadJwtKeys() {
  if (jwtKeys) return jwtKeys;
  
  const keysJson = process.env.JWT_KEYS;
  if (!keysJson || keysJson.startsWith('CHANGE_ME')) {
    console.warn('[auth] JWT_KEYS not configured, JWT auth disabled');
    return null;
  }
  
  try {
    jwtKeys = JSON.parse(keysJson);
    console.log(`[auth] Loaded ${jwtKeys.length} JWT key(s)`);
    return jwtKeys;
  } catch (e) {
    console.error('[auth] Failed to parse JWT_KEYS:', e.message);
    return null;
  }
}

/**
 * Verify JWT token
 */
function verifyJwt(token) {
  const keys = loadJwtKeys();
  if (!keys) return null;
  
  try {
    const [headerB64, payloadB64, signatureB64] = token.split('.');
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString());
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    
    // Find key by kid
    const key = keys.find(k => k.kid === header.kid) || keys[0];
    if (!key) return null;
    
    // Verify signature (simplified - use jsonwebtoken in production)
    const publicKey = Buffer.from(key.publicKey, 'base64').toString();
    const verify = crypto.createVerify(key.alg === 'RS256' ? 'RSA-SHA256' : 'SHA256');
    verify.update(`${headerB64}.${payloadB64}`);
    
    if (!verify.verify(publicKey, signatureB64, 'base64url')) {
      return null;
    }
    
    // Check expiry
    if (payload.exp && payload.exp < Date.now() / 1000) {
      return null;
    }
    
    return payload;
  } catch (e) {
    console.error('[auth] JWT verification failed:', e.message);
    return null;
  }
}

/**
 * Log admin action for audit
 */
function logAdminAction(req, action, details = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    action,
    method: req.method,
    path: req.path,
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.get('user-agent'),
    authMethod: req.authMethod || 'unknown',
    userId: req.userId || 'anonymous',
    details,
  };
  
  auditLog.push(entry);
  
  // Trim if too large
  if (auditLog.length > MAX_AUDIT_ENTRIES) {
    auditLog.splice(0, auditLog.length - MAX_AUDIT_ENTRIES);
  }
  
  // Also log to console for external aggregation
  console.log('[audit]', JSON.stringify(entry));
}

/**
 * Get audit log entries
 */
function getAuditLog(limit = 100, offset = 0) {
  return auditLog.slice(-limit - offset, -offset || undefined).reverse();
}

/**
 * Admin authentication middleware
 * Requires either:
 * - Bearer token matching ADMIN_TOKEN
 * - JWT with role=admin claim
 */
function requireAdmin(req, res, next) {
  const authHeader = req.get('authorization');
  
  if (!authHeader) {
    logAdminAction(req, 'auth_failed', { reason: 'no_auth_header' });
    return res.status(401).json({ error: 'Authorization required' });
  }
  
  const [scheme, token] = authHeader.split(' ');
  
  if (scheme.toLowerCase() !== 'bearer' || !token) {
    logAdminAction(req, 'auth_failed', { reason: 'invalid_scheme' });
    return res.status(401).json({ error: 'Bearer token required' });
  }
  
  // Check static admin token
  const adminToken = process.env.ADMIN_TOKEN;
  if (adminToken && !adminToken.startsWith('CHANGE_ME') && token === adminToken) {
    req.authMethod = 'admin_token';
    req.userId = 'admin';
    req.role = 'admin';
    return next();
  }
  
  // Check JWT
  const payload = verifyJwt(token);
  if (payload) {
    if (payload.role !== 'admin') {
      logAdminAction(req, 'auth_failed', { reason: 'insufficient_role', role: payload.role });
      return res.status(403).json({ error: 'Admin role required' });
    }
    
    req.authMethod = 'jwt';
    req.userId = payload.sub || payload.user_id || 'jwt_user';
    req.role = payload.role;
    return next();
  }
  
  logAdminAction(req, 'auth_failed', { reason: 'invalid_token' });
  return res.status(401).json({ error: 'Invalid token' });
}

/**
 * Admin rate limiter (stricter than public endpoints)
 */
function adminRateLimiter() {
  const rateLimit = require('express-rate-limit');
  
  return rateLimit({
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 60000,
    max: parseInt(process.env.ADMIN_RATE_LIMIT_MAX) || 10,
    message: { error: 'Admin rate limit exceeded' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.ip || req.connection?.remoteAddress || 'unknown',
    handler: (req, res) => {
      logAdminAction(req, 'rate_limited', {});
      res.status(429).json({ error: 'Admin rate limit exceeded' });
    },
  });
}

/**
 * Audit logging middleware for admin routes
 */
function auditMiddleware(action) {
  return (req, res, next) => {
    // Log at end of request
    res.on('finish', () => {
      logAdminAction(req, action, {
        statusCode: res.statusCode,
        body: req.body ? Object.keys(req.body) : undefined,
      });
    });
    next();
  };
}

/**
 * Middleware to ensure BUG_SERVER_TOKEN never leaks in responses
 */
function sanitizeResponse(req, res, next) {
  const originalJson = res.json.bind(res);
  
  res.json = (body) => {
    // Deep sanitize any potential token leaks
    const sanitized = JSON.parse(JSON.stringify(body, (key, value) => {
      if (typeof value === 'string') {
        const bugToken = process.env.BUG_SERVER_TOKEN;
        if (bugToken && value.includes(bugToken)) {
          return '[REDACTED]';
        }
        const adminToken = process.env.ADMIN_TOKEN;
        if (adminToken && value.includes(adminToken)) {
          return '[REDACTED]';
        }
      }
      return value;
    }));
    
    return originalJson(sanitized);
  };
  
  next();
}

module.exports = {
  requireAdmin,
  adminRateLimiter,
  auditMiddleware,
  logAdminAction,
  getAuditLog,
  sanitizeResponse,
  verifyJwt,
};
