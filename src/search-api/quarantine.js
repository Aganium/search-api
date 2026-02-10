/**
 * Quarantine Module
 * 
 * Handles:
 * - Quarantine enforcement
 * - Trust gating with auto-quarantine events
 * - Audit logging for quarantine actions
 */

import pg from 'pg';

// Quarantine reasons
export const QUARANTINE_REASONS = {
  TRUST_ZERO: 'trust_score_zero',
  KEY_MISMATCH: 'key_mismatch',
  ABUSE_DETECTED: 'abuse_detected',
  SPAM_CONTENT: 'spam_content',
  ADMIN_ACTION: 'admin_action',
};

/**
 * Check if an agent_uri is quarantined
 */
export async function isQuarantined(pool, agentUri) {
  const result = await pool.query(
    `SELECT id, reason, quarantined_at, expires_at 
     FROM quarantines 
     WHERE agent_uri = $1 AND lifted = false 
       AND (expires_at IS NULL OR expires_at > NOW())
     LIMIT 1`,
    [agentUri]
  );
  
  if (result.rows.length > 0) {
    return { quarantined: true, ...result.rows[0] };
  }
  
  return { quarantined: false };
}

/**
 * Get all active quarantine entries (for OpenSearch filter)
 */
export async function getActiveQuarantines(pool) {
  const result = await pool.query(
    `SELECT agent_uri, reason, quarantined_at 
     FROM quarantines 
     WHERE lifted = false 
       AND (expires_at IS NULL OR expires_at > NOW())`
  );
  
  return result.rows;
}

/**
 * Add a quarantine entry
 */
export async function addQuarantine(pool, { agentUri, docId, reason, details, quarantinedBy }) {
  const result = await pool.query(
    `INSERT INTO quarantines (agent_uri, doc_id, reason, details, quarantined_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (agent_uri) DO UPDATE 
       SET reason = EXCLUDED.reason, 
           details = EXCLUDED.details,
           quarantined_at = NOW(),
           lifted = false,
           lifted_at = NULL,
           lifted_by = NULL
     RETURNING id`,
    [agentUri, docId, reason, details, quarantinedBy]
  );
  
  // Log the action
  await logAuditEvent(pool, {
    action: 'admin.quarantine.added',
    actor: quarantinedBy,
    targetType: 'agent',
    targetId: agentUri,
    details: { reason, details, doc_id: docId },
  });
  
  return result.rows[0];
}

/**
 * Lift a quarantine entry
 */
export async function liftQuarantine(pool, { agentUri, liftedBy }) {
  const result = await pool.query(
    `UPDATE quarantines 
     SET lifted = true, lifted_at = NOW(), lifted_by = $2
     WHERE agent_uri = $1 AND lifted = false
     RETURNING id`,
    [agentUri, liftedBy]
  );
  
  if (result.rows.length > 0) {
    await logAuditEvent(pool, {
      action: 'admin.quarantine.lifted',
      actor: liftedBy,
      targetType: 'agent',
      targetId: agentUri,
      details: {},
    });
  }
  
  return result.rows[0];
}

/**
 * Auto-quarantine based on trust signals
 * Called by signals-collector when trust_score=0 or key_mismatch detected
 */
export async function autoQuarantineIfNeeded(pool, { agentUri, docId, trustScore, keyMismatch }) {
  let shouldQuarantine = false;
  let reason = null;
  let details = null;
  
  // Trust score = 0 => auto quarantine
  if (trustScore === 0 || trustScore === '0') {
    shouldQuarantine = true;
    reason = QUARANTINE_REASONS.TRUST_ZERO;
    details = 'Auto-quarantined: trust_score is 0';
  }
  
  // Key mismatch => auto quarantine
  if (keyMismatch === true) {
    shouldQuarantine = true;
    reason = QUARANTINE_REASONS.KEY_MISMATCH;
    details = 'Auto-quarantined: public key mismatch detected';
  }
  
  if (shouldQuarantine) {
    await addQuarantine(pool, {
      agentUri,
      docId,
      reason,
      details,
      quarantinedBy: 'system:auto_quarantine',
    });
    
    console.log(`[quarantine] Auto-quarantined ${agentUri}: ${reason}`);
    return { quarantined: true, reason };
  }
  
  return { quarantined: false };
}

/**
 * Log audit event
 */
export async function logAuditEvent(pool, { action, actor, targetType, targetId, details, ipAddress }) {
  await pool.query(
    `INSERT INTO audit_log (action, actor, target_type, target_id, details, ip_address)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [action, actor, targetType, targetId, details || {}, ipAddress]
  );
}

/**
 * Get audit log entries
 */
export async function getAuditLog(pool, { action, actor, limit = 50 }) {
  let query = 'SELECT * FROM audit_log WHERE 1=1';
  const params = [];
  
  if (action) {
    params.push(action);
    query += ` AND action = $${params.length}`;
  }
  
  if (actor) {
    params.push(actor);
    query += ` AND actor = $${params.length}`;
  }
  
  params.push(limit);
  query += ` ORDER BY created_at DESC LIMIT $${params.length}`;
  
  const result = await pool.query(query, params);
  return result.rows;
}

export default {
  QUARANTINE_REASONS,
  isQuarantined,
  getActiveQuarantines,
  addQuarantine,
  liftQuarantine,
  autoQuarantineIfNeeded,
  logAuditEvent,
  getAuditLog,
};
