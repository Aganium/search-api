#!/usr/bin/env bash
# k8s-validate.sh - Validate Kubernetes manifests with kustomize + kubeconform
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
K8S_DIR="$ROOT_DIR/k8s"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# K8s version for validation (match your target cluster)
K8S_VERSION="${K8S_VERSION:-1.28.0}"

echo "=========================================="
echo " Agenium-Search K8s Manifest Validation"
echo "=========================================="
echo ""

# Check dependencies
check_deps() {
    local missing=()
    
    if ! command -v kustomize &> /dev/null; then
        missing+=("kustomize")
    fi
    
    if ! command -v kubeconform &> /dev/null; then
        missing+=("kubeconform")
    fi
    
    if [ ${#missing[@]} -ne 0 ]; then
        echo -e "${YELLOW}Installing missing dependencies: ${missing[*]}${NC}"
        
        for dep in "${missing[@]}"; do
            case $dep in
                kustomize)
                    echo "Installing kustomize..."
                    curl -s "https://raw.githubusercontent.com/kubernetes-sigs/kustomize/master/hack/install_kustomize.sh" | bash
                    sudo mv kustomize /usr/local/bin/
                    ;;
                kubeconform)
                    echo "Installing kubeconform..."
                    KUBECONFORM_VERSION="v0.6.4"
                    curl -sLO "https://github.com/yannh/kubeconform/releases/download/${KUBECONFORM_VERSION}/kubeconform-linux-amd64.tar.gz"
                    tar xzf kubeconform-linux-amd64.tar.gz
                    sudo mv kubeconform /usr/local/bin/
                    rm -f kubeconform-linux-amd64.tar.gz
                    ;;
            esac
        done
    fi
    
    echo -e "${GREEN}✓ All dependencies installed${NC}"
    echo ""
}

# Validate kustomize can build
validate_kustomize() {
    local overlay="$1"
    local output_file="$2"
    
    echo "Building $overlay with kustomize..."
    
    if kustomize build "$overlay" > "$output_file" 2>&1; then
        local resource_count=$(grep -c "^kind:" "$output_file" || echo 0)
        echo -e "${GREEN}✓ Kustomize build succeeded: $resource_count resources${NC}"
        return 0
    else
        echo -e "${RED}✗ Kustomize build failed for $overlay${NC}"
        cat "$output_file"
        return 1
    fi
}

# Validate with kubeconform
validate_kubeconform() {
    local manifest_file="$1"
    local label="$2"
    
    echo "Validating $label with kubeconform (K8s v${K8S_VERSION})..."
    
    local result
    if result=$(kubeconform \
        -kubernetes-version "$K8S_VERSION" \
        -strict \
        -summary \
        -output text \
        "$manifest_file" 2>&1); then
        echo -e "${GREEN}✓ Kubeconform validation passed${NC}"
        echo "$result"
        return 0
    else
        echo -e "${RED}✗ Kubeconform validation failed${NC}"
        echo "$result"
        return 1
    fi
}

# Count resources by kind
count_resources() {
    local manifest_file="$1"
    echo ""
    echo "Resource summary:"
    grep "^kind:" "$manifest_file" | sort | uniq -c | sort -rn
}

# Main validation
main() {
    check_deps
    
    local errors=0
    local tmp_dir=$(mktemp -d)
    trap "rm -rf $tmp_dir" EXIT
    
    # Validate base
    echo "=========================================="
    echo " Validating: base"
    echo "=========================================="
    local base_output="$tmp_dir/base.yaml"
    if validate_kustomize "$K8S_DIR/base" "$base_output"; then
        validate_kubeconform "$base_output" "base" || ((errors++))
        count_resources "$base_output"
    else
        ((errors++))
    fi
    echo ""
    
    # Validate staging overlay
    echo "=========================================="
    echo " Validating: overlays/staging"
    echo "=========================================="
    local staging_output="$tmp_dir/staging.yaml"
    if validate_kustomize "$K8S_DIR/overlays/staging" "$staging_output"; then
        validate_kubeconform "$staging_output" "staging" || ((errors++))
        count_resources "$staging_output"
    else
        ((errors++))
    fi
    echo ""
    
    # Validate production overlay
    echo "=========================================="
    echo " Validating: overlays/production"
    echo "=========================================="
    local prod_output="$tmp_dir/production.yaml"
    if validate_kustomize "$K8S_DIR/overlays/production" "$prod_output"; then
        validate_kubeconform "$prod_output" "production" || ((errors++))
        count_resources "$prod_output"
    else
        ((errors++))
    fi
    echo ""
    
    # Final summary
    echo "=========================================="
    echo " Validation Summary"
    echo "=========================================="
    if [ $errors -eq 0 ]; then
        echo -e "${GREEN}✓ All validations passed!${NC}"
        exit 0
    else
        echo -e "${RED}✗ $errors validation(s) failed${NC}"
        exit 1
    fi
}

main "$@"
