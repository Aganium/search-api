/**
 * Bug Report Client for AGENIUM-SEARCH
 * Secure connection to central bug report server with:
 * - Bearer token authentication
 * - HMAC-SHA256 request signing
 * - Replay protection (timestamp + nonce)
 * - Automatic secret redaction
 * - Circuit breaker for fault tolerance
 */

import { createHmac, randomBytes } from 'node:crypto';

// ============================================================================
// Types
// ============================================================================

export type ErrorType = 'crawler' | 'indexer' | 'search' | 'infra' | 'timeout' | 'internal';

export interface ServiceBugReport {
  serviceName: string;
  serviceVersion: string;
  errorType: ErrorType;
  errorCode: string;
  errorMessage: string;
  stackTrace?: string;
  context?: Record<string, unknown>;
  environment?: {
    hostname: string;
    nodeVersion: string;
    platform: string;
  };
}

export interface BugClientConfig {
  serverUrl: string;
  authToken: string;
  hmacSecret?: string;  // Optional HMAC signing
  enabled: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerResetMs?: number;
}

interface IngestResponse {
  ok: boolean;
  reportId: string;
  fingerprint: string;
  isNew: boolean;
}

// ============================================================================
// Secret Redaction
// ============================================================================

const REDACT_PATTERNS = [
  /(?:api[_-]?key|token|secret|password|auth|bearer)[=:\s]["']?[\w\-\.]+/gi,
  /-----BEGIN[\w\s]+PRIVATE KEY-----[\s\S]*?-----END[\w\s]+PRIVATE KEY-----/g,
  /https?:\/\/[^:]+:[^@]+@/g,
  /(?:DATABASE_URL|REDIS_URL|POSTGRES_PASSWORD|JWT_SECRET|BUG_SERVER_TOKEN)[=]\S+/gi,
  /[a-f0-9]{32,}/gi,  // Long hex strings (potential tokens)
];

function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of REDACT_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

// ============================================================================
// Circuit Breaker
// ============================================================================

class CircuitBreaker {
  private failures = 0;
  private lastFailureTime = 0;
  private isOpen = false;

  constructor(
    private threshold: number = 5,
    private resetMs: number = 60000
  ) {}

  canExecute(): boolean {
    if (!this.isOpen) return true;
    
    // Check if reset period has passed
    if (Date.now() - this.lastFailureTime > this.resetMs) {
      this.reset();
      return true;
    }
    
    return false;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.isOpen = false;
  }

  recordFailure(): void {
    this.failures++;
    this.lastFailureTime = Date.now();
    
    if (this.failures >= this.threshold) {
      this.isOpen = true;
    }
  }

  reset(): void {
    this.failures = 0;
    this.isOpen = false;
  }

  getState(): { isOpen: boolean; failures: number } {
    return { isOpen: this.isOpen, failures: this.failures };
  }
}

// ============================================================================
// Bug Client
// ============================================================================

export class BugClient {
  private config: Required<BugClientConfig>;
  private circuitBreaker: CircuitBreaker;
  private pendingReports: ServiceBugReport[] = [];
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(config: BugClientConfig) {
    this.config = {
      serverUrl: config.serverUrl,
      authToken: config.authToken,
      hmacSecret: config.hmacSecret ?? config.authToken,  // Default: use auth token as HMAC secret
      enabled: config.enabled,
      timeoutMs: config.timeoutMs ?? 10000,
      maxRetries: config.maxRetries ?? 3,
      circuitBreakerThreshold: config.circuitBreakerThreshold ?? 5,
      circuitBreakerResetMs: config.circuitBreakerResetMs ?? 60000,
    };

    this.circuitBreaker = new CircuitBreaker(
      this.config.circuitBreakerThreshold,
      this.config.circuitBreakerResetMs
    );
  }

  /**
   * Report a bug (non-blocking, queued)
   */
  report(report: ServiceBugReport): void {
    if (!this.config.enabled) return;

    // Redact secrets from error message and stack trace
    const sanitized: ServiceBugReport = {
      ...report,
      errorMessage: redactSecrets(report.errorMessage),
      stackTrace: report.stackTrace ? redactSecrets(report.stackTrace) : undefined,
    };

    this.pendingReports.push(sanitized);

    // Debounce flush (batch reports within 1 second)
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 1000);
    }
  }

  /**
   * Report and wait for response (blocking)
   */
  async reportSync(report: ServiceBugReport): Promise<IngestResponse | null> {
    if (!this.config.enabled) return null;

    const sanitized: ServiceBugReport = {
      ...report,
      errorMessage: redactSecrets(report.errorMessage),
      stackTrace: report.stackTrace ? redactSecrets(report.stackTrace) : undefined,
    };

    return this.sendReport(sanitized);
  }

  /**
   * Flush pending reports
   */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const reports = this.pendingReports.splice(0);
    if (reports.length === 0) return;

    // Send each report (could batch in future)
    for (const report of reports) {
      await this.sendReport(report);
    }
  }

  /**
   * Send a single report to the server
   */
  private async sendReport(report: ServiceBugReport): Promise<IngestResponse | null> {
    if (!this.circuitBreaker.canExecute()) {
      console.warn('[BugClient] Circuit breaker open, skipping report');
      return null;
    }

    const payload = this.buildPayload(report);
    const signature = this.signPayload(payload);

    for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
      try {
        const response = await this.httpPost(payload, signature);
        this.circuitBreaker.recordSuccess();
        return response;
      } catch (error) {
        console.error(`[BugClient] Attempt ${attempt} failed:`, error);
        
        if (attempt === this.config.maxRetries) {
          this.circuitBreaker.recordFailure();
        }
      }
    }

    return null;
  }

  /**
   * Build the wire payload
   */
  private buildPayload(report: ServiceBugReport): Record<string, unknown> {
    const reportId = `search-${randomBytes(8).toString('hex')}`;
    const timestamp = Date.now();
    const nonce = randomBytes(16).toString('hex');

    return {
      // Standard bug report fields
      reportId,
      agentId: `agenium-search/${report.serviceName}`,
      agentVersion: report.serviceVersion,
      timestamp,
      uptime: process.uptime(),
      errorType: this.mapErrorType(report.errorType),
      errorCode: report.errorCode,
      errorMessage: report.errorMessage,
      stackTrace: report.stackTrace,
      
      // Extended fields
      environment: report.environment ?? {
        hostname: process.env.HOSTNAME ?? 'unknown',
        nodeVersion: process.version,
        platform: process.platform,
      },
      
      // Context as state
      state: report.context ? {
        ...report.context,
        serviceName: report.serviceName,
      } : undefined,
      
      // Security fields
      _nonce: nonce,
      _timestamp: timestamp,
    };
  }

  /**
   * Map service error types to standard types
   */
  private mapErrorType(type: ErrorType): string {
    const mapping: Record<ErrorType, string> = {
      crawler: 'transport',
      indexer: 'state',
      search: 'protocol',
      infra: 'internal',
      timeout: 'timeout',
      internal: 'internal',
    };
    return mapping[type] ?? 'internal';
  }

  /**
   * Sign the payload with HMAC-SHA256
   */
  private signPayload(payload: Record<string, unknown>): string {
    const body = JSON.stringify(payload);
    return createHmac('sha256', this.config.hmacSecret)
      .update(body)
      .digest('hex');
  }

  /**
   * HTTP POST with timeout
   */
  private async httpPost(payload: Record<string, unknown>, signature: string): Promise<IngestResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const body = JSON.stringify(payload);
      
      const response = await fetch(`${this.config.serverUrl}/ingest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.authToken}`,
          'X-Signature': signature,
          'X-Timestamp': String(payload._timestamp),
          'X-Nonce': String(payload._nonce),
        },
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }

      return await response.json() as IngestResponse;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Get client status
   */
  getStatus(): { enabled: boolean; circuitBreaker: { isOpen: boolean; failures: number }; pending: number } {
    return {
      enabled: this.config.enabled,
      circuitBreaker: this.circuitBreaker.getState(),
      pending: this.pendingReports.length,
    };
  }

  /**
   * Graceful shutdown
   */
  async shutdown(): Promise<void> {
    await this.flush();
  }
}

// ============================================================================
// Singleton Factory
// ============================================================================

let globalClient: BugClient | null = null;

export function initBugClient(config: BugClientConfig): BugClient {
  globalClient = new BugClient(config);
  return globalClient;
}

export function getBugClient(): BugClient | null {
  return globalClient;
}

/**
 * Convenience function for reporting errors
 */
export function reportBug(
  serviceName: string,
  error: Error | string,
  options: Partial<Omit<ServiceBugReport, 'serviceName' | 'errorMessage' | 'stackTrace'>> = {}
): void {
  const client = getBugClient();
  if (!client) return;

  const isError = error instanceof Error;
  
  client.report({
    serviceName,
    serviceVersion: process.env.npm_package_version ?? '0.0.0',
    errorType: options.errorType ?? 'internal',
    errorCode: options.errorCode ?? (isError ? error.name : 'UNKNOWN'),
    errorMessage: isError ? error.message : String(error),
    stackTrace: isError ? error.stack : undefined,
    context: options.context,
    environment: options.environment,
  });
}

// ============================================================================
// Default Export
// ============================================================================

export default BugClient;
