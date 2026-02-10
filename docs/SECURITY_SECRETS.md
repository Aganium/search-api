# Security: Secrets Management

## Secret Inventory

| Secret | Location | Rotation Period | Owner |
|--------|----------|-----------------|-------|
| `POSTGRES_PASSWORD` | K8s Secret | 90 days | DBA Team |
| `ADMIN_TOKEN` | K8s Secret | 90 days | Platform Team |
| `BUG_SERVER_TOKEN` | K8s Secret | 90 days | Platform Team |
| `JWT_KEYS` | K8s Secret / Vault | 180 days | Security Team |
| `BACKUP_ACCESS_KEY` | K8s Secret | 90 days | Platform Team |
| `BACKUP_SECRET_KEY` | K8s Secret | 90 days | Platform Team |
| `GRAFANA_ADMIN_PASSWORD` | K8s Secret | 90 days | Platform Team |

## Secret Generation

### ADMIN_TOKEN
```bash
# Generate 64-character hex token
openssl rand -hex 32
```

### BUG_SERVER_TOKEN
```bash
# Generate API token
openssl rand -hex 32
```

### POSTGRES_PASSWORD
```bash
# Generate strong password (min 24 chars)
openssl rand -base64 32 | tr -d '=/+'
```

### JWT_KEYS (RS256)
```bash
# Generate key pair
openssl genrsa -out jwt-private.pem 2048
openssl rsa -in jwt-private.pem -pubout -out jwt-public.pem

# Format for JWT_KEYS env var (JSON array)
cat <<EOF
[{
  "kid": "key-$(date +%Y%m%d)",
  "alg": "RS256",
  "privateKey": "$(cat jwt-private.pem | base64 -w0)",
  "publicKey": "$(cat jwt-public.pem | base64 -w0)"
}]
EOF
```

## Rotation Procedures

### 1. ADMIN_TOKEN Rotation

```bash
# 1. Generate new token
NEW_TOKEN=$(openssl rand -hex 32)

# 2. Update K8s secret
kubectl -n agenium-search patch secret agenium-search-secrets \
  -p "{\"stringData\":{\"ADMIN_TOKEN\":\"$NEW_TOKEN\"}}"

# 3. Rolling restart to pick up new token
kubectl -n agenium-search rollout restart deployment search-api

# 4. Update dependent systems with new token
# 5. Verify admin endpoints work
curl -H "Authorization: Bearer $NEW_TOKEN" http://search-api:8080/admin/quarantines
```

### 2. POSTGRES_PASSWORD Rotation

```bash
# 1. Generate new password
NEW_PASS=$(openssl rand -base64 32 | tr -d '=/+')

# 2. Update Postgres user password
kubectl -n agenium-search exec -it postgres-0 -- psql -U postgres -c \
  "ALTER USER agenium PASSWORD '$NEW_PASS';"

# 3. Update K8s secret
kubectl -n agenium-search patch secret postgres-credentials \
  -p "{\"stringData\":{\"POSTGRES_PASSWORD\":\"$NEW_PASS\"}}"

# 4. Rolling restart all services
kubectl -n agenium-search rollout restart deployment --all

# 5. Verify connectivity
kubectl -n agenium-search exec deploy/search-api -- pg_isready -h postgres
```

### 3. JWT_KEYS Rotation (Graceful)

```bash
# 1. Generate new key pair with new kid
openssl genrsa -out jwt-new-private.pem 2048
openssl rsa -in jwt-new-private.pem -pubout -out jwt-new-public.pem

# 2. Add new key to existing array (keep old key for validation)
# Edit JWT_KEYS to include both old and new keys

# 3. Update secret
kubectl -n agenium-search patch secret agenium-search-secrets \
  -p "{\"stringData\":{\"JWT_KEYS\":\"$NEW_JWT_KEYS_JSON\"}}"

# 4. Restart to load new keys
kubectl -n agenium-search rollout restart deployment search-api

# 5. Issue new tokens with new kid
# 6. After token expiry window (e.g., 7 days), remove old key
```

### 4. BUG_SERVER_TOKEN Rotation

```bash
# 1. Generate new token on bug-server side
# 2. Update agenium-search secret
kubectl -n agenium-search patch secret agenium-search-secrets \
  -p "{\"stringData\":{\"BUG_SERVER_TOKEN\":\"$NEW_TOKEN\"}}"

# 3. Restart signals-collector
kubectl -n agenium-search rollout restart deployment signals-collector

# 4. Verify bug polling works
kubectl -n agenium-search logs -l app=signals-collector --tail=20
```

## Kubernetes Secrets

### Using Sealed Secrets (Recommended)

```bash
# Install kubeseal
brew install kubeseal  # macOS
# or
wget https://github.com/bitnami-labs/sealed-secrets/releases/download/v0.24.0/kubeseal-0.24.0-linux-amd64.tar.gz

# Seal a secret
kubectl create secret generic my-secret --dry-run=client -o yaml \
  --from-literal=ADMIN_TOKEN=real-token-here | \
  kubeseal --format yaml > sealed-secret.yaml

# Apply sealed secret
kubectl apply -f sealed-secret.yaml
```

### Using External Secrets Operator

```yaml
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: agenium-search-secrets
  namespace: agenium-search
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: agenium-search-secrets
  data:
    - secretKey: ADMIN_TOKEN
      remoteRef:
        key: agenium-search/admin
        property: token
    - secretKey: BUG_SERVER_TOKEN
      remoteRef:
        key: agenium-search/bug-server
        property: token
```

## Never Do

❌ Commit real secrets to Git  
❌ Log secrets in application logs  
❌ Pass secrets as command-line arguments  
❌ Store secrets in ConfigMaps  
❌ Share secrets via Slack/email  
❌ Use the same secret across environments  

## Always Do

✅ Use K8s Secrets or external secret manager  
✅ Rotate secrets on schedule  
✅ Audit secret access  
✅ Use least-privilege access  
✅ Encrypt secrets at rest  
✅ Use separate secrets per environment  
