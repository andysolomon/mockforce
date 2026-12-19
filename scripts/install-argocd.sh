#!/usr/bin/env bash
# Installs Argo CD into the `argocd` namespace of one stage's cluster.
#
#   scripts/install-argocd.sh live   the per-app kind cluster (KUBE_CONTEXT in app.env)
#   scripts/install-argocd.sh prod   the shared kind cluster, kind-${PROD_KIND_CLUSTER:-prod}
#
# Opt-in: `pnpm infra:up` and `pnpm infra:prod` never run this. Every kubectl
# call names --context; the current kubectl context is never used. On prod the
# context must be exactly kind-<PROD_KIND_CLUSTER>, the same rule as
# infra/prod-cluster.ts, and anything else exits before the first apply.
set -euo pipefail

ARGOCD_VERSION=v3.4.3
ARGOCD_MANIFEST="https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_VERSION}/manifests/install.yaml"
ARGOCD_NAMESPACE=argocd

root=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck disable=SC1091
source "$root/scripts/app.env"

usage() {
  echo "usage: scripts/install-argocd.sh live|prod" >&2
  exit 2
}

# An exported but empty variable is an error, as in infra/prod-cluster.ts.
env_value() {
  local key=$1 fallback=$2
  if [ "${!key+set}" = set ]; then
    local value=${!key}
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    if [ -z "$value" ]; then
      echo "${key} is set but empty." >&2
      exit 1
    fi
    if [[ $value =~ [[:space:]] ]]; then
      echo "${key} must be a single name." >&2
      exit 1
    fi
    printf '%s' "$value"
  else
    printf '%s' "$fallback"
  fi
}

[ $# -eq 1 ] || usage
stage=$1

case $stage in
  live)
    context=$KUBE_CONTEXT
    ;;
  prod)
    cluster=$(env_value PROD_KIND_CLUSTER prod)
    if ! [[ $cluster =~ ^[a-z0-9.-]+$ ]]; then
      echo "PROD_KIND_CLUSTER '${cluster}' is not a valid kind cluster name. kind accepts names matching /^[a-z0-9.-]+$/." >&2
      exit 1
    fi
    expected="kind-${cluster}"
    context=$(env_value PROD_KUBE_CONTEXT "$expected")
    if [ "$context" != "$expected" ]; then
      echo "Refusing kube context '${context}' for shared prod kind cluster '${cluster}'." >&2
      echo "kind names that cluster's context '${expected}'. Argo CD will not be installed into another app cluster such as kind-readaloud or kind-miniplan." >&2
      echo "Set PROD_KIND_CLUSTER to the shared cluster's --name and leave PROD_KUBE_CONTEXT unset, or set it to '${expected}'." >&2
      exit 1
    fi
    ;;
  *) usage ;;
esac

command -v kubectl >/dev/null 2>&1 || {
  echo "kubectl is not on PATH" >&2
  exit 1
}

if ! kubectl config get-contexts -o name | grep -qxF "$context"; then
  echo "Kube context '${context}' is not in your kubeconfig. This script does not create a cluster and will not use another context." >&2
  exit 1
fi

kc() {
  kubectl --context "$context" "$@"
}

echo "Installing Argo CD ${ARGOCD_VERSION} into ${context}/${ARGOCD_NAMESPACE}"

kc apply -f - <<EOF_NAMESPACE
apiVersion: v1
kind: Namespace
metadata:
  name: ${ARGOCD_NAMESPACE}
EOF_NAMESPACE

kc apply --server-side -n "$ARGOCD_NAMESPACE" -f "$ARGOCD_MANIFEST"

kc -n "$ARGOCD_NAMESPACE" wait --for=condition=Available deployment --all --timeout=300s
kc -n "$ARGOCD_NAMESPACE" rollout status statefulset/argocd-application-controller --timeout=300s

cat <<EOF_NEXT
Argo CD ${ARGOCD_VERSION} is running in ${context}/${ARGOCD_NAMESPACE}.
Next (README "Argo CD"), with deploy: 'argocd' in infra/app.config.ts:
  kubectl --context ${context} apply -f infra/argocd/${stage}-application.yaml
  kubectl --context ${context} -n ${ARGOCD_NAMESPACE} get application
EOF_NEXT
