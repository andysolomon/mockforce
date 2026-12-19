# mockforce

A local Kubernetes app, described only in Alchemy, and a small Node server you
can replace. Stage `live` is one [kind](https://kind.sigs.k8s.io/) cluster for
this app, with its port bound to loopback. Stage `prod` does not create a
cluster: it deploys into one shared kind cluster. NGINX Gateway Fabric gives
`live` a second loopback port, where a Gateway and an HTTPRoute reach the same
app. A Cloudflare tunnel or Tailscale is optional.

```
apps/server     Node HTTP server. /healthz, /readyz, and a status page.
infra           Alchemy stack. Edit app.config.ts, not the modules, for a new app.
scripts         Docker wrapper, URL, smoke, Tailscale, NGINX Gateway Fabric, and init-app.
```

## Prerequisites

Node 24 or newer, pnpm 12.9.1 (`corepack enable` picks it up from
`packageManager`), Docker, [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation),
and kubectl. Tailscale and a Cloudflare account are only needed for those
publish modes.

`pnpm infra:up` was not run in a machine without Docker. Plan and deploy need
a local Docker daemon.

## A new app

```sh
pnpm install
pnpm init:app -- --name my-app --host-port 4210
pnpm install
pnpm argocd:render   # infra/argocd/ names the new app (see Argo CD)
```

`init:app` rewrites the name, the stack name, and the ports. Host 4210 becomes
node port 30210, registry port 5030, gateway host port 4290, and gateway node
port 30290. Record the row in `PORTS.md` (the
script updates the template row). Do not reuse a port from the table.

## Daily commands

```sh
pnpm dev          # server on :3000, TypeScript run by Node
pnpm test
pnpm typecheck
pnpm build && pnpm start

pnpm infra:plan   # what would change
pnpm infra:up     # create or update the cluster, install metrics-server and NGINX Gateway Fabric, apply the Gateway, print the address
pnpm infra:down   # delete the per-app live cluster too
pnpm infra:prod   # deploy into the shared kind cluster (does not create one)
pnpm url          # print the address again
pnpm smoke        # /healthz, /readyz, and /
pnpm smoke -- https://the-tunnel.example
```

After `infra:up` the process is at http://127.0.0.1:4220 (node port 30220, registry 5040).
The same app answers through the Gateway at http://127.0.0.1:4300 (gateway node port 30300).

`infra:up` creates a kind cluster for this app alone. On a machine that already
runs other kind clusters, that is another node container. Prefer the shared
cluster below over one cluster per app.

```sh
kubectl --context kind-mockforce -n mockforce get pods
kubectl --context kind-mockforce -n mockforce logs deploy/mockforce -f
```

State lives in `infra/.alchemy/`, which is gitignored.

## Publish

Set `publish` in `infra/app.config.ts`. On stage `live`, loopback stays on in every mode.

| Mode | What you get |
| --- | --- |
| `none` | http://127.0.0.1:4220 (node port 30220, registry 5040) only. The default. |
| `quick` | A `cloudflared` pod (`cloudflare/cloudflared:2026.11.1`) dials out to a random `trycloudflare.com` hostname. `pnpm url` reads it from the pod. The hostname changes when that pod restarts. |
| `named` | The same pod runs `tunnel run` with `TUNNEL_TOKEN` from a Kubernetes Secret. Put `CLOUDFLARE_TUNNEL_TOKEN` in `.env`. The public hostname is the DNS name on that tunnel. |

Tailscale is not a `publish` value. It shares the loopback port with your
tailnet and does not open it to the internet:

```sh
scripts/tailscale-serve.sh up       # https://<this-machine>.ts.net:8443
scripts/tailscale-serve.sh status
scripts/tailscale-serve.sh down     # removes only this HTTPS port
```

Port 443 is reserved for T3 Code. The script refuses it.

## Gateway

The NGINX Gateway Fabric (NGF) data plane is a fourth door, next to the
loopback NodePort, the tunnel, and Tailscale. It does not replace them.

`infra/gateway.ts` applies a Gateway `<name>/<name>` of class
`gatewayClassName` with one HTTP listener on port 80, and an HTTPRoute that
parents it and sends every path to the app Service on `appPort`. The route
has no hostnames, so any Host matches.

`scripts/install-nginx-gateway.sh live` installs what the Gateway needs into
the per-app cluster only (context `kind-<name>`, always passed with
`--context`): the Gateway API CRDs from the NGF `v2.6.3` ref, NGF's CRDs, and
the NodePort deploy. It pins the data plane's listener port 80 to
`gatewayNodePort` through the class's `NginxProxy`
(`nginx-gateway-proxy-config`). kind maps that node port to `127.0.0.1` on
`gatewayHostPort`.

The cluster and the Gateway come from the same Alchemy stack, and the Gateway
can't be applied before its CRDs exist. The stack checks for the Gateway and
HTTPRoute CRDs with `kubectl` before it adds either object, and skips both
until they are there. `pnpm infra:up` therefore runs:

1. `alchemy deploy`: the cluster and the app. A fresh cluster has no CRDs yet,
   so no Gateway.
2. `scripts/install-nginx-gateway.sh live`: CRDs, NGF, and the node port pin.
3. `alchemy deploy` again: the Gateway and HTTPRoute. On a cluster that
   already had the CRDs, step 1 applied them and this deploy changes nothing.
4. `scripts/install-nginx-gateway.sh wait`: waits for the Gateway to be
   Programmed and the route Accepted, and checks the node port. It applies
   nothing.

```sh
kubectl --context kind-mockforce -n mockforce get gateway,httproute   # PROGRAMMED True
curl -fsS http://127.0.0.1:4280/healthz
```

A cluster set up before `infra/gateway.ts` already has a Gateway with the same
name, applied by the installer with client-side `kubectl apply`. The stack
takes it over with a forced server-side apply, so there is still one Gateway
and one data plane on `gatewayNodePort`. Step 2 then drops kubectl's field
ownership and its last-applied annotation from that Gateway, so a field
removed from `infra/gateway.ts` is removed from the cluster.

On stage `eks` the same Gateway and HTTPRoute name class `alb` instead, and
the AWS Load Balancer Controller serves them with an ALB. The installer above
is kind-only; the EKS runbook below installs that controller.

Set `gatewayClassName`, `gatewayHostPort`, and `gatewayNodePort` in
`infra/app.config.ts`. `gatewayClassName` applies to `live` and `prod`; `eks`
always uses `alb`. `gatewayNodePort` has to be 30000-32767, like
`nodePort`, or the config fails to load. The installer provides class `nginx`
and refuses another class name. The script fetches the manifests from GitHub,
so it needs network access, and `kubectl kustomize` needs `git`.

## Secrets

```sh
cp .env.example .env
```

`.env` is gitignored. For the `live` stage, Alchemy loads it (and `infra/.env`)
and does not print values. A key is copied into a Kubernetes Secret only when
it is listed in `secretKeys` and actually set. With `secretKeys` empty and no
token, the stack creates no Secret.

`CLOUDFLARE_TUNNEL_TOKEN` is read only when `publish` is `named`, and it is
mounted into cloudflared, not into the app. Do not also list it in
`secretKeys` unless the app itself needs the token.

The `prod` and `eks` stages do not load `.env` (`usesLocalEnv` in
`infra/env.ts`), so nothing in a local `.env` reaches a shared or remote
cluster. Export `CLOUDFLARE_TUNNEL_TOKEN`, and any `secretKeys` the app needs,
in the shell when deploying either. See below.

## What the stack creates

| Resource | Role |
| --- | --- |
| `Cluster` (`live` only) | kind cluster `<name>`, registry on `localhost:<registryPort>`, the host port and the gateway host port bound to `127.0.0.1`. Stage `prod` does not create this. |
| `Namespace` | The app name |
| `Image` | Builds `Dockerfile` and pushes it to the cluster registry (the kind registry on `live`, `PROD_REGISTRY` on `prod`). Scaled to zero. Alchemy's Deployment helper cannot set probes or a rollout strategy, so this object only publishes the image. Not created on `prod` when `PROD_IMAGE` is set. |
| `ServiceAccount` | ServiceAccount `<name>` for the serving pods on every stage, not the `Image` helper's `<name>-image`. No token is mounted and no Role is bound to it, so the pods hold no Kubernetes credential and cannot read Secrets. Carries the pull secret on `prod` with `PROD_IMAGE_PULL_SECRET`. |
| `App` | The serving Deployment, on the `<name>` ServiceAccount. Non-root uid 1000, dropped capabilities, seccomp, requests and a memory limit, startup `/healthz`, readiness `/readyz`, liveness `/healthz`, and a 5-second `preStop` sleep so a terminating pod is out of rotation before it stops accepting connections. With `database: true` the container also gets `DB_HOST`, `DB_PORT`, `DB_NAME`, and `DB_USER` / `DB_PASSWORD` by reference from Secret `postgres-app` (see Postgres below). |
| `HorizontalPodAutoscaler` | Only when `strategy` is `"RollingUpdate"`: CPU 50% on the serving Deployment, from `replicas` (at least 1) up to 5 or `replicas`, whichever is higher. See Autoscaling below. |
| `PodDisruptionBudget` | Only when the replica floor is 2 or more (`replicas`, or the HPA's `minReplicas` when autoscaled): `minAvailable: floor - 1` on the serving pods, so a node drain evicts one pod at a time. |
| `Service` / `NodePort` | ClusterIP for the tunnel and the HTTPRoute, and a NodePort. On `live`, kind maps that node port to loopback. |
| `Gateway` / `HTTPRoute` | Only once the Gateway API CRDs are on the cluster (`scripts/install-nginx-gateway.sh` on kind, the EKS runbook on `eks`). One HTTP listener on port 80, and a route with no hostnames to the app Service. Class `nginx` on `live` and `prod`, `alb` on `eks`. |
| `Tunnel` | Only when `publish` is `quick` or `named` |
| `Postgres` | Only when `postgres` is true: the CloudNativePG `Cluster` `postgres`. Needs the operator (see Postgres below). |

With `deploy: 'argocd'` the `App`, `HorizontalPodAutoscaler`,
`PodDisruptionBudget` and `Gateway` / `HTTPRoute` rows come from Argo CD
instead and nothing is built. See Argo CD below.

`replicas: 1` and `strategy: "Recreate"` are the single-writer default: the old
pod is gone before the new one starts. A stateless app switches to
`"RollingUpdate"`, which also hands the replica count to an HPA (below) with
`replicas` as its floor. At a floor of 2 or more replicas the stack also applies a
PodDisruptionBudget (`infra/disruption.ts`) that keeps all but one pod available
during a drain. One replica gets none: `minAvailable: 1` on a single pod would
block a drain forever.

### Autoscaling

`strategy: "RollingUpdate"` marks the app as stateless, so the stack also
applies an `autoscaling/v2` HorizontalPodAutoscaler (`infra/autoscale.ts`)
named after the app. It targets the serving Deployment at 50% average CPU
utilization. `minReplicas` is `replicas` from `app.config.ts` (1 in the
template) and `maxReplicas` is 5, or `replicas` if that is higher. `"Recreate"` gets no
HPA: a second pod of a single-writer app is a second writer.

- Utilization is a share of `resources.requests.cpu` in `app.config.ts`. The
  stack refuses to build an HPA without that request.
- The CPU samples come from metrics-server (see Built-in signals). Without it
  the HPA shows `<unknown>/50%` and never scales.
- The HPA owns the replica count, so the `App` Deployment leaves out
  `spec.replicas`; `replicas` in `app.config.ts` becomes the HPA's floor. The
  first deploy after switching to `"RollingUpdate"` may drop the Deployment to
  one pod until the HPA scales it back up to that floor.
- The PodDisruptionBudget is sized from `minReplicas`: `replicas: 3` keeps 2
  pods available during a drain, and the template's `replicas: 1` gets none.
  It is never sized above what the HPA may scale down to, which would block
  every drain.

Watch it scale:

```sh
kubectl --context kind-mockforce -n mockforce get hpa -w    # TARGETS cpu: 12%/50%, MINPODS 1, MAXPODS 5, REPLICAS
```

Scale-up reacts within about 15 to 30 seconds of sustained load. Scale-down
waits out the default 5-minute stabilization window.

### Stage profiles

`infra/stage-profile.ts` holds the values that differ per stage: the Gateway
class, the serving Deployment's replicas and rollout strategy, and the
HTTPRoute hostname, and the Postgres StorageClass. The Gateway, the `App`
Deployment and the Postgres `Cluster` read them from the profile, not from
`app.config.ts` directly. `live` and `prod` both take the class, `replicas`
and `strategy` from `app.config.ts`, set no hostname and name no StorageClass.

`eks` is fem-kubernetes' EKS overlay as one record, and takes none of these
from `app.config.ts`:

| Value | `live` / `prod` | `eks` | fem patch |
| --- | --- | --- | --- |
| Gateway class | `gatewayClassName` (`nginx`) | `alb` | `gateway-class-alb.yaml` |
| Replicas | `replicas` (1) | 4 | `replicas-4.yaml` |
| Strategy | `strategy` (`Recreate`) | `RollingUpdate` | (fem's base is already rolling) |
| HTTPRoute hostname | none | none | `httproute-path-only.yaml` |
| Postgres StorageClass | none (cluster default) | `gp3` | `storageclass-gp3.yaml` |

So the same builders produce an ALB, four rolling pods and gp3 volumes there
(see EKS below). A single-writer app (`Recreate`, one replica) still gets four
pods on `eks`; don't deploy one there. Any other stage name fails the deploy
before a cluster is touched.

The image is hashed from the Docker build context. `.dockerignore` leaves out
`node_modules`, `dist`, `.alchemy`, `infra`, `scripts`, tests, and markdown, so
editing the stack does not rebuild the image.

## Recovering from a bad image

`RollingUpdate` here is always `maxUnavailable: 0` and `maxSurge: 1`
(`rollout()` in `infra/workload.ts`, tested in `infra/workload.test.ts`). The
Deployment starts one new pod and removes an old one only after the new pod
passes `/readyz`. A bad image never gets Ready, so the rollout stalls there and
the old pods keep serving:

```sh
kubectl --context kind-mockforce -n mockforce rollout status deployment/mockforce --timeout=60s
# Waiting for deployment "mockforce" rollout to finish: 1 old replicas are pending termination...
kubectl --context kind-mockforce -n mockforce get pods   # old pod 1/1 Running, new pod 0/1
```

Undo it on the serving Deployment, which is named after the app:

```sh
kubectl --context <ctx> -n <ns> rollout undo deployment/<app>
kubectl --context <ctx> -n <ns> rollout status deployment/<app>
```

Not on `deployment/<app>-image`. That one is the image publisher, scaled to
zero, and it serves nothing, so undoing it changes no running pod. CI does not
roll anything back either. On `prod`, `<ctx>` is `kind-prod` (or
`kind-<PROD_KIND_CLUSTER>`). The undo is a kubectl change that Alchemy does
not know about, so fix or revert the code before the next `pnpm infra:up` or
`pnpm infra:prod`.

Single-writer apps (in-memory rooms, one SQLite file) stay on `Recreate`. A
rolling update would run the old and new pod side by side, two writers on the
same state. `Recreate` stops the old pod first, so a bad image means downtime
until the undo, not a stalled rollout with the old pod still serving.

## Built-in signals

The first look at a misbehaving app needs only kubectl. Each command names
the context and the namespace (`kind-mockforce` and `mockforce` on `live`;
`kind-prod` and the app's namespace on `prod`):

```sh
kubectl --context kind-mockforce -n mockforce top pods                                # CPU and memory per pod
kubectl --context kind-mockforce top nodes                                           # CPU and memory per node
kubectl --context kind-mockforce -n mockforce get events --sort-by=.lastTimestamp     # scheduling, probes, pulls, OOM kills
kubectl --context kind-mockforce -n mockforce rollout status deployment/mockforce      # did the last rollout finish
kubectl --context kind-mockforce -n mockforce logs deploy/mockforce --tail=100         # add -f to follow, --previous after a crash
```

`kubectl top` needs [metrics-server](https://github.com/kubernetes-sigs/metrics-server),
which also gives an HPA its CPU and memory. `pnpm infra:up` installs it on
`live` with `scripts/install-metrics-server.sh live`. On `prod` it is a manual
run, once per cluster:

```sh
scripts/install-metrics-server.sh prod   # kind-${PROD_KIND_CLUSTER:-prod} only
```

The script downloads the pinned
[v0.9.1](https://github.com/kubernetes-sigs/metrics-server/releases/tag/v0.9.1)
`components.yaml`, checks it against its sha256, applies it with
`kubectl apply --server-side`, and waits for `deployment/metrics-server` in
`kube-system` and the `v1beta1.metrics.k8s.io` APIService to be Available.
kind's kubelets serve self-signed certificates, so only a `kind-*` context
gets `--kubelet-insecure-tls`; any other context keeps certificate checks
(`scripts/install-metrics-server.sh --print-args <context>` prints the args
without touching a cluster). `prod` follows the stage guard: `kind-readaloud`,
`kind-miniplan` or any other name exits 1 before anything is downloaded or
applied. The first sample takes about 15 seconds; until then `kubectl top`
prints `<unknown>` or `metrics not available yet`, so read it again.

Prometheus, Grafana and Loki are out of scope: no metrics history, dashboards
or log aggregation. `kubectl logs` reads only what the current and previous
container wrote.

## CI image

Each push to the default branch runs the `image` job in
`.github/workflows/ci.yml` after the tests pass. It builds `Dockerfile` for
`linux/amd64` and `linux/arm64` and pushes one tag,
`ghcr.io/<owner>/mockforce:<full commit sha>`, with no `latest`. The name is
`APP_NAME` from `scripts/app.env`, so `pnpm init:app -- --name` renames the
image too, and the owner is lowercased. Pull requests do not build or push.

```sh
docker buildx imagetools inspect ghcr.io/<owner>/mockforce:<sha>   # both platforms
```

The first push creates the package under the owner's GitHub Packages. Its
visibility (public or private) is set in that package's settings on GitHub,
not in this repo. A cluster can pull a public package with no credentials. A
private package needs an `imagePullSecret` for `ghcr.io` in the app namespace
before a cluster can pull it. Stage `live` always builds its own image. Stage
`prod` runs this one when `PROD_IMAGE` is set (see "Deploy prod from a CI
image" below).

## Shared prod cluster

Stage `prod` deploys this app into its own namespace on one long-lived kind
cluster. It uses `Kubernetes.KubeConfig`, which only describes a context
kubectl can already use. It does not call `Kubernetes.LocalCluster`, so it
does not create a node. `pnpm infra:down` is still the per-app `live` cluster. `pnpm infra:prod:down`
runs `alchemy destroy --stage prod` and deletes this app's objects only. The
connection is not a resource, so that destroy leaves the shared kind cluster
in place.

Create that cluster once. kind's default is a single control-plane node, and
`kind create cluster --name prod` writes kube context `kind-prod` (kind names
contexts `kind-<name>`; the quick start shows `kind-kind` and `kind-kind-2`):

```sh
kind create cluster --name prod
kubectl cluster-info --context kind-prod
```

`infra/kind-prod.yaml` is the same one-node cluster plus a kubelet
`evictionHard` of `memory.available: "500Mi"` and `nodefs.available: "1Gi"`
(the signals from Kubernetes' node-pressure eviction docs, applied with kind's
`kubeadmConfigPatches`). kind's sample config sets `nodefs.available: "0%"`,
which turns disk eviction off; this file does not.

```sh
kind create cluster --config infra/kind-prod.yaml
```

The CLI `--name` flag overrides a name in the file. With the name in the file,
`--config` alone is enough.

`infra/kind-multinode.yaml` is an opt-in variant with two workers, for
rehearsing a node drain (see Draining a node). It is not the shared cluster.

Each app on this cluster needs its own `name` in `infra/app.config.ts` (that
becomes the namespace). Node ports are cluster-wide, so keep the `PORTS.md`
values unique. Container memory requests and limits are what stop an app from
growing without a bound: this template requests 64Mi and limits the app
container to 256Mi, and the tunnel container to 128Mi. Leave those limits on.

The loopback address from `pnpm infra:up` exists only on the per-app `live`
cluster, which maps the node port onto `127.0.0.1`. The shared cluster is not
created with those `extraPortMappings`. For a public HTTPS name, set `publish`
to `named` and export `CLOUDFLARE_TUNNEL_TOKEN` before deploy. The tunnel pod
dials out; it does not need a host port. `kubectl` uses `--context kind-prod`.

NGINX Gateway Fabric goes onto the shared cluster once, by hand, not from
`pnpm infra:prod`:

```sh
scripts/install-nginx-gateway.sh prod
```

With no argument the script also means `prod`. Before it fetches or applies
anything, it runs the same check as `pnpm infra:prod` (`infra/prod-cluster.ts`):
the context must be exactly `kind-${PROD_KIND_CLUSTER:-prod}` and must be in
the kubeconfig Alchemy reads. `PROD_KUBE_CONTEXT=kind-miniplan` or any other
context exits non-zero. On prod it installs the CRDs and the controller and
waits for class `nginx` to be Accepted. It pins no node port: the shared
cluster has no `extraPortMappings`, and one class-wide pin would collide
between apps.

`pnpm infra:prod` applies the app's Gateway and HTTPRoute into its namespace
only after that installer has run on the shared cluster. Until then the stack
finds no Gateway API CRDs on `kind-prod` and deploys the app without them. The
check uses the same guarded context and kubeconfig as the deploy. With no pin,
each Gateway's data-plane Service gets whatever node port Kubernetes assigns,
and no host port reaches it. Use `kubectl --context kind-prod -n <name>
port-forward svc/<name>-nginx 8080:80` (NGF names the data plane
`<gateway>-nginx`) or the tunnel.

Without `PROD_IMAGE`, images are built on the machine that runs the deploy and
pushed to `PROD_REGISTRY` (default `ghcr.io/andysolomon`), not to the per-app
kind registry. That build is single-arch (`PROD_ARCHITECTURE`). Alchemy uses
the local Docker credential when the connection has no username or password,
so `docker login ghcr.io` first. A public package needs nothing else on the
node. A private package needs an image pull secret the node can use.

`pnpm infra:prod` runs `alchemy deploy --stage prod` from `infra/`. A shell
without a TTY needs `--yes` on that command or the plan is not applied.
Prod does not read the repo `.env`. Export any of these to override the
default; an empty value is an error.

| Variable | Default | Role |
| --- | --- | --- |
| `PROD_KIND_CLUSTER` | `prod` | kind `--name`. Not a kube context. |
| `PROD_KUBE_CONTEXT` | `kind-<PROD_KIND_CLUSTER>` | Must be exactly that context. `kind-readaloud`, `kind-miniplan`, and any other name are refused, even if they exist and even if they are the current kubectl context. |
| `PROD_REGISTRY` | `ghcr.io/andysolomon` | Registry host and namespace Alchemy pushes to. Not a URL. |
| `PROD_ARCHITECTURE` | `amd64` | Image build target (`amd64` or `arm64`). |
| `PROD_IMAGE` | unset | An image reference with a registry and a tag or digest, such as `ghcr.io/<owner>/<app>:<sha>`. When set, the serving pods run it and nothing is built or pushed. Whitespace, a missing tag or a missing registry host is an error. |
| `PROD_IMAGE_PULL_SECRET` | unset | Name of a `docker-registry` Secret in the app namespace, added to the serving ServiceAccount's `imagePullSecrets`. Only with `PROD_IMAGE`. |

The context has to be in the kubeconfig Alchemy will read: the first path in
`$KUBECONFIG`, or `~/.kube/config` when that variable is unset. A missing file
or a missing context fails the deploy. Prod does not fall back to another
context and does not create the cluster.

### Deploy prod from a CI image

The `image` job pushes `ghcr.io/<owner>/<app>:<full sha>` for both
architectures on every default-branch commit. Point prod at one:

```sh
sha=$(git rev-parse origin/main)
docker buildx imagetools inspect ghcr.io/<owner>/<app>:$sha   # the tag exists
PROD_IMAGE=ghcr.io/<owner>/<app>:$sha pnpm infra:prod
```

`infra/image-source.ts` reads `PROD_IMAGE` from the shell on stage `prod` only
(prod never reads `.env`, and `live` ignores the variable). The plan then has no
`Image`: no Docker build, no push, no `docker login`. The serving Deployment
keeps the same ServiceAccount, probes, securityContext and replicas; only its
image changes. Deploying again
without `PROD_IMAGE` goes back to building and pushing to `PROD_REGISTRY`.

A public package needs nothing else. A private package needs a pull secret in
the app namespace. Use a classic personal access token with `read:packages`
only:

```sh
kubectl --context kind-prod create namespace <name> --dry-run=client -o yaml \
  | kubectl --context kind-prod apply -f -
kubectl --context kind-prod -n <name> create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io --docker-username=<github user> \
  --docker-password="$GHCR_READ_TOKEN"
PROD_IMAGE=ghcr.io/<owner>/<app>:$sha PROD_IMAGE_PULL_SECRET=ghcr-pull pnpm infra:prod
```

The stack lists the secret under the `<name>` ServiceAccount's
`imagePullSecrets`. Kubernetes copies those onto each pod when it is created,
so the Deployment itself does not name the secret. The kubelet reads the
Secret on every pull attempt, so creating it after a deploy that set
`PROD_IMAGE_PULL_SECRET` is enough. A pod created before the variable was set
has no reference to it: `kubectl --context kind-prod -n <name> rollout restart
deployment/<name>`. The stack applies the namespace with server-side apply, so
creating it first is fine. The Secret is not a stack resource;
`pnpm infra:prod:down` deletes it along with the namespace.

`ImagePullBackOff` (or `ErrImagePull`) on the serving pod means the node could
not pull `PROD_IMAGE`: a private package with no pull secret or a token
without `read:packages`, a tag that CI never pushed (a commit from a pull
request, or one whose `image` job failed), or a typo in the reference.
`kubectl --context kind-prod -n <name> describe pod -l
app.kubernetes.io/name=<name>` shows the registry's answer under Events. With
`Recreate` the old pod is already gone, so the app is down until the pull
works. Fix the cause and deploy again; with `RollingUpdate` the old pods keep
serving meanwhile.

## EKS (not provisioned)

`infra/eks-cluster.yaml` is an eksctl config: OIDC on (`iam.withOIDC`) and one
managed node group of two `t3.medium` nodes. Nothing in this repo creates it.
No package script or installer runs eksctl. When you are ready to pay for a
cluster, change `metadata.region` (and `metadata.name`, which is the app's
`name` and isn't rewritten by `pnpm init:app`), then create it yourself:

```sh
eksctl create cluster -f infra/eks-cluster.yaml
kubectl config get-contexts
export EKS_KUBE_CONTEXT=<the context eksctl wrote>
```

Stage `eks` (`pnpm infra:eks`, `pnpm infra:eks:down`) uses
`Kubernetes.KubeConfig`, like prod, so destroy removes this app's objects and
leaves the cluster. `infra/eks-cluster.ts` guards it:

| Variable | Default | Role |
| --- | --- | --- |
| `EKS_KUBE_CONTEXT` | none, required | The EKS context. Every context starting with `kind-` (`kind-prod`, `kind-readaloud`, `kind-miniplan`, each per-app live cluster) is refused before the kubeconfig is read. It must be in the first `$KUBECONFIG` path, or `~/.kube/config`. |
| `EKS_REGISTRY` | `ghcr.io/andysolomon` | Registry host and namespace Alchemy pushes to. The nodes must be able to pull it. |
| `EKS_ARCHITECTURE` | `amd64` | Image build target (`amd64` or `arm64`). `t3.medium` is amd64. |

Prod's own check is unchanged: it still accepts only
`kind-<PROD_KIND_CLUSTER>`.

### The ALB door on EKS

Stage `eks` has a profile (`infra/stage-profile.ts`, see Stage profiles): the
Gateway names class `alb`, the `App` Deployment runs 4 replicas with
`RollingUpdate`, and the Postgres `Cluster` asks for StorageClass `gp3`.
Nothing in the stack installs the controller behind that class or the driver
behind that StorageClass. Do it once per cluster, in this order, then deploy.

> **The ALB bills by the hour**, on top of the EKS control plane and the two
> nodes, from the moment the Gateway is Programmed until it is deleted. It is
> created by the controller, not by eksctl, so deleting the cluster first can
> leave it running and block the VPC delete. Tear down in the order under
> "Delete it" below.

Set these for every command below (`metadata.name` and `metadata.region` from
`infra/eks-cluster.yaml`):

```sh
export CLUSTER=mockforce REGION=us-west-2
export EKS_KUBE_CONTEXT=<the context eksctl wrote>
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
```

1. **IAM for the controller.** The policy is account-level; create it once,
   pinned to the controller version. `iam.withOIDC` in
   `infra/eks-cluster.yaml` already associated the OIDC provider, so the
   service account can be created straight away:

   ```sh
   curl -fsSLo iam-policy.json \
     https://raw.githubusercontent.com/kubernetes-sigs/aws-load-balancer-controller/v3.3.0/docs/install/iam_policy.json
   aws iam create-policy --policy-name AWSLoadBalancerControllerIAMPolicy \
     --policy-document file://iam-policy.json
   eksctl create iamserviceaccount --cluster "$CLUSTER" --region "$REGION" \
     --namespace kube-system --name aws-load-balancer-controller \
     --attach-policy-arn "arn:aws:iam::${ACCOUNT_ID}:policy/AWSLoadBalancerControllerIAMPolicy" \
     --override-existing-serviceaccounts --approve
   ```

2. **cert-manager**, which issues the controller's webhook certificate:

   ```sh
   kubectl --context "$EKS_KUBE_CONTEXT" apply \
     -f https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml
   kubectl --context "$EKS_KUBE_CONTEXT" -n cert-manager wait \
     --for=condition=Available deployment --all --timeout=180s
   ```

3. **Gateway API CRDs, once.** The only source is the upstream standard
   channel at v1.5.0, the version controller v3.3.0 is built for. Install
   them before the controller: it checks for them when it starts and only
   then turns on its ALB Gateway support. Nothing else installs them again.
   The controller's chart ships only its own `gateway.k8s.aws` and
   `elbv2.k8s.aws` CRDs, and `scripts/install-nginx-gateway.sh` (which
   applies NGF's copy) is kind-only and must not be pointed at this cluster.

   ```sh
   kubectl --context "$EKS_KUBE_CONTEXT" apply --server-side \
     -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.5.0/standard-install.yaml
   ```

4. **The controller's CRDs and the controller, v3.3.0.** Apply its CRDs from
   the same tag (`LoadBalancerConfiguration`, `TargetGroupConfiguration`,
   `ListenerRuleConfiguration`, `TargetGroupBinding`, ...), then install the
   chart with `--skip-crds` so they are not applied a second time (and
   because `helm upgrade` never updates CRDs anyway). `ALBGatewayAPI` is on by
   default in v3.3.0; it is set explicitly so the flag is visible.
   `NLBGatewayAPI` is off because this stack has no L4 routes and the
   experimental CRDs it needs are not installed.

   ```sh
   LBC=https://raw.githubusercontent.com/kubernetes-sigs/aws-load-balancer-controller/v3.3.0/helm/aws-load-balancer-controller/crds
   kubectl --context "$EKS_KUBE_CONTEXT" apply -f "$LBC/crds.yaml" -f "$LBC/gateway-crds.yaml"

   VPC_ID=$(aws eks describe-cluster --name "$CLUSTER" --region "$REGION" \
     --query cluster.resourcesVpcConfig.vpcId --output text)
   helm repo add eks https://aws.github.io/eks-charts && helm repo update eks
   helm install aws-load-balancer-controller eks/aws-load-balancer-controller \
     --kube-context "$EKS_KUBE_CONTEXT" -n kube-system --version 3.3.0 --skip-crds \
     --set clusterName="$CLUSTER" --set region="$REGION" --set vpcId="$VPC_ID" \
     --set serviceAccount.create=false --set serviceAccount.name=aws-load-balancer-controller \
     --set enableCertManager=true \
     --set controllerConfig.featureGates.ALBGatewayAPI=true \
     --set controllerConfig.featureGates.NLBGatewayAPI=false
   kubectl --context "$EKS_KUBE_CONTEXT" -n kube-system rollout status deployment/aws-load-balancer-controller
   ```

5. **GatewayClass `alb`.** `infra/eks-gatewayclass.yaml` holds the class
   (`controllerName: gateway.k8s.aws/alb`), the `LoadBalancerConfiguration`
   it points at (`scheme: internet-facing`), and that configuration's default
   `TargetGroupConfiguration` (`targetType: ip`, health check `/readyz`), all
   in `kube-system`, so `pnpm infra:eks:down` can't delete them with the app
   namespace. The stack does not apply it:

   ```sh
   kubectl --context "$EKS_KUBE_CONTEXT" apply -f infra/eks-gatewayclass.yaml
   kubectl --context "$EKS_KUBE_CONTEXT" get gatewayclass alb   # ACCEPTED True
   ```

6. **EBS CSI driver and StorageClass `gp3`.** The Postgres `Cluster` asks
   for `gp3`. EKS's own `gp2` class uses the old in-tree provisioner, so
   install the `aws-ebs-csi-driver` add-on with an IAM role for its
   controller, then apply `infra/eks-storageclass.yaml` (provisioner
   `ebs.csi.aws.com`, `volumeBindingMode: WaitForFirstConsumer`, so the
   volume is created in the zone the Postgres pod lands in). The class is
   cluster-scoped and marked default, and the stack does not apply it.
   Skip this step only if `postgres` is `false`:

   ```sh
   eksctl create iamserviceaccount --cluster "$CLUSTER" --region "$REGION" \
     --namespace kube-system --name ebs-csi-controller-sa \
     --role-name "AmazonEKS_EBS_CSI_DriverRole_${CLUSTER}" --role-only \
     --attach-policy-arn arn:aws:iam::aws:policy/service-role/AmazonEBSCSIDriverPolicy --approve
   eksctl create addon --cluster "$CLUSTER" --region "$REGION" --name aws-ebs-csi-driver \
     --service-account-role-arn "arn:aws:iam::${ACCOUNT_ID}:role/AmazonEKS_EBS_CSI_DriverRole_${CLUSTER}"
   kubectl --context "$EKS_KUBE_CONTEXT" -n kube-system rollout status deployment/ebs-csi-controller
   kubectl --context "$EKS_KUBE_CONTEXT" apply -f infra/eks-storageclass.yaml
   kubectl --context "$EKS_KUBE_CONTEXT" get storageclass gp3   # PROVISIONER ebs.csi.aws.com, WaitForFirstConsumer
   ```

   With `postgres: true` the CNPG operator also has to be on the cluster
   (see Known gaps). Once it is, PVC `postgres-1` shows `STORAGECLASS gp3`.
   The EBS volume bills per GB-month until the PVC is deleted.

7. **Deploy.** The CRDs are already there, so the first deploy applies the
   Gateway and HTTPRoute. The controller then creates the ALB, which takes a
   few minutes to get a DNS name:

   ```sh
   pnpm infra:eks
   kubectl --context "$EKS_KUBE_CONTEXT" -n mockforce get gateway mockforce \
     -o jsonpath='{.status.addresses[0].value}'
   curl -fsS "http://<that address>/healthz"
   ```

   The deploy output has no `local` or `gateway` URL on `eks`; those are
   kind loopback ports. With the profile's 4 replicas and `RollingUpdate`,
   the stack also applies an HPA from 4 to 5 pods at 50% CPU (`minReplicas`
   is the replica count, `maxReplicas` stays 5) and a PodDisruptionBudget
   with `minAvailable: 3`, so a node drain evicts one pod at a time:

   ```sh
   kubectl --context "$EKS_KUBE_CONTEXT" -n mockforce get deploy,hpa,pdb   # 4/4, MINPODS 4 MAXPODS 5, MIN AVAILABLE 3
   ```

### Metrics on EKS

The stack adds no metrics stack to EKS: no Prometheus, Grafana or Loki, the
same rule as on kind. The first look is still kubectl
([Built-in signals](#built-in-signals)), with `--context "$EKS_KUBE_CONTEXT"`
and `-n mockforce`. `kubectl top` needs metrics-server on EKS too, and
`scripts/install-metrics-server.sh` refuses an EKS context, so install the EKS
`metrics-server` add-on by hand if you want it
(`aws eks create-addon --cluster-name "$CLUSTER" --region "$REGION" --addon-name metrics-server`).
Events, `rollout status` and `logs` need nothing extra.

For history (node, pod and container CPU and memory, and container logs),
turn on CloudWatch Container Insights with the
[`amazon-cloudwatch-observability`](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/install-CloudWatch-Observability-EKS-addon.html)
EKS add-on. No script or package script runs it; a person does, once per
cluster, with the exports from the ALB section above (`CLUSTER`, `REGION`,
`ACCOUNT_ID`).

The add-on's CloudWatch agent needs `CloudWatchAgentServerPolicy`. Give it
through IRSA, the way the load balancer controller gets its policy:
`iam.withOIDC` in `infra/eks-cluster.yaml` already set up the OIDC provider.
The add-on also turns on Application Signals by default, which is why the
[EKS add-on guide](https://docs.aws.amazon.com/eks/latest/userguide/workloads-add-ons-available-eks.html)
attaches `AWSXrayWriteOnlyAccess` to the same role:

```sh
eksctl create iamserviceaccount --cluster "$CLUSTER" --region "$REGION" \
  --namespace amazon-cloudwatch --name cloudwatch-agent \
  --role-name "${CLUSTER}-cloudwatch-agent" --role-only \
  --attach-policy-arn arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy \
  --attach-policy-arn arn:aws:iam::aws:policy/AWSXrayWriteOnlyAccess \
  --approve
aws eks create-addon --cluster-name "$CLUSTER" --region "$REGION" \
  --addon-name amazon-cloudwatch-observability \
  --service-account-role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${CLUSTER}-cloudwatch-agent"
aws eks describe-addon --cluster-name "$CLUSTER" --region "$REGION" \
  --addon-name amazon-cloudwatch-observability --query addon.status   # "ACTIVE"
```

The AWS guide lists two other ways to grant the same policy:

- **Node role.** Attach `CloudWatchAgentServerPolicy` to the node group's
  instance role (`aws iam attach-role-policy --role-name <node role>
  --policy-arn arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy`) and
  drop `--service-account-role-arn`. Simpler, but every pod on those nodes
  can then write to CloudWatch.
- **EKS Pod Identity** (add-on 3.1.0 or later). Needs the
  `eks-pod-identity-agent` add-on first; pass
  `--pod-identity-associations serviceAccount=cloudwatch-agent,roleArn=<role ARN>`
  to `create-addon` instead of `--service-account-role-arn`.

The metrics show up in the CloudWatch console under Container Insights after
a few minutes. A status stuck at `CREATING` or `DEGRADED` usually means the
agent's IAM is missing. Container Insights metrics and the logs it ingests
and stores bill by usage in CloudWatch, on top of the cluster. The add-on ships container
logs with Fluent Bit by default; to keep metrics only, add
`--configuration-values '{ "containerLogs": { "enabled": false } }'` to
`create-addon`. Its log groups (`/aws/containerinsights/$CLUSTER/...`)
outlive the cluster; step 6 of "Delete it" removes them.

### Delete it

The EKS control plane, the nodes, the ALB, EBS volumes and CloudWatch logs
each bill on their own. Some of them were created by controllers inside the
cluster (the ALB by the load balancer controller, Postgres volumes by the EBS
CSI driver), not by eksctl, so those controllers have to delete them while
they still run. Delete from the app outwards, and check by cluster tag at the
end. No script runs any of this. Use the exports from the ALB section
(`CLUSTER`, `REGION`, `EKS_KUBE_CONTEXT`); every `kubectl` call passes
`--context`, so a leftover kind context can't take the deletes.

1. **Save what dies with the cluster.** The Sealed Secrets controller's
   private key is a Secret in `kube-system` on this cluster.
   `eksctl delete cluster` deletes it, and every SealedSecret sealed for this
   cluster can never be decrypted again, even from git. If you want to reuse
   those sealed files, back the key up first. The file is a plaintext private
   key: keep it outside the repo and never commit it.

   ```sh
   (umask 077 && kubectl --context "$EKS_KUBE_CONTEXT" -n kube-system get secret \
     -l sealedsecrets.bitnami.com/sealed-secrets-key -o yaml \
     > ~/sealed-secrets-key-"$CLUSTER".yaml)
   ```

   To reuse it, apply that file to the new cluster's `kube-system` and
   restart the controller (`kubectl --context <new context> -n kube-system
   delete pod -l name=sealed-secrets-controller`). Otherwise re-seal from the source values,
   as for a recreated kind cluster ([Sealed Secrets](#sealed-secrets)).

   With `postgres: true`, the data is on an EBS volume behind PVC
   `postgres-1`, and there are no backups. Dump what you need now.

2. **Stop Argo CD, if you installed it.** `selfHeal: true` puts back what you
   delete while the Application still syncs. Delete the Application first;
   its finalizer deletes what it synced:

   ```sh
   kubectl --context "$EKS_KUBE_CONTEXT" delete -f infra/argocd/eks-application.yaml
   kubectl --context "$EKS_KUBE_CONTEXT" -n argocd get application   # No resources found
   ```

3. **Delete the app stack.** `pnpm infra:eks:down` (`alchemy destroy --stage
   eks`) deletes the app's objects: the Gateway, HTTPRoute, Deployment and,
   with `postgres: true`, the CNPG `Cluster` and its PVC. It leaves the
   cluster, the controller and `kube-system` alone. Keep the load balancer
   controller and the EBS CSI driver running; they delete the ALB and the
   volume.

   ```sh
   pnpm infra:eks:down
   kubectl --context "$EKS_KUBE_CONTEXT" get gateway -A   # no mockforce Gateway (it may sit Terminating briefly)
   kubectl --context "$EKS_KUBE_CONTEXT" get pv           # no postgres-1 claim left
   ```

   A PV whose RECLAIM POLICY is `Delete` takes its EBS volume with it once
   the PVC is gone. One with `Retain` stays, and so does its volume: that is
   the point of `Retain`. Delete the PV (`kubectl delete pv <name>`) and then
   the volume yourself (step 6) when you no longer want the data.

4. **Wait for the ALB to go.** The controller takes a minute or two to
   remove the ALB and its target groups, and the Gateway's absence in
   kubectl doesn't prove AWS is done. Read it from AWS by the tag the
   controller puts on everything it creates, not by name (the ALB's name is a
   truncated hash). Repeat until the output is empty, then stop the
   controller so it can't create anything during the delete:

   ```sh
   aws resourcegroupstaggingapi get-resources --region "$REGION" \
     --resource-type-filters elasticloadbalancing:loadbalancer elasticloadbalancing:targetgroup \
     --tag-filters "Key=elbv2.k8s.aws/cluster,Values=$CLUSTER" \
     --query 'ResourceTagMappingList[].ResourceARN'
   kubectl --context "$EKS_KUBE_CONTEXT" -n kube-system scale deployment/aws-load-balancer-controller --replicas=0
   ```

5. **Delete the cluster.** It reads the name and region from the file and
   runs for several minutes. It removes what eksctl created: the control
   plane, the node group, the VPC, its add-ons and the IAM service accounts
   it made.

   ```sh
   eksctl delete cluster -f infra/eks-cluster.yaml
   eksctl get cluster --region "$REGION"   # No clusters found
   ```

   If it stalls on the VPC, look for security groups the controller left
   and delete them, then run the delete again:

   ```sh
   aws ec2 describe-security-groups --region "$REGION" \
     --filters "Name=tag:elbv2.k8s.aws/cluster,Values=$CLUSTER" --query 'SecurityGroups[].GroupId'
   aws ec2 delete-security-group --region "$REGION" --group-id <id>
   ```

6. **Check for leftovers by cluster tag.** Each command should print `[]`:

   ```sh
   # Load balancers and target groups the controller left.
   aws resourcegroupstaggingapi get-resources --region "$REGION" \
     --resource-type-filters elasticloadbalancing:loadbalancer elasticloadbalancing:targetgroup \
     --tag-filters "Key=elbv2.k8s.aws/cluster,Values=$CLUSTER" \
     --query 'ResourceTagMappingList[].ResourceARN'
   # EBS volumes no instance holds: Retain PVs, or a delete that ran after the driver was gone.
   # The EBS CSI driver tags every volume it creates ebs.csi.aws.com/cluster=true. That tag
   # doesn't name the cluster, so check each volume's CSIVolumeName (the PV name) before deleting.
   aws ec2 describe-volumes --region "$REGION" \
     --filters Name=tag:ebs.csi.aws.com/cluster,Values=true Name=status,Values=available \
     --query 'Volumes[].[VolumeId, Tags[?Key==`CSIVolumeName`].Value | [0]]'
   # Only if the driver runs with a cluster id (the add-on's controller.k8sTagClusterId):
   aws ec2 describe-volumes --region "$REGION" \
     --filters "Name=tag:kubernetes.io/cluster/$CLUSTER,Values=owned" Name=status,Values=available \
     --query 'Volumes[].VolumeId'
   # Container Insights log groups, if you turned it on.
   aws logs describe-log-groups --region "$REGION" \
     --log-group-name-prefix "/aws/containerinsights/$CLUSTER/" --query 'logGroups[].logGroupName'
   ```

   Delete what they print:

   ```sh
   aws elbv2 delete-load-balancer --region "$REGION" --load-balancer-arn <arn>
   aws elbv2 delete-target-group --region "$REGION" --target-group-arn <arn>
   aws ec2 delete-volume --region "$REGION" --volume-id <id>
   aws logs delete-log-group --region "$REGION" --log-group-name <name>
   ```

The `AWSLoadBalancerControllerIAMPolicy` is account-level and survives the
cluster. An unused policy doesn't bill; delete it only if you won't stand the
cluster up again. Remove the stale context with
`kubectl config delete-context "$EKS_KUBE_CONTEXT"`.

### Known gaps on `eks`

`pnpm infra:eks` runs the whole stack against the guarded EKS context with
the profile above, reads no `.env`, prints no loopback URLs, and puts
Postgres on `gp3`. Everything it applies goes to that context, but some of it
was still written for kind:

- **NodePort Service.** `<name>-nodeport` with the pinned `nodePort` is
  applied on EKS too. Nothing maps it to loopback there, and eksctl's
  default security groups don't open node ports to the internet, so it is
  unused rather than exposed.
- **Gateway skip message.** If the Gateway API CRDs are missing, the deploy
  warns and says to run `scripts/install-nginx-gateway.sh`. On `eks`, follow
  steps 3-5 instead. The CRD check itself reads the eks connection's context
  and kubeconfig, not `kind-<name>`.
- **Image pulls.** The image is pushed to `EKS_REGISTRY` (default
  `ghcr.io/andysolomon`) for `EKS_ARCHITECTURE`. The stack adds no
  `imagePullSecret`, so the package must be public or the nodes must have
  pull access.
- **Installers.** `scripts/install-*.sh` (NGF, metrics-server, CNPG, Sealed
  Secrets, Argo CD) accept only `live` and `prod` and refuse an EKS context.
  With `postgres: true` the CNPG operator has to be installed on EKS by hand
  first, or the deploy fails on the unknown `Cluster` kind. Without
  metrics-server the HPA holds the 4-pod floor but shows `<unknown>/50%` and
  never scales to 5.
- **HTTP only.** The Gateway has one HTTP listener on port 80. There is no
  HTTPS listener or ACM certificate.

## Sealed Secrets

For a non-token secret that has to live in git, commit a SealedSecret: the
value encrypted to one cluster's key. Only the controller on that cluster can
turn it back into a Secret. `.env` and `infra/secrets.ts` stay the way the
stack loads `secretKeys` and the tunnel token; those Secrets, and the CNPG
ones, are not sealed.

Install the controller once per cluster. The script applies the pinned
[v0.41.2](https://github.com/bitnami-labs/sealed-secrets/releases/tag/v0.41.2)
`controller.yaml` (checked against its sha256) into `kube-system` and waits
for the rollout. It passes `--context` to every kubectl call and never uses
the current context.

```sh
scripts/install-sealed-secrets.sh --stage prod   # kind-${PROD_KIND_CLUSTER:-prod} only
scripts/install-sealed-secrets.sh                # this app's live cluster (KUBE_CONTEXT in scripts/app.env)
```

`--stage prod` follows the deploy's rule: the context is
`kind-<PROD_KIND_CLUSTER>`, and a different `PROD_KUBE_CONTEXT` or
`--context` (`kind-readaloud`, `kind-miniplan`, anything else) exits 1 before
anything is downloaded or applied. A missing context also exits 1; the script
does not create a cluster.

Seal with [`kubeseal`](https://github.com/bitnami-labs/sealed-secrets/releases/tag/v0.41.2)
0.41.2, the controller's version. The plaintext goes in a
`*.plaintext.yaml` file, which `.gitignore` ignores; the `*.sealed.yaml`
output is not ignored and is the only file you commit.

```sh
mkdir -p secrets/kind-prod
(umask 077 && kubectl create secret generic mockforce-sealed -n mockforce \
  --from-file=API_KEY=/path/outside/the/repo --dry-run=client -o yaml \
  > secrets/kind-prod/mockforce-sealed.plaintext.yaml)
kubeseal --context kind-prod --controller-namespace kube-system \
  --controller-name sealed-secrets-controller --format yaml \
  < secrets/kind-prod/mockforce-sealed.plaintext.yaml \
  > secrets/kind-prod/mockforce-sealed.sealed.yaml
rm secrets/kind-prod/mockforce-sealed.plaintext.yaml

kubectl --context kind-prod apply -f secrets/kind-prod/mockforce-sealed.sealed.yaml
kubectl --context kind-prod -n mockforce get secret mockforce-sealed
git check-ignore -v secrets/kind-prod/mockforce-sealed.sealed.yaml   # prints nothing: not ignored
git add secrets/kind-prod/mockforce-sealed.sealed.yaml
```

`--from-literal=KEY=value` works too, but the value lands in shell history.
Use a name other than `<app>-env` and `<app>-tunnel`, which the stack owns.
The stack does not apply sealed files or mount this Secret into the app;
apply it with kubectl as above.

- **Per cluster.** A SealedSecret decrypts only on the cluster whose key
  sealed it. The live cluster, the shared prod cluster, and an EKS cluster
  each seal their own copy from the same plaintext, so keep one directory per
  context. Do not copy a sealed file to another cluster.
- **Bound to name and namespace.** kubeseal's default (strict) scope ties the
  ciphertext to `metadata.name` and `metadata.namespace`. Renaming or moving
  the Secret needs a new seal.
- **The key dies with the cluster.** The controller keeps its private key as
  a Secret in `kube-system` on that cluster. `kind delete cluster` deletes it,
  and every sealed file for that cluster can no longer be decrypted. After
  recreating the cluster, install the controller again and re-seal from the
  source values. A backup of that key is a plaintext private key: it never
  goes in git.

## Postgres (opt-in)

With `postgres: true` in `infra/app.config.ts`, the stack applies one
[CloudNativePG](https://cloudnative-pg.io/) `Cluster` named `postgres` in the
app namespace (`infra/postgres.ts`): one instance, a 1Gi PVC, database
`appdb` owned by `appuser`. The spec names no password. The operator
generates one and writes it to Secret `postgres-app` in the same namespace.
The default is `false`, and the stack applies nothing for Postgres. The app
reads that Secret only with `database: true` (below). On kind the `Cluster` names no
StorageClass, so the PVC gets the cluster default (`standard`). On `eks` it
asks for `gp3` (`spec.storage.storageClass`), which the EKS runbook creates.

The `Cluster` kind comes from the operator, so install it first, once per
cluster. `pnpm infra:up` and `pnpm infra:prod` never run this:

```sh
scripts/install-cnpg.sh live   # this app's live cluster (KUBE_CONTEXT in scripts/app.env)
scripts/install-cnpg.sh prod   # kind-${PROD_KIND_CLUSTER:-prod} only
```

The script downloads the pinned
[v1.29.1](https://github.com/cloudnative-pg/cloudnative-pg/releases/tag/v1.29.1)
`cnpg-1.29.1.yaml`, checks it against its sha256, applies it with
`kubectl apply --server-side`, and waits for `cnpg-controller-manager` in
`cnpg-system`. Every kubectl call passes `--context`. `prod` follows the stage
guard: `PROD_KUBE_CONTEXT` must be exactly `kind-<PROD_KIND_CLUSTER>`, and
`kind-readaloud`, `kind-miniplan` or any other name exits 1 before anything is
downloaded or applied. A context missing from the kubeconfig also exits 1.

On `live` the cluster has to exist before the operator can go on it. Run
`pnpm infra:up` once with `postgres: false`, install the operator, then set
`postgres: true` and run `pnpm infra:up` again. With `postgres: true` and no
operator, the deploy fails because the API server doesn't know the `Cluster`
kind.

Check it. Print the Secret's key names, never its values:

```sh
ctx=kind-mockforce ns=mockforce   # or kind-prod and the app's namespace
kubectl --context "$ctx" get crds | grep clusters.postgresql.cnpg.io
kubectl --context "$ctx" -n "$ns" get cluster postgres     # STATUS Cluster in healthy state, PRIMARY postgres-1
kubectl --context "$ctx" -n "$ns" get secret postgres-app -o jsonpath='{.data}' | jq keys
kubectl --context "$ctx" -n "$ns" get pvc postgres-1       # 1Gi, Bound
```

The data lives on PVC `postgres-1`, not in the pod. Deleting the pod
(`kubectl --context "$ctx" -n "$ns" delete pod postgres-1`) brings back a new
`postgres-1` on the same PVC with the rows intact. Deleting the `Cluster`
(`postgres: false` and deploy, or `pnpm infra:prod:down`) deletes the PVC and
the data with it. `pnpm infra:down` deletes the whole live cluster. There are
no backups and no second instance.

### The app's database settings

`database: true` in `infra/app.config.ts` hands the serving container the
Cluster's endpoint and login (`containerEnv` in `infra/workload.ts`). It needs
`postgres: true`; `database: true` alone fails when the config loads. The
default is `false`, and then the container has no `DB_` variables and reads no
Secret, so a default deploy needs no operator.

| Variable | Value |
| --- | --- |
| `DB_HOST` | `postgres-rw`, the operator's Service for the primary |
| `DB_PORT` | `5432` |
| `DB_NAME` | `appdb` |
| `DB_USER` | `secretKeyRef` Secret `postgres-app`, key `username` |
| `DB_PASSWORD` | `secretKeyRef` Secret `postgres-app`, key `password` |

The password is a reference, so it is never in the manifest, in
`infra/argocd/`, or in Alchemy state. Don't also put a `DB_` name in `env` or
`secretKeys`; the config refuses that. The server parses the five values into
`config.database` (`apps/server/src/config.ts`) and doesn't connect: `/readyz`
does not depend on Postgres. Until the `Cluster` has written `postgres-app`,
a new pod waits in `CreateContainerConfigError`, so turn `database` on in the
same deploy as `postgres` or after it.

Check it without printing the password:

```sh
kubectl --context "$ctx" -n "$ns" exec deploy/"$ns" -- env | grep ^DB_ | sed 's/PASSWORD=.*/PASSWORD=<redacted>/'
```

## Draining a node

`infra/kind-multinode.yaml` is a kind cluster with one control-plane and two
workers, for rehearsing node maintenance. `pnpm infra:up` and
`pnpm infra:prod` never create it, and the shared cluster stays the one-node
`infra/kind-prod.yaml`. The app goes into it with stage `prod`, which deploys
into an existing kind cluster named by `PROD_KIND_CLUSTER`.

Create it with a name that is not `prod`, `readaloud` or `miniplan`:

```sh
n=drill
kind create cluster --name "$n" --config infra/kind-multinode.yaml
kubectl --context "kind-$n" get nodes   # <n>-control-plane, <n>-worker, <n>-worker2, all Ready
```

kind taints the control-plane `NoSchedule`, so the app runs on the two
workers. `kind create cluster` also makes `kind-$n` kubectl's current context.

Registry. Stage `prod` pushes the image to `PROD_REGISTRY`, and the nodes pull
it from there. The default `ghcr.io/andysolomon` works on this cluster too
(`docker login ghcr.io`, public package), but it publishes every rehearsal
build. A local registry keeps them on this machine. The cluster config
already points containerd at `/etc/containerd/certs.d`. Start a registry on
the `kind` network and give each node a `hosts.toml` for it (kind's
[local registry](https://kind.sigs.k8s.io/docs/user/local-registry/) recipe,
the one Alchemy uses on `live`):

```sh
reg_port=5001   # any free port
docker run -d --name "$n-registry" -p "127.0.0.1:$reg_port:5000" --network kind registry:3
for node in $(kind get nodes --name "$n"); do
  docker exec "$node" mkdir -p "/etc/containerd/certs.d/localhost:$reg_port"
  printf '[host."http://%s:5000"]\n' "$n-registry" |
    docker exec -i "$node" cp /dev/stdin "/etc/containerd/certs.d/localhost:$reg_port/hosts.toml"
done
```

Deploy. Alchemy keeps state per checkout and stage, in
`infra/.alchemy/state/<stackName>/prod`. A checkout that has deployed to the
shared cluster would overwrite that state with this cluster's, so deploy from
a separate checkout (`git worktree add`, or a copy). In that checkout only,
set `replicas: 3` and `strategy: 'RollingUpdate'` in `infra/app.config.ts`.
At 2 or more replicas the stack adds the PodDisruptionBudget, here
`minAvailable: 2`. `RollingUpdate` also adds the HorizontalPodAutoscaler with
`minReplicas: 3`, so the drain starts from three pods.

```sh
cd infra
export PROD_KIND_CLUSTER="$n" PROD_REGISTRY="localhost:$reg_port"
../scripts/with-docker.sh pnpm exec alchemy deploy --stage prod --yes
cd ..
ns=mockforce   # the name in infra/app.config.ts
kubectl --context "kind-$n" -n "$ns" rollout status deploy/"$ns"
kubectl --context "kind-$n" -n "$ns" get pods -o wide   # NODE: which worker runs each pod
kubectl --context "kind-$n" -n "$ns" get pdb            # MIN AVAILABLE 2, ALLOWED DISRUPTIONS 1
```

`pnpm infra:prod` with the same exports also works and asks before it
applies. On Apple silicon add `PROD_ARCHITECTURE=arm64`. The scheduler
usually splits three pods 2 and 1 across the workers, but the stack sets no
spread constraint or anti-affinity, so all three can land on one. The drain
is safe either way: the PDB lets it evict one pod at a time, and each
replacement starts on the other worker.

Watch `/healthz` in a second terminal (set `n` and `ns` there too). Curl the
NodePort on the control-plane node, which is never drained. kube-proxy there
forwards to pods on either worker. A `kubectl port-forward` is pinned to one
pod and breaks when that pod is evicted. The cluster has no
`extraPortMappings`, so the loop runs inside the node container. On Linux
the host can curl `$cp_ip` directly. It stops after three minutes and prints
the counts:

```sh
node_port=$(kubectl --context "kind-$n" -n "$ns" get svc "$ns-nodeport" -o jsonpath='{.spec.ports[0].nodePort}')
cp_ip=$(kubectl --context "kind-$n" get node "$n-control-plane" -o jsonpath='{.status.addresses[?(@.type=="InternalIP")].address}')
docker exec -e URL="http://$cp_ip:$node_port/healthz" "$n-control-plane" bash -c '
  ok=0; failed=0; end=$((SECONDS + 180))
  while [ $SECONDS -lt $end ]; do
    if curl -fsS -o /dev/null --max-time 2 "$URL"; then ok=$((ok + 1)); else failed=$((failed + 1)); fi
    sleep 0.2
  done
  echo "ok=$ok failed=$failed"'
```

Drain a worker, but not the one running a single Postgres primary (below):

```sh
kubectl --context "kind-$n" -n "$ns" get pod postgres-1 -o wide   # only with postgres: true
worker="$n-worker"   # or "$n-worker2": whichever does not run postgres-1
kubectl --context "kind-$n" drain "$worker" --ignore-daemonsets --delete-emptydir-data --timeout=5m
kubectl --context "kind-$n" -n "$ns" get pods -o wide   # every app pod on the other worker
kubectl --context "kind-$n" uncordon "$worker"
```

While a replacement starts, the drain prints `Cannot evict pod as it would
violate the pod's disruption budget` and `will retry after 5s`. That is the
PDB keeping two pods Ready. The drain finishes with `node/<worker> drained`.
Uncordon lets pods schedule there again but does not move running ones back.
`kubectl --context "kind-$n" -n "$ns" rollout restart deploy/"$ns"` spreads
them again.

The loop should show no failures. The serving container has a 5-second
`preStop` sleep (`infra/workload.ts`), so an evicted pod keeps answering until
kube-proxy has stopped sending it new connections, and only then gets SIGTERM.
Without it, a refused connection or a 2-second timeout showed up at an eviction
on most drains in the rehearsal for this runbook.

Skip the Postgres node. With `postgres: true` there is one CloudNativePG
instance, `postgres-1`, and draining its node is a database outage. CNPG puts
PDB `postgres-primary` (`minAvailable: 1`) on the primary, so with one
instance `kubectl drain` retries that eviction until `--timeout` and leaves
the node cordoned. Uncordon it. Forcing the eviction (deleting the pod, or
`--disable-eviction`) stops the database. kind's `standard` StorageClass
(local-path) pins PVC `postgres-1` to that node, so the pod can't start on
the other worker. It waits until that node is uncordoned. Maintenance on that
node needs a second instance first.

Clean up from the same checkout, with the same exports:

```sh
(cd infra && ../scripts/with-docker.sh pnpm exec alchemy destroy --stage prod --yes)
kind delete cluster --name "$n"
docker rm -f "$n-registry"
kubectl config get-contexts   # kind-$n is gone; pick your usual context with kubectl config use-context
```

Then remove the separate checkout.

## Argo CD (opt-in)

`pnpm infra:up` and `pnpm infra:prod` never install Argo CD. It is a separate
step per cluster. `deploy` in `infra/app.config.ts` decides who applies the
app objects, on every stage:

- `deploy: 'alchemy'` (the template default): the stack applies everything,
  as in "What the stack creates". Argo CD, if installed, reconciles nothing of
  this app.
- `deploy: 'argocd'`: the stack stops applying the serving Deployment (`App`),
  the Gateway, the HTTPRoute, the HPA and the PDB, and builds no image. Argo CD
  applies them from `infra/argocd/<stage>/`. The stack keeps the rest.

| Object | `alchemy` | `argocd` |
| --- | --- | --- |
| Namespace | stack | stack (the Application does not create it) |
| Serving Deployment, Gateway, HTTPRoute, HPA, PDB | stack | Argo, from `infra/argocd/<stage>/` |
| Image publisher (`Image`) | stack | none: the pods pull CI's GHCR image |
| ServiceAccount `<name>` | stack | stack |
| ClusterIP `Service`, `NodePort` | stack | stack |
| Tunnel, `TunnelMetrics`, Secrets, Postgres | stack | stack |

Why that split (`infra/deploy-mode.ts`):

- The tunnel token is not in git, so the tunnel stays on the stack. The
  NodePort stays so loopback answers without a git round trip. Neither is in
  the Application path, and Argo tracks what it applied by annotation and
  prunes only that, so prune never deletes them.
- The ClusterIP Service stays too. The HTTPRoute and the quick tunnel's
  `--url` both name it, and it selects the serving pods by label, so it does
  not care who owns the Deployment. Both Services start answering when Argo's
  pods are Ready.
- The ServiceAccount stays so a pull secret never has to go to git.
- Nothing is built. The Deployment runs the image CI pushed
  (`ghcr.io/<repo owner>/<name>:<sha>`, see CI image), pinned by
  `imageTag` in `infra/argocd/source.json`. The package must be public, and
  the cluster must reach `ghcr.io`. `PROD_IMAGE` is refused in this mode.

`infra/argocd/` is generated from the stack's own builders by
`infra/render-argocd.ts`, so both modes apply the same objects:

```sh
node infra/render-argocd.ts               # after changing app.config.ts, a profile or a builder
node infra/render-argocd.ts --sha <sha>   # pin CI's image for a default-branch commit
node infra/render-argocd.ts --check       # exit 1 when a file is stale
```

`pnpm test` fails when a committed file differs from what the builders
render (`infra/argocd.test.ts`). Commit the result: Argo reads
`repoURL` at `targetRevision` (both in `source.json`) from GitHub, not this
checkout. To try a branch, set `targetRevision` to it and re-render. A repo
made from this template changes `repoURL`, which also changes the GHCR owner.
With `secretKeys`, the Deployment reads Secret `<name>-env`; set the values in
`.env` (or the shell on prod) before the deploy, or its pods cannot start.

Install Argo CD v3.4.3 server-side into namespace `argocd`:

```sh
scripts/install-argocd.sh live   # context from scripts/app.env (kind-mockforce)
scripts/install-argocd.sh prod   # context kind-${PROD_KIND_CLUSTER:-prod}
```

Every kubectl call passes `--context`, so the current context does not
matter. `prod` follows the stage guard above: `PROD_KUBE_CONTEXT` must be
exactly `kind-<PROD_KIND_CLUSTER>`, and `kind-readaloud`, `kind-miniplan` or
any other name exits non-zero before anything is applied. A context missing
from the kubeconfig also stops it. The script creates the namespace, runs
`kubectl apply --server-side -n argocd -f` on the upstream `install.yaml`,
and waits for the Deployments and the application controller.

Hand the app to Argo. Set `deploy: 'argocd'`, deploy the stack (it removes
its own serving Deployment, Gateway, HTTPRoute, HPA and PDB, so the app is
down until Argo syncs), then apply the stage's Application:

```sh
ctx=kind-mockforce   # or kind-prod
pnpm --filter ./infra run up    # live; or pnpm infra:prod (the full pnpm infra:up waits on a Gateway Argo has not applied yet)
kubectl --context "$ctx" apply -f infra/argocd/live-application.yaml   # or prod-application.yaml
kubectl --context "$ctx" -n argocd get application mockforce            # SYNC STATUS Synced, HEALTH Healthy
pnpm smoke
```

`syncPolicy.automated` has `prune: true` and `selfHeal: true`. A hand edit
inside the path is reverted, and the stack's tunnel survives it:

```sh
kubectl --context "$ctx" -n mockforce scale deploy/mockforce --replicas=3
kubectl --context "$ctx" -n mockforce get deploy -w   # mockforce back to 1; mockforce-tunnel still there with publish: quick
```

Back to `alchemy`: delete the Application first (its finalizer deletes what
it synced, never the stack's objects), then set `deploy: 'alchemy'` and
deploy. Run `alchemy destroy` only after deleting the Application, or Argo
keeps retrying into a namespace that is gone.

Log in once, change the admin password, then delete the bootstrap Secret.
`argocd-initial-admin-secret` holds the first admin password in a
well-known Secret; Argo does not need it after the change. This uses the
[argocd CLI](https://argo-cd.readthedocs.io/en/stable/cli_installation/):

```sh
kubectl --context "$ctx" -n argocd port-forward svc/argocd-server 8081:443 &
kubectl --context "$ctx" -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d; echo
argocd login 127.0.0.1:8081 --username admin --insecure   # paste that password
argocd account update-password                            # current, then new
kubectl --context "$ctx" -n argocd delete secret argocd-initial-admin-secret
```

The UI is at https://127.0.0.1:8081 while the port-forward runs (self-signed
certificate, hence `--insecure`).
