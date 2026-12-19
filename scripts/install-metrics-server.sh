#!/usr/bin/env bash
# Installs metrics-server (kubernetes-sigs/metrics-server) into one stage's
# cluster, from a pinned release manifest checked against its sha256. It backs
# `kubectl top` and gives an HPA its CPU and memory metrics.
#
#   scripts/install-metrics-server.sh live    run by `pnpm infra:up`; the per-app kind cluster (KUBE_CONTEXT in app.env)
#   scripts/install-metrics-server.sh prod    by hand, on the shared kind cluster, kind-${PROD_KIND_CLUSTER:-prod}
#   scripts/install-metrics-server.sh         same as live
#   scripts/install-metrics-server.sh --print-args CONTEXT
#                                             print the container args CONTEXT would get, one per line;
#                                             reads no kubeconfig, downloads and applies nothing
#
# kind's kubelets serve self-signed certificates, so a context named kind-*
# gets --kubelet-insecure-tls. Every other context keeps metrics-server
# verifying kubelet certificates.
#
# Every kubectl call names --context; the current kubectl context is never
# used. On prod the context must be exactly kind-<PROD_KIND_CLUSTER>, the same
# rule as infra/prod-cluster.ts, and anything else (kind-readaloud,
# kind-miniplan, ...) exits before anything is downloaded or applied.
set -euo pipefail

METRICS_SERVER_VERSION=v0.9.1
METRICS_SERVER_MANIFEST_URL="https://github.com/kubernetes-sigs/metrics-server/releases/download/${METRICS_SERVER_VERSION}/components.yaml"
# sha256 of components.yaml as published on the ${METRICS_SERVER_VERSION} release.
METRICS_SERVER_MANIFEST_SHA256=3c7f57cdbee0f57fb0259a150e8f6d6cb4f29d72d1aa5dce8803151dd6d4c2a1
METRICS_SERVER_NAMESPACE=kube-system
METRICS_SERVER_DEPLOYMENT=metrics-server
METRICS_SERVER_APISERVICE=v1beta1.metrics.k8s.io

root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: scripts/install-metrics-server.sh [live|prod]" >&2
  echo "       scripts/install-metrics-server.sh --print-args CONTEXT" >&2
  exit 2
}

fail() {
  echo "install-metrics-server: $*" >&2
  exit 1
}

# The container args for a context: the pinned manifest's own args, plus
# --kubelet-insecure-tls on kind only.
container_args() {
  local context=$1
  printf '%s\n' \
    --cert-dir=/tmp \
    --secure-port=10250 \
    --kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname \
    --kubelet-use-node-status-port \
    --metric-resolution=15s
  if [[ $context == kind-* ]]; then
    printf '%s\n' --kubelet-insecure-tls
  fi
}

if [ "${1:-}" = "--print-args" ]; then
  [ $# -eq 2 ] && [ -n "$2" ] || usage
  container_args "$2"
  exit 0
fi

# shellcheck disable=SC1091
source "$root/scripts/app.env"

# An exported but empty variable is an error, as in infra/prod-cluster.ts.
env_value() {
  local key=$1 fallback=$2
  if [ "${!key+set}" = set ]; then
    local value=${!key}
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    [ -n "$value" ] || fail "${key} is set but empty."
    [[ ! $value =~ [[:space:]] ]] || fail "${key} must be a single name."
    printf '%s' "$value"
  else
    printf '%s' "$fallback"
  fi
}

[ $# -le 1 ] || usage
stage=${1:-live}

cluster=$(env_value PROD_KIND_CLUSTER prod)
[[ $cluster =~ ^[a-z0-9.-]+$ ]] ||
  fail "PROD_KIND_CLUSTER '${cluster}' is not a valid kind cluster name. kind accepts names matching /^[a-z0-9.-]+$/."
prod_context="kind-${cluster}"

case $stage in
  live)
    context=$KUBE_CONTEXT
    [ "$context" != "$prod_context" ] ||
      fail "Refusing live install into '${context}': that is the shared prod cluster's context. Use 'scripts/install-metrics-server.sh prod'."
    ;;
  prod)
    context=$(env_value PROD_KUBE_CONTEXT "$prod_context")
    if [ "$context" != "$prod_context" ]; then
      echo "Refusing kube context '${context}' for shared prod kind cluster '${cluster}'." >&2
      echo "kind names that cluster's context '${prod_context}'. metrics-server will not be installed into another app cluster such as kind-readaloud or kind-miniplan. Nothing was downloaded or applied." >&2
      echo "Set PROD_KIND_CLUSTER to the shared cluster's --name and leave PROD_KUBE_CONTEXT unset, or set it to '${prod_context}'." >&2
      exit 1
    fi
    ;;
  *) usage ;;
esac

[[ $context =~ ^[^[:space:]]+$ ]] || fail "the kube context must be a single name."

command -v kubectl >/dev/null 2>&1 || fail "kubectl is not on PATH."
command -v curl >/dev/null 2>&1 || fail "curl is not on PATH."
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is not on PATH."

kubectl config get-contexts -o name 2>/dev/null | grep -Fxq -- "$context" ||
  fail "Kube context '${context}' is not in your kubeconfig. This script does not create a cluster and will not use another context."

kc() {
  kubectl --context "$context" "$@"
}

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
manifest="$workdir/components.yaml"
patched="$workdir/components.patched.yaml"

echo "metrics-server ${METRICS_SERVER_VERSION} -> ${context} (${METRICS_SERVER_NAMESPACE}/${METRICS_SERVER_DEPLOYMENT})"
curl --silent --show-error --fail --location --max-time 120 --output "$manifest" "$METRICS_SERVER_MANIFEST_URL"
echo "${METRICS_SERVER_MANIFEST_SHA256}  ${manifest}" | sha256sum --check --quiet - ||
  fail "components.yaml ${METRICS_SERVER_VERSION} does not match the pinned sha256. Nothing was applied."

# Replace the manifest's one container args list with container_args for this
# context, so a rerun applies the same spec and rolls nothing.
args_file="$workdir/args"
container_args "$context" >"$args_file"
awk -v args_file="$args_file" '
  $0 == "      - args:" {
    print
    while ((getline arg < args_file) > 0) print "        - " arg
    blocks++
    skipping = 1
    next
  }
  skipping && /^        - / { next }
  { skipping = 0; print }
  END { if (blocks != 1) exit 1 }
' "$manifest" >"$patched" ||
  fail "components.yaml ${METRICS_SERVER_VERSION} does not have exactly one container args list. Nothing was applied."
echo "container args: $(paste -sd' ' "$args_file")"

kc apply --server-side -f "$patched"
kc -n "$METRICS_SERVER_NAMESPACE" rollout status "deployment/${METRICS_SERVER_DEPLOYMENT}" --timeout=300s
kc -n "$METRICS_SERVER_NAMESPACE" wait --for=condition=Available "deployment/${METRICS_SERVER_DEPLOYMENT}" --timeout=60s
kc wait --for=condition=Available "apiservice/${METRICS_SERVER_APISERVICE}" --timeout=180s

cat <<EOF_NEXT
metrics-server ${METRICS_SERVER_VERSION} is serving ${METRICS_SERVER_APISERVICE} on ${context}.
The first sample takes about 15s; until then kubectl top reports <unknown> or "metrics not available yet".
  kubectl --context ${context} top nodes
  kubectl --context ${context} -n <namespace> top pods
EOF_NEXT
