#!/usr/bin/env bash
# Initialize the single-node Garage S3 instance in KIND with default buckets
# (`inbound`, `outbound`) and a local-dev access keypair.
#
#   scripts/bootstrap-garage.sh            the per-app kind cluster (KUBE_CONTEXT in app.env)
#   scripts/bootstrap-garage.sh CONTEXT    another kube context
#
# `pnpm infra:up` runs this after its second deploy. Idempotent: every step
# checks before it changes anything, so re-running after a pod restart, a
# fresh deploy, or a half-finished earlier run converges on the same state.
# With `garage: false` in infra/app.config.ts (no StatefulSet) it does nothing.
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
BUCKETS=(inbound outbound)
TIMEOUT_SECONDS="${GARAGE_BOOTSTRAP_TIMEOUT:-180}"

kc() {
  kubectl --context "${CTX}" -n "${NS}" "$@"
}

garage() {
  kc exec "${POD}" -- /garage "$@"
}

fail() {
  echo "[garage] $*" >&2
  exit 1
}

command -v kubectl >/dev/null 2>&1 || fail "kubectl is not on PATH."

if ! kc get statefulset garage >/dev/null 2>&1; then
  echo "[garage] no StatefulSet garage in ${NS} on ${CTX} (garage: false?); nothing to bootstrap."
  exit 0
fi

# A freshly applied StatefulSet has no pod for a moment; `kubectl wait` fails
# on a missing object, so wait for it to exist first.
echo "[garage] waiting for ${NS}/${POD} on ${CTX}..."
deadline=$((SECONDS + TIMEOUT_SECONDS))
until kc get "pod/${POD}" >/dev/null 2>&1; do
  [ "${SECONDS}" -lt "${deadline}" ] || fail "pod ${POD} did not appear within ${TIMEOUT_SECONDS}s."
  sleep 2
done
kc wait --for=jsonpath='{.status.phase}'=Running "pod/${POD}" --timeout="${TIMEOUT_SECONDS}s"
until garage status >/dev/null 2>&1; do
  [ "${SECONDS}" -lt "${deadline}" ] || fail "garage status did not answer within ${TIMEOUT_SECONDS}s."
  sleep 1
done

NODE_ID="$(garage node id -q | cut -d'@' -f1)"
[ -n "${NODE_ID}" ] || fail "could not read the Garage node id."
echo "[garage] node id: ${NODE_ID}"

# Assign and apply a layout only when the node has no role yet. A layout that
# was staged but never applied (an earlier run that died) is applied here too.
LAYOUT_OUT="$(garage layout show 2>&1 || true)"
if echo "${LAYOUT_OUT}" | grep -q "No nodes currently have a role"; then
  if ! echo "${LAYOUT_OUT}" | grep -qi "staged role changes"; then
    garage layout assign -z dc1 -c 1G "${NODE_ID}"
    LAYOUT_OUT="$(garage layout show 2>&1 || true)"
  fi
  # Garage prints the exact command ("garage layout apply --version N"); fall
  # back to the current version + 1.
  VERSION="$(echo "${LAYOUT_OUT}" | sed -n 's/.*layout apply --version \([0-9][0-9]*\).*/\1/p' | head -n1)"
  if [ -z "${VERSION}" ]; then
    CURRENT="$(echo "${LAYOUT_OUT}" | sed -n 's/.*[Cc]urrent cluster layout version: *\([0-9][0-9]*\).*/\1/p' | head -n1)"
    VERSION=$(( ${CURRENT:-0} + 1 ))
  fi
  garage layout apply --version "${VERSION}"
else
  echo "[garage] layout already applied"
fi

# Import the deterministic local-dev keypair if it is missing.
if garage key info "${ACCESS_KEY}" >/dev/null 2>&1; then
  echo "[garage] key ${ACCESS_KEY} already present"
else
  garage key import --yes -n "${KEY_NAME}" "${ACCESS_KEY}" "${SECRET_KEY}"
fi

# Create the default buckets and grant the key read/write/owner. `bucket allow`
# is idempotent, so it runs every time (it also repairs a missing grant).
for BUCKET in "${BUCKETS[@]}"; do
  if garage bucket info "${BUCKET}" >/dev/null 2>&1; then
    echo "[garage] bucket ${BUCKET} already present"
  else
    garage bucket create "${BUCKET}"
  fi
  garage bucket allow --read --write --owner "${BUCKET}" --key "${ACCESS_KEY}" >/dev/null
done

echo "[garage] waiting for readiness probe..."
kc rollout status statefulset/garage --timeout=60s

cat <<EOF_READY
[garage] ready:
  in cluster: http://garage.${NS}.svc.cluster.local:3900
  host:       http://127.0.0.1:${S3_HOST_PORT:-4222}   (stage live; path-style addressing)
  region:     garage
  accessKey:  ${ACCESS_KEY}
  buckets:    ${BUCKETS[*]}
EOF_READY
