#!/usr/bin/env bash
# Installs the Sealed Secrets controller (bitnami-labs/sealed-secrets) into
# one kind cluster, from a pinned release.
#
#   scripts/install-sealed-secrets.sh [--stage live|prod] [--context NAME]
#
# Stage `live` (the default) targets this app's cluster, KUBE_CONTEXT in
# scripts/app.env, or the cluster named with --context.
# Stage `prod` targets only kube context kind-${PROD_KIND_CLUSTER:-prod}, the
# rule infra/prod-cluster.ts enforces for the deploy. --context and
# PROD_KUBE_CONTEXT may restate that context; any other name (kind-readaloud,
# kind-miniplan, ...) is refused before anything is downloaded or applied.
#
# Every kubectl call passes --context. The current kubectl context is never used.
set -euo pipefail

VERSION=v0.41.2
MANIFEST_URL="https://github.com/bitnami-labs/sealed-secrets/releases/download/${VERSION}/controller.yaml"
# sha256 of controller.yaml as published on the ${VERSION} release.
MANIFEST_SHA256=5973b18ef77ae91e464bac62542a12c48844a08da69d80e45a8fc7f0d67fe205
NAMESPACE=kube-system
CONTROLLER=sealed-secrets-controller

root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: scripts/install-sealed-secrets.sh [--stage live|prod] [--context NAME]" >&2
  exit 2
}

fail() {
  echo "install-sealed-secrets: $*" >&2
  exit 1
}

stage=live
context=
while [ $# -gt 0 ]; do
  case $1 in
    --stage)
      [ $# -ge 2 ] || usage
      stage=$2
      shift 2
      ;;
    --context)
      [ $# -ge 2 ] || usage
      context=$2
      shift 2
      ;;
    -h | --help) usage ;;
    *) usage ;;
  esac
done

# An exported but empty value is an error, as in infra/prod-cluster.ts.
env_value() {
  local name=$1 value
  if [ -z "${!name+set}" ]; then
    return 0
  fi
  value=${!name}
  value=${value#"${value%%[![:space:]]*}"}
  value=${value%"${value##*[![:space:]]}"}
  [ -n "$value" ] || fail "${name} is set but empty."
  printf '%s' "$value"
}

case $stage in
  prod)
    cluster=$(env_value PROD_KIND_CLUSTER)
    cluster=${cluster:-prod}
    [[ $cluster =~ ^[a-z0-9.-]+$ ]] ||
      fail "PROD_KIND_CLUSTER '${cluster}' is not a valid kind cluster name. kind accepts names matching /^[a-z0-9.-]+$/."
    expected="kind-${cluster}"
    env_context=$(env_value PROD_KUBE_CONTEXT)
    for candidate in "$env_context" "$context"; do
      [ -z "$candidate" ] || [ "$candidate" = "$expected" ] ||
        fail "Refusing kube context '${candidate}' for shared prod kind cluster '${cluster}'. kind names that cluster's context '${expected}'. Prod will not install into another app cluster such as kind-readaloud or kind-miniplan. Nothing was applied."
    done
    context=$expected
    ;;
  live)
    if [ -z "$context" ]; then
      # shellcheck disable=SC1091
      source "$root/scripts/app.env"
      context=$KUBE_CONTEXT
    fi
    ;;
  *) usage ;;
esac

[[ $context =~ ^[^[:space:]]+$ ]] || fail "--context must be a single kube context name."

command -v kubectl >/dev/null 2>&1 || fail "kubectl is not on PATH."
command -v curl >/dev/null 2>&1 || fail "curl is not on PATH."
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is not on PATH."

kubectl config get-contexts -o name 2>/dev/null | grep -Fxq -- "$context" ||
  fail "Kube context '${context}' is not in your kubeconfig. Create the cluster first; this script does not create one or fall back to another context."

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
manifest="$workdir/controller.yaml"

echo "Sealed Secrets ${VERSION} -> ${context} (${NAMESPACE}/${CONTROLLER})"
curl --silent --show-error --fail --location --max-time 60 --output "$manifest" "$MANIFEST_URL"
echo "${MANIFEST_SHA256}  ${manifest}" | sha256sum --check --quiet - ||
  fail "controller.yaml does not match the pinned sha256 for ${VERSION}. Nothing was applied."

kubectl --context "$context" apply -f "$manifest"
kubectl --context "$context" -n "$NAMESPACE" rollout status "deployment/${CONTROLLER}" --timeout=180s

echo "Sealed Secrets ${VERSION} is running on ${context}."
echo "Seal with kubeseal ${VERSION#v}: kubeseal --context ${context} --controller-namespace ${NAMESPACE} --controller-name ${CONTROLLER} --format yaml"
