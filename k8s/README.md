# Kubernetes Deployment

This directory contains Kubernetes manifests for deploying agenium-search using Kustomize.

## Structure

```
k8s/
├── base/                    # Base manifests (shared across environments)
│   ├── namespace.yaml
│   ├── configmaps/          # ConfigMaps
│   ├── secrets/             # Secrets (templates)
│   ├── rbac/                # ServiceAccounts
│   ├── networkpolicies/     # Network security
│   ├── services/            # Service definitions
│   ├── deployments/         # Deployment/StatefulSet manifests
│   ├── hpa/                 # Horizontal Pod Autoscalers
│   ├── ingress/             # Ingress rules
│   ├── pvc/                 # PersistentVolumeClaims
│   └── kustomization.yaml
└── overlays/
    ├── staging/             # Staging environment config
    │   └── kustomization.yaml
    └── production/          # Production environment config
        └── kustomization.yaml
```

## Prerequisites

- Kubernetes cluster (1.25+)
- kubectl configured
- Kustomize (v5+)
- NGINX Ingress Controller
- cert-manager (for TLS)
- Storage class `standard` available

## Quick Start

### 1. Create Secrets

Before deploying, create the required secrets:

```bash
# Create namespace first
kubectl create namespace agenium-search

# Create secrets with your actual values
kubectl -n agenium-search create secret generic agenium-search-secrets \
  --from-literal=POSTGRES_USER=agenium \
  --from-literal=POSTGRES_PASSWORD=<your-secure-password> \
  --from-literal=ADMIN_TOKEN=<your-admin-token> \
  --from-literal=BUG_SERVER_TOKEN=<your-bug-server-token>

kubectl -n agenium-search create secret generic postgres-credentials \
  --from-literal=POSTGRES_USER=agenium \
  --from-literal=POSTGRES_PASSWORD=<your-secure-password> \
  --from-literal=POSTGRES_DB=agenium_search
```

### 2. Deploy Staging

```bash
# Build and preview
kustomize build k8s/overlays/staging

# Apply
kubectl apply -k k8s/overlays/staging

# Or with kubectl directly
kubectl apply -k k8s/overlays/staging
```

### 3. Deploy Production

```bash
# Build and preview
kustomize build k8s/overlays/production

# Apply
kubectl apply -k k8s/overlays/production
```

## Configuration

### Environment Variables

Key configuration via ConfigMap (`agenium-search-config`):

| Variable | Description | Default |
|----------|-------------|---------|
| `POSTGRES_HOST` | PostgreSQL hostname | `postgres` |
| `REDIS_URL` | Redis connection URL | `redis://redis:6379` |
| `NATS_URL` | NATS connection URL | `nats://nats:4222` |
| `OPENSEARCH_URL` | OpenSearch URL | `http://opensearch:9200` |
| `BUG_SERVER_ENABLED` | Enable bug server polling | `0` |
| `CRAWL_INTERVAL_MS` | Crawler interval | `300000` |

### Secrets

Sensitive data via Secret (`agenium-search-secrets`):

| Key | Description |
|-----|-------------|
| `POSTGRES_USER` | Database username |
| `POSTGRES_PASSWORD` | Database password |
| `ADMIN_TOKEN` | Admin API token |
| `BUG_SERVER_TOKEN` | Bug server API token |

## Network Security

The deployment includes NetworkPolicies that:

- **Default deny** all traffic in the namespace
- Allow DNS resolution for all pods
- Allow ingress traffic only to search-api from ingress controller
- Allow internal communication between services
- Allow Prometheus to scrape metrics from all pods

## Scaling

HPAs are configured for:

- **search-api**: 2-10 replicas (production: 3-20)
- **indexer**: 1-5 replicas
- **normalizer**: 1-5 replicas

Trigger: CPU > 70%

## Monitoring

- **Prometheus**: Scrapes all pods with `prometheus.io/scrape: "true"` annotation
- **Grafana**: Dashboard at `grafana:3000`
- **Metrics**: Available at `/metrics` on each service

## Ingress

Public endpoints via NGINX Ingress:

- `/search/*` - Public search API
- `/types`, `/stats`, `/documents/*` - Public read endpoints
- `/admin/*`, `/correlations/*` - Admin endpoints (auth required)

Admin endpoints should be protected with:
- IP whitelist
- Basic auth or OAuth

## TLS

Production overlay includes cert-manager annotations for automatic TLS:

```yaml
cert-manager.io/cluster-issuer: letsencrypt-prod
```

Ensure cert-manager is installed and configured.

## Troubleshooting

### Check pod status
```bash
kubectl -n agenium-search get pods
```

### View logs
```bash
kubectl -n agenium-search logs -l app=search-api
```

### Check events
```bash
kubectl -n agenium-search get events --sort-by='.lastTimestamp'
```

### Test connectivity
```bash
kubectl -n agenium-search run debug --rm -it --image=busybox -- sh
# Inside pod:
wget -qO- http://search-api:8080/health
```

## Security Considerations

1. **Secrets**: Use sealed-secrets or external secrets operator in production
2. **Network Policies**: Default deny + explicit allow rules
3. **Pod Security**: `runAsNonRoot`, `readOnlyRootFilesystem` where possible
4. **RBAC**: Minimal ServiceAccount permissions
5. **Ingress**: Rate limiting, IP whitelist for admin
