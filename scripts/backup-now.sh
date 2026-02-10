#!/usr/bin/env bash
# backup-now.sh - Trigger immediate backup jobs
set -euo pipefail

NAMESPACE="${NAMESPACE:-agenium-search}"

echo "=== Triggering Immediate Backups ==="
echo "Namespace: $NAMESPACE"
echo ""

# Function to trigger a CronJob
trigger_job() {
    local cronjob=$1
    local job_name="${cronjob}-manual-$(date +%s)"
    
    echo "Triggering $cronjob..."
    
    if kubectl -n "$NAMESPACE" get cronjob "$cronjob" &>/dev/null; then
        kubectl -n "$NAMESPACE" create job "$job_name" --from=cronjob/"$cronjob"
        echo "  Created job: $job_name"
        
        # Wait for completion (timeout 10 minutes)
        echo "  Waiting for completion..."
        if kubectl -n "$NAMESPACE" wait --for=condition=complete job/"$job_name" --timeout=600s 2>/dev/null; then
            echo "  ✓ $cronjob completed successfully"
        else
            echo "  ⚠ $cronjob may still be running or failed"
            kubectl -n "$NAMESPACE" logs job/"$job_name" --tail=20 || true
        fi
    else
        echo "  ⚠ CronJob $cronjob not found"
    fi
    echo ""
}

# Trigger PostgreSQL backup
trigger_job "postgres-backup"

# Trigger OpenSearch backup
trigger_job "opensearch-backup"

echo "=== Backup Status ==="
kubectl -n "$NAMESPACE" get jobs -l app.kubernetes.io/part-of=agenium-search --sort-by=.metadata.creationTimestamp | tail -5

echo ""
echo "=== Backup Complete ==="
