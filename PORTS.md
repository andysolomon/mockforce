# Ports

One host port, one node port, and one registry port per app, plus a gateway
host port and gateway node port for the NGINX Gateway Fabric data plane.
Mockforce also binds two more loopback pairs on stage `live`: the Salesforce
Pub/Sub API gRPC port and the Garage S3 API. Two kind clusters cannot share a
registry port or a host port. Those ports are for stage `live`, which creates
a cluster per app. Stage `prod` reuses one kind cluster and does not bind a
host port or a local registry port. Node ports are still cluster-wide on that
shared cluster, so keep them unique.

| App | Host | NodePort | Registry | Gateway host | Gateway NodePort | gRPC host | gRPC NodePort | S3 host | S3 NodePort | Tailscale HTTPS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| arc-reader | 4179 | 30179 |  |  |  |  |  |  |  |  |
| high-school-outlook | 4180 | 30180 |  |  |  |  |  |  |  | 8470 |
| roll-call | 4190 | 30190 | 5011 |  |  |  |  |  |  |  |
| mockforce (this template) | 4220 | 30220 | 5040 | 4300 | 30300 | 4221 | 30221 | 4222 | 30222 | 8443 |
| miniplan | 4210 | 30210 | 5030 |  |  |  |  |  |  |  |
| T3 Code |  |  |  |  |  |  |  |  |  | 443 reserved |

`nodePort = hostPort + 26000`. Node ports have to sit between 30000 and 32767,
so keep host ports in the 41xx–62xx range. `registryPort = hostPort + 820`
for this series (4200 becomes 5020). Pick the next free host port, usually the
next ten, and pass it to `pnpm init:app`.

`gatewayHostPort = hostPort + 80` and `gatewayNodePort = hostPort + 26080`
(4200 becomes 4280 and 30280). kind binds the gateway host port to
`127.0.0.1` on stage `live`, and `scripts/install-nginx-gateway.sh live` pins
the data plane's listener port 80 to the gateway node port. With host ports
ten apart, `hostPort + 80` is the host port eight rows down, so a gateway pair
can land on another app's host and node port (4200's gateway is 4280/30280,
which an app at 4280 would also want). Check both columns before you pick a
host port, and pass `--gateway-host-port` and `--gateway-node-port` to
`pnpm init:app` when the default is taken.

## gRPC and S3 (Mockforce)

Inside the pod Mockforce serves the Pub/Sub API on 7443 (`GRPC_PORT`) and
Garage serves S3 on 3900. Neither of those numbers is bound on the host: 7443
is what `pnpm dev` binds on your machine, so a kind mapping on 7443 would make
the dev server and the cluster fight over it. Instead they take the next two
ports in the app's band of ten:

- gRPC: `grpcHostPort = hostPort + 1` (4221), `grpcNodePort = nodePort + 1` (30221)
- S3: `s3HostPort = hostPort + 2` (4222), `s3NodePort = nodePort + 2` (30222),
  only mapped with `garage: true`

`pnpm init:app` derives them the same way (`--grpc-host-port`,
`--grpc-node-port`, `--s3-host-port`, `--s3-node-port` override). kind binds
host ports when it creates the cluster, so changing any of them (or upgrading
a cluster created before these mappings existed) replaces the `live` cluster
on the next `pnpm infra:up`.

Tailscale port 443 is reserved for T3 Code. Do not serve another app there.
High School Outlook already uses 8470. This template uses 8443, which is
tailnet-only (`scripts/tailscale-serve.sh`), not Funnel.
