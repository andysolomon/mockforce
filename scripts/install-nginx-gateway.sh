#!/usr/bin/env bash
# Install NGINX Gateway Fabric (NGF) v2.6.3: the Gateway API CRDs from that
# ref, NGF's own CRDs, and the NodePort deploy. Every kubectl call carries an
# explicit --context; the current kubectl context is never used.
#
#   scripts/install-nginx-gateway.sh live   # run by `pnpm infra:up`, between its two deploys
#   scripts/install-nginx-gateway.sh wait   # run by `pnpm infra:up` last; applies nothing
#   scripts/install-nginx-gateway.sh prod   # once, by hand, on the shared kind cluster
#   scripts/install-nginx-gateway.sh        # same as prod
#
# The Gateway and its HTTPRoute are not applied here. infra/gateway.ts applies
# them once these CRDs exist, which is why `pnpm infra:up` deploys twice on a
# fresh cluster.
#
# live: context kind-<name> from infra/app.config.ts. The data plane's listener
#   port 80 is pinned to gatewayNodePort through the class's NginxProxy before
#   the stack's second deploy creates the Gateway. A Gateway this script
#   applied before the stack took it over loses kubectl's field ownership, so
#   the stack's server-side apply owns every field it declares.
# wait: same context as live. Waits for the stack's Gateway to be Programmed
#   and its HTTPRoute Accepted, checks the data-plane node port, and prints
#   http://127.0.0.1:<gatewayHostPort>.
# prod: the context must be exactly kind-${PROD_KIND_CLUSTER:-prod}, checked by
#   infra/prod-cluster.ts (the rule `pnpm infra:prod` uses) before anything is
#   fetched or applied. kind-readaloud, kind-miniplan, and every other context
#   are refused. No node port is pinned there: the shared cluster maps no host
#   ports, and one class-wide pin would collide across apps.
set -euo pipefail

NGF_VERSION=v2.6.3
NGF_NAMESPACE=nginx-gateway
NGF_CLASS=nginx
NGF_PROXY=nginx-gateway-proxy-config

root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: scripts/install-nginx-gateway.sh [live|wait|prod]" >&2
  exit 2
}

[ $# -le 1 ] || usage
stage=${1:-prod}
case $stage in
  live | prod) resolve_stage=$stage ;;
  wait) resolve_stage=live ;;
  *) usage ;;
esac

command -v node >/dev/null 2>&1 || {
  echo "node is not on PATH" >&2
  exit 1
}

# Resolve the target with the stack's own modules. A refused context exits
# here, before kubectl runs.
resolver=$(
  cat <<'JS'
const [prodModule, configModule] = process.argv.slice(1)
const prod = await import(prodModule)
const { existsSync, readFileSync } = await import('node:fs')
const { homedir } = await import('node:os')
const stage = process.env.INSTALL_STAGE
try {
  const { appConfig } = await import(configModule)
  if (appConfig.gatewayClassName !== process.env.NGF_CLASS) {
    throw new Error(
      `gatewayClassName is '${appConfig.gatewayClassName}', but this installer provides class '${process.env.NGF_CLASS}'.`,
    )
  }
  let context
  let kubeconfig = ''
  if (stage === 'prod') {
    const resolved = prod.resolveProdKubeConfig(process.env, {
      home: homedir(),
      exists: existsSync,
      readFile: (path) => readFileSync(path, 'utf8'),
    })
    context = resolved.context
    kubeconfig = resolved.path
  } else {
    context = prod.kindContextForCluster(appConfig.name)
    const prodName = process.env.PROD_KIND_CLUSTER?.trim() || prod.DEFAULT_PROD_KIND_CLUSTER
    if (context === prod.kindContextForCluster(prodName)) {
      throw new Error(`Refusing live install into '${context}': that is the shared prod cluster's context.`)
    }
  }
  console.log([context, kubeconfig, appConfig.name, appConfig.gatewayNodePort, appConfig.gatewayHostPort].join('\n'))
} catch (cause) {
  console.error(`install-nginx-gateway: ${cause instanceof Error ? cause.message : String(cause)}`)
  process.exit(1)
}
JS
)
target=$(INSTALL_STAGE=$resolve_stage NGF_CLASS=$NGF_CLASS node --input-type=module -e "$resolver" \
  "$root/infra/prod-cluster.ts" "$root/infra/app.config.ts")
fields=()
while IFS= read -r line; do
  fields+=("$line")
done <<<"$target"
context=${fields[0]}
kubeconfig=${fields[1]}
app=${fields[2]}
gateway_node_port=${fields[3]}
gateway_host_port=${fields[4]}

for tool in kubectl curl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "$tool is not on PATH" >&2
    exit 1
  }
done

kube=(kubectl --context "$context")
if [ -n "$kubeconfig" ]; then
  kube=(kubectl --kubeconfig "$kubeconfig" --context "$context")
fi

if ! "${kube[@]}" config get-contexts -o name | grep -qxF "$context"; then
  echo "install-nginx-gateway: kube context '${context}' does not exist. Run pnpm infra:up first." >&2
  exit 1
fi

# The stack's Gateway and HTTPRoute, both named after the app in its namespace.
wait_for_gateway() {
  if ! "${kube[@]}" -n "$app" get "gateway/${app}" >/dev/null 2>&1; then
    echo "install-nginx-gateway: Gateway ${app}/${app} does not exist on ${context}. Deploy the stack after the CRDs are installed (pnpm infra:up)." >&2
    exit 1
  fi
  "${kube[@]}" -n "$app" wait --for=condition=Programmed --timeout=180s "gateway/${app}"
  "${kube[@]}" -n "$app" wait --timeout=120s \
    --for=jsonpath='{.status.parents[0].conditions[?(@.type=="Accepted")].status}'=True "httproute/${app}"

  local selector="gateway.networking.k8s.io/gateway-name=${app}"
  for _ in $(seq 1 60); do
    if [ -n "$("${kube[@]}" -n "$app" get deploy -l "$selector" -o name 2>/dev/null)" ]; then
      break
    fi
    sleep 2
  done
  "${kube[@]}" -n "$app" wait --for=condition=Available --timeout=180s deploy -l "$selector"

  local node_port
  node_port=$("${kube[@]}" -n "$app" get svc -l "$selector" \
    -o jsonpath='{.items[0].spec.ports[?(@.port==80)].nodePort}')
  if [ "$node_port" != "$gateway_node_port" ]; then
    echo "install-nginx-gateway: data-plane Service node port is '${node_port}', not ${gateway_node_port}" >&2
    exit 1
  fi
  echo "Gateway: http://127.0.0.1:${gateway_host_port} (gateway node port ${gateway_node_port})"
}

if [ "$stage" = "wait" ]; then
  wait_for_gateway
  exit 0
fi

echo "NGINX Gateway Fabric ${NGF_VERSION} -> ${context} (stage ${stage})"

# Fetch every manifest before applying any of them.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
kubectl kustomize "https://github.com/nginx/nginx-gateway-fabric/config/crd/gateway-api/standard?ref=${NGF_VERSION}" \
  >"$work/gateway-api-crds.yaml"
base="https://raw.githubusercontent.com/nginx/nginx-gateway-fabric/${NGF_VERSION}/deploy"
curl --silent --show-error --fail --location -o "$work/crds.yaml" "$base/crds.yaml"
curl --silent --show-error --fail --location -o "$work/deploy.yaml" "$base/nodeport/deploy.yaml"

"${kube[@]}" apply --server-side -f "$work/gateway-api-crds.yaml"
"${kube[@]}" apply --server-side -f "$work/crds.yaml"
"${kube[@]}" wait --for=condition=Established --timeout=60s \
  crd/gatewayclasses.gateway.networking.k8s.io crd/gateways.gateway.networking.k8s.io \
  crd/httproutes.gateway.networking.k8s.io crd/nginxproxies.gateway.nginx.org
"${kube[@]}" apply -f "$work/deploy.yaml"
"${kube[@]}" -n "$NGF_NAMESPACE" rollout status deploy/nginx-gateway --timeout=300s
"${kube[@]}" wait --for=condition=Accepted --timeout=120s "gatewayclass/${NGF_CLASS}"

if [ "$stage" = "prod" ]; then
  echo "GatewayClass ${NGF_CLASS} is Accepted on ${context}. No node port pinned. The next pnpm infra:prod applies the app's Gateway and HTTPRoute."
  exit 0
fi

# Pin listener port 80 to the node port kind maps to 127.0.0.1:<gatewayHostPort>.
# The data-plane Service is created per Gateway, so this comes before the
# stack's second deploy creates the Gateway.
"${kube[@]}" -n "$NGF_NAMESPACE" patch nginxproxy "$NGF_PROXY" --type=merge \
  -p "{\"spec\":{\"kubernetes\":{\"service\":{\"nodePorts\":[{\"port\":${gateway_node_port},\"listenerPort\":80}]}}}}"

# Before infra/gateway.ts, this script applied the Gateway with client-side
# `kubectl apply`. The stack's server-side apply (field manager `alchemy`,
# forced) shares those fields with `kubectl-client-side-apply` until kubectl's
# entry is gone, and a field still owned by kubectl would survive being
# removed from infra/gateway.ts. Drop kubectl's entry and its last-applied
# annotation; NGF's status entry and the stack's own entry stay.
if "${kube[@]}" -n "$app" get "gateway/${app}" >/dev/null 2>&1; then
  last_applied=$("${kube[@]}" -n "$app" get "gateway/${app}" \
    -o jsonpath='{.metadata.annotations.kubectl\.kubernetes\.io/last-applied-configuration}')
  if [ -n "$last_applied" ]; then
    "${kube[@]}" -n "$app" annotate "gateway/${app}" kubectl.kubernetes.io/last-applied-configuration-
  fi
  index=0
  while IFS= read -r manager; do
    if [ "$manager" = "kubectl-client-side-apply" ]; then
      "${kube[@]}" -n "$app" patch "gateway/${app}" --type=json -p "[
        {\"op\":\"test\",\"path\":\"/metadata/managedFields/${index}/manager\",\"value\":\"kubectl-client-side-apply\"},
        {\"op\":\"remove\",\"path\":\"/metadata/managedFields/${index}\"}]"
      echo "Gateway ${app}/${app}: dropped kubectl-client-side-apply field ownership; the stack owns it now."
      break
    fi
    index=$((index + 1))
  done < <("${kube[@]}" -n "$app" get "gateway/${app}" \
    -o jsonpath='{range .metadata.managedFields[*]}{.manager}{"\n"}{end}')
fi

echo "NGINX Gateway Fabric is ready on ${context}. Deploy the stack to apply the Gateway and HTTPRoute."
