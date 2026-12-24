#!/usr/bin/env bash
# Installs the CloudNativePG (CNPG) operator into one stage's cluster, from a
# pinned release manifest checked against its sha256.
#
#   scripts/install-cnpg.sh live   the per-app kind cluster (KUBE_CONTEXT in app.env)
#   scripts/install-cnpg.sh prod   the shared kind cluster, kind-${PROD_KIND_CLUSTER:-prod}
#   scripts/install-cnpg.sh        same as live
#
# `pnpm infra:up` runs `scripts/install-cnpg.sh live` between its two deploys
# (Mockforce defaults to `postgres: true` in infra/app.config.ts; the stack's
# `Cluster` needs the operator's CRD). `pnpm infra:prod` never runs it: install
# it on the shared cluster by hand first. Idempotent: when the operator is
# already running at the pinned version, nothing is downloaded or applied
# (set CNPG_FORCE=1 to re-apply). Every kubectl call names --context; the
# current kubectl context is never used. On prod the context must be exactly
# kind-<PROD_KIND_CLUSTER>, the same rule as infra/prod-cluster.ts, and
# anything else (kind-readaloud, kind-miniplan, ...) exits before anything is
# downloaded or applied.
set -euo pipefail

CNPG_VERSION=1.29.1
CNPG_MANIFEST_URL="https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v${CNPG_VERSION}/cnpg-${CNPG_VERSION}.yaml"
# sha256 of cnpg-${CNPG_VERSION}.yaml as published on the v${CNPG_VERSION} release.
CNPG_MANIFEST_SHA256=e0c5ff41bf5b01c0775bf225929b8423d543cd23e9742e4274fe7de8499cf93a
CNPG_NAMESPACE=cnpg-system
CNPG_DEPLOYMENT=cnpg-controller-manager
CNPG_CLUSTER_CRD=clusters.postgresql.cnpg.io

root=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck disable=SC1091
source "$root/scripts/app.env"

usage() {
  echo "usage: scripts/install-cnpg.sh [live|prod]" >&2
  exit 2
}

fail() {
  echo "install-cnpg: $*" >&2
  exit 1
}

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
      fail "Refusing live install into '${context}': that is the shared prod cluster's context. Use 'scripts/install-cnpg.sh prod'."
    ;;
  prod)
    context=$(env_value PROD_KUBE_CONTEXT "$prod_context")
    if [ "$context" != "$prod_context" ]; then
      echo "Refusing kube context '${context}' for shared prod kind cluster '${cluster}'." >&2
      echo "kind names that cluster's context '${prod_context}'. CNPG will not be installed into another app cluster such as kind-readaloud or kind-miniplan. Nothing was downloaded or applied." >&2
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

installed_image=$(kc -n "$CNPG_NAMESPACE" get "deployment/${CNPG_DEPLOYMENT}" \
  -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)
if [ "${CNPG_FORCE:-}" != 1 ] && [[ $installed_image == *":${CNPG_VERSION}"* ]] &&
  kc get "crd/${CNPG_CLUSTER_CRD}" >/dev/null 2>&1; then
  echo "CloudNativePG ${CNPG_VERSION} is already installed on ${context}; waiting for it to be available."
  kc -n "$CNPG_NAMESPACE" rollout status "deployment/${CNPG_DEPLOYMENT}" --timeout=300s
  exit 0
fi

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
manifest="$workdir/cnpg-${CNPG_VERSION}.yaml"

echo "CloudNativePG ${CNPG_VERSION} -> ${context} (${CNPG_NAMESPACE}/${CNPG_DEPLOYMENT})"
curl --silent --show-error --fail --location --max-time 120 --output "$manifest" "$CNPG_MANIFEST_URL"
echo "${CNPG_MANIFEST_SHA256}  ${manifest}" | sha256sum --check --quiet - ||
  fail "cnpg-${CNPG_VERSION}.yaml does not match the pinned sha256. Nothing was applied."

kc apply --server-side -f "$manifest"
kc wait --for=condition=Established "crd/${CNPG_CLUSTER_CRD}" --timeout=60s
kc -n "$CNPG_NAMESPACE" rollout status "deployment/${CNPG_DEPLOYMENT}" --timeout=300s

cat <<EOF_NEXT
CloudNativePG ${CNPG_VERSION} is running on ${context}.
Next (README "Postgres"): deploy (pnpm infra:up does it on live), then
  kubectl --context ${context} -n <namespace> get cluster postgres
EOF_NEXT
