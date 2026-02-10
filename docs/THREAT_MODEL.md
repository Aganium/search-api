# Threat Model: agenium-search

## Overview

This document identifies threats to the agenium-search system and documents mitigations.

## Assets

| Asset | Sensitivity | Impact if Compromised |
|-------|-------------|----------------------|
| Search Index | Medium | Data exposure, service disruption |
| Agent Metadata | Medium | Privacy violation, trust manipulation |
| Admin Credentials | Critical | Full system compromise |
| Bug Reports | Medium | Sensitive error data exposure |
| Backup Data | High | Historical data exposure |

---

## Threat Categories

### 1. Index Poisoning

**Description:** Attacker injects malicious or misleading data into the search index.

**Attack Vectors:**
- Register malicious agent with false capabilities
- Exploit crawler to index malicious content
- MITM attack on DNS system communication

**Impact:** High - Users receive bad search results, potential malware distribution

**Mitigations:**
- ✅ Trust score verification (key_mismatch detection)
- ✅ Content sanity checks (suspicious patterns, size limits)
- ✅ Quarantine system for flagged agents
- ✅ Hard exclusion for trust_score < 0.2
- 🔲 Consider: signature verification for agent metadata

### 2. Agent Spoofing

**Description:** Attacker impersonates a legitimate agent to gain trust.

**Attack Vectors:**
- DNS poisoning to redirect agent:// URIs
- Steal agent private keys
- Register similar-named agents

**Impact:** High - Trust hijacking, credential theft

**Mitigations:**
- ✅ Key verification via DNS system
- ✅ key_mismatch flag for certificate issues
- ✅ Trust score considers key verification
- 🔲 Consider: agent ownership verification
- 🔲 Consider: certificate pinning for known agents

### 3. Search Spam

**Description:** Flood index with low-quality or promotional content.

**Attack Vectors:**
- Mass agent registration
- Keyword stuffing in descriptions
- Link farming in agent metadata

**Impact:** Medium - Degraded search quality, user frustration

**Mitigations:**
- ✅ Rate limiting on indexing
- ✅ Content sanity checks (max field lengths)
- ✅ Quality score in ranking
- ✅ Admin quarantine capability
- 🔲 Consider: spam classifier

### 4. Quarantine Abuse

**Description:** Attacker abuses quarantine system to block legitimate agents.

**Attack Vectors:**
- Mass false positive reports
- Automated quarantine flooding
- Admin credential compromise

**Impact:** High - Legitimate services blocked, denial of service

**Mitigations:**
- ✅ Admin authentication required for quarantine
- ✅ Rate limiting on admin endpoints (10 RPS)
- ✅ Audit logging for all admin actions
- ✅ Quarantine TTL (auto-expire)
- 🔲 Consider: quarantine review workflow
- 🔲 Consider: reputation system for reporters

### 5. Credential Theft

**Description:** Attacker obtains admin tokens or API keys.

**Attack Vectors:**
- Code repository leak
- Log file exposure
- Network interception
- Social engineering

**Impact:** Critical - Full admin access

**Mitigations:**
- ✅ Gitleaks CI to prevent secret commits
- ✅ Sealed Secrets for K8s
- ✅ Response sanitization (never leak tokens)
- ✅ JWT with kid for key rotation
- ✅ TLS required for all endpoints
- ✅ Secret rotation procedures documented

### 6. Denial of Service

**Description:** Overwhelm the service to prevent legitimate use.

**Attack Vectors:**
- HTTP flood on search endpoints
- Complex query attacks
- Resource exhaustion via large payloads

**Impact:** High - Service unavailable

**Mitigations:**
- ✅ Rate limiting (100 RPS public, 10 RPS admin)
- ✅ Body size limit (1MB public, 100KB admin)
- ✅ Query timeout limits
- ✅ HPA for auto-scaling
- ✅ PodDisruptionBudgets
- 🔲 Consider: WAF rules

### 7. Data Exfiltration

**Description:** Unauthorized bulk extraction of index data.

**Attack Vectors:**
- Unrestricted search with high limit
- API abuse to enumerate all documents
- Backup theft

**Impact:** Medium - Competitive intelligence, privacy violation

**Mitigations:**
- ✅ Search result limits (max 100 per page)
- ✅ Rate limiting prevents bulk extraction
- ✅ Backup encryption at rest
- ✅ NetworkPolicies limit egress
- 🔲 Consider: anomaly detection for bulk access

### 8. Supply Chain Attack

**Description:** Compromise via malicious dependency or build artifact.

**Attack Vectors:**
- npm package compromise
- Docker base image vulnerability
- CI/CD pipeline injection

**Impact:** Critical - Full code execution

**Mitigations:**
- ✅ Dependabot for dependency updates
- ✅ npm audit in CI
- ✅ Trivy container scanning
- ✅ SBOM generation (CycloneDX)
- ✅ Non-root containers
- 🔲 Consider: cosign image signing

---

## Trust Boundaries

```
┌─────────────────────────────────────────────────────────────┐
│                    INTERNET (Untrusted)                      │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│              Ingress (TLS, Rate Limit, WAF)                 │
│                     TRUST BOUNDARY 1                         │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                    search-api (Auth)                         │
│    Public endpoints: /search, /types, /stats                 │
│    Admin endpoints: /admin/*, /correlations/* (JWT/Token)    │
│                     TRUST BOUNDARY 2                         │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│              Internal Services (NetworkPolicy)               │
│    postgres, opensearch, redis, nats                         │
│                     TRUST BOUNDARY 3                         │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                   External APIs (Outbound)                   │
│    DNS System (185.204.169.26), Bug Server                   │
│                     TRUST BOUNDARY 4                         │
└─────────────────────────────────────────────────────────────┘
```

---

## Security Controls Summary

| Control | Status | Notes |
|---------|--------|-------|
| TLS Everywhere | ✅ | Ingress enforces HTTPS |
| HSTS | ✅ | 1 year, includeSubDomains |
| Rate Limiting | ✅ | 100 RPS public, 10 RPS admin |
| Body Size Limits | ✅ | 1MB public, 100KB admin |
| CORS Default Deny | ✅ | Allowlist only |
| JWT Authentication | ✅ | RS256, kid rotation |
| Admin Authorization | ✅ | role=admin required |
| Audit Logging | ✅ | All admin actions |
| Secret Management | ✅ | Sealed Secrets |
| Secret Scanning | ✅ | Gitleaks CI |
| Dependency Scanning | ✅ | npm audit, Trivy |
| SBOM | ✅ | CycloneDX |
| Network Policies | ✅ | Default deny |
| Non-root Containers | ✅ | runAsNonRoot: true |
| Read-only FS | 🔲 | Partial |
| Image Signing | 🔲 | Optional |
| WAF | 🔲 | Optional |

---

## Incident Response

See [docs/runbooks/INCIDENT-RESPONSE.md](runbooks/INCIDENT-RESPONSE.md)

## Security Contacts

| Role | Contact |
|------|---------|
| Security Team | @security-oncall |
| Platform Team | @platform-oncall |
| Report Vulnerabilities | security@agenium.example.com |
