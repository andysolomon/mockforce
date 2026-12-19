#!/usr/bin/env bash
# Initialize the single-node Garage S3 instance in KIND with default buckets
# (`inbound`, `outbound`) and a local-dev access keypair.
#
# Idempotent: safe to re-run after pod restarts or fresh deploys.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/app.env
source "${SCRIPT_DIR}/app.env"

CTX="${1:-${KUBE_CONTEXT}}"
NS="${NAMESPACE}"
POD="garage-0"
KEY_NAME="${GARAGE_KEY_NAME:-mockforce-local}"
ACCESS_KEY="${GARAGE_ACCESS_KEY:-GK0123456789abcdef01234567}"
SECRET_KEY="${GARAGE_SECRET_KEY:-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef}"

echo "[garage] waiting for ${NS}/${POD} container to start on context ${CTX}..."
kubectl --context "${CTX}" -n "${NS}" wait --for=jsonpath='{.status.phase}'=Running "pod/${POD}" --timeout=120s
until kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage status >/dev/null 2>&1; do
  sleep 1
done

NODE_ID="$(kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage node id -q | cut -d'@' -f1)"
echo "[garage] node id: ${NODE_ID}"

# Assign layout if not yet configured.
LAYOUT_OUT="$(kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage layout show || true)"
if echo "${LAYOUT_OUT}" | grep -q "No nodes currently have a role"; then
  kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage layout assign -z dc1 -c 1G "${NODE_ID}"
  kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage layout apply --version 1
fi

# Import deterministic local-dev keypair if missing.
if ! kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage key info "${ACCESS_KEY}" >/dev/null 2>&1; then
  kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- \
    /garage key import --yes -n "${KEY_NAME}" "${ACCESS_KEY}" "${SECRET_KEY}"
fi

# Create default buckets and grant read/write/owner permissions.
for BUCKET in inbound outbound; do
  if ! kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage bucket info "${BUCKET}" >/dev/null 2>&1; then
    kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- /garage bucket create "${BUCKET}"
  fi
  kubectl --context "${CTX}" -n "${NS}" exec "${POD}" -- \
    /garage bucket allow --read --write --owner "${BUCKET}" --key "${ACCESS_KEY}"
done

echo "[garage] waiting for readiness probe..."
kubectl --context "${CTX}" -n "${NS}" rollout status statefulset/garage --timeout=60s

echo "[garage] ready:"
echo "  endpoint:   http://garage.${NS}.svc.cluster.local:3900"
echo "  region:     garage"
echo "  accessKey:  ${ACCESS_KEY}"
echo "  buckets:    inbound, outbound"
