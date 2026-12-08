# sadbox on Kubernetes (EKS)

One sadbox instance = **one pod**: the supervisor and the Cloud Hypervisor
processes for every project VM live in it, and each project is a microVM on the
node's `/dev/kvm`. There is exactly one replica; the data volume and the VMs
belong to that pod. Multi-instance means one of these per node/subdomain, not
`replicas: 2`.

This was Phase 1 in [`docs/research/20-eks.md`](../../docs/research/20-eks.md).
The KVM node itself is Phase 0, in
[`spikes/i-eks/`](../../spikes/i-eks/README.md): prove `/dev/kvm` and measure
the disk before installing this.

```
Ingress sadbox.example.com ─┐
Ingress *.sadbox.example.com┴─→ Service sadbox ─→ pod
                                                   ├─ supervisor (7070, 7072)
                                                   ├─ Cloud Hypervisor × N  (VMs, no NIC)
                                                   └─ /data PVC: SQLite, base disk, VM disks
```

## What you need

| Thing | Why |
|---|---|
| A node pool with KVM | nested virt on C8i/M8i/R8i, or a `.metal` node. Fargate and Graviton virtual nodes have none. |
| `sadbox` image | `linux/amd64` or `linux/arm64`, matching the pool |
| Prebuilt base disk | the pod has no Docker daemon, so it does not build one |
| Wildcard DNS + TLS (optional) | named routes `<name>.<domain>`; without it, only the UI |
| A KVM device plugin (or privileged mode) | to hand `/dev/kvm` to the pod |

### 1. Label the KVM node

The manifests select `sadbox.io/vm-host=true` and tolerate the same taint:

```sh
kubectl label node <name> sadbox.io/vm-host=true
kubectl taint node <name> sadbox.io/vm-host=true:NoSchedule
```

How to create the pool (launch template with
`CpuOptions.NestedVirtualization=enabled`) is in
[`spikes/i-eks/README.md`](../../spikes/i-eks/README.md#getting-a-kvm-node-pool).

### 2. KVM device plugin

```sh
kubectl apply -f https://raw.githubusercontent.com/kvaps/kvm-device-plugin/master/deploy/kvm-device-plugin.yaml
```

Then `MODE=device-plugin` (the default) requests `kvaps/kvm`. If you would
rather not run a plugin, `MODE=privileged` uses a privileged pod and a
`hostPath` on `/dev/kvm` — simpler, and it works, but the scheduler no longer
knows which nodes have KVM. Either way the node is dedicated: a pod with
`/dev/kvm` can run any VM.

### 3. Get the supervisor image

Releases publish `ghcr.io/<owner>/sadbox:<tag>` as a multi-arch manifest
(`linux/amd64` + `linux/arm64`) from the tagged commit by
[`.github/workflows/image.yml`](../../.github/workflows/image.yml). Use that tag
as `IMAGE`. Pin the tag or digest: `imagePullPolicy: IfNotPresent` will not pull
a moving `:latest`.

To build your own (a fork, or a private registry), from the repository root:

```sh
docker buildx build --platform linux/amd64 \
  -t ghcr.io/<you>/sadbox:vX.Y.Z --push .
```

GHCR packages start **private**; make the image public or add an
`imagePullSecret` to the StatefulSet (the base-disk Job pulls its artifact with
ORAS — see step 4).

### 4. Get the base disk artifact

The guest rootfs is a release artifact, not something the pod builds. Each
release publishes one, built from the tagged commit by
[`.github/workflows/base-disk.yml`](../../.github/workflows/base-disk.yml):

```
ghcr.io/<owner>/sadbox-base:vX.Y.Z-amd64
```

The tag carries the architecture — a disk boots one arch's Cloud Hypervisor and
holds one arch's guest binaries. Use that ref as `BASE_DISK_ARTIFACT`. GHCR
packages start **private**: either make the package public after the first push,
or give the base-disk Job a docker config to pull with:

```sh
kubectl -n sadbox create secret generic ghcr-oras \
  --from-file=config.json="$HOME/.docker/config.json"
```

and mount it at `/root/.docker/config.json` with `subPath: config.json` in
`base-disk-job.yaml`. The StatefulSet pulls only the supervisor image, so it
uses an ordinary `imagePullSecret` if your registry needs one.

For another architecture, or a fork's own registry, build and publish one from
the **same version**:

```sh
SADBOX_DATA=/tmp/sadbox-artifact sadbox setup
./scripts/push-base-disk.sh \
  ghcr.io/<you>/sadbox-base:vX.Y.Z-arm64 \
  /tmp/sadbox-artifact/kvm/images/sadbox-base_latest
```

`push-base-disk.sh` pushes `rootfs.ext4` and `meta.json` as an OCI artifact and
then pulls it back to check the round trip. An arm64 disk needs an arm64 host
with `/dev/kvm`; GitHub's arm64 runners have none, which is why the release
workflow only builds amd64 today.

`meta.json` carries the recipe hash of that version. The supervisor runs with
`SADBOX_SKIP_IMAGE_BUILD=1`, never builds, and **refuses** a disk whose recipe
does not match the running binary — the error says so. That also means the
tool pins under Settings → Base image must stay at the values the artifact was
built with (the defaults).

## Install

```sh
cd packaging/eks
export IMAGE=ghcr.io/<you>/sadbox:vX.Y.Z
export SADBOX_HOST=sadbox.example.com
export SADBOX_PASSWORD='a-long-password'
export BASE_DISK_ARTIFACT=ghcr.io/<you>/sadbox-base:vX.Y.Z-amd64
export STORAGE_CLASS=gp3            # your EBS class
export ROUTE_DOMAIN=sadbox.example.com   # or "" for the UI only
export CLUSTER_ISSUER=letsencrypt   # omit if you supply TLS secrets yourself

./install.sh install
```

That applies the namespace, the password Secret, the PVC, the base-disk Job
(waited for), the StatefulSet, the Service, the Ingresses and the egress
NetworkPolicy. `./install.sh render` writes the manifests to `./rendered`
without applying anything.

Variables: `NAMESPACE`, `IMAGE`, `SADBOX_HOST`, `SADBOX_PASSWORD`,
`ROUTE_DOMAIN`, `STORAGE_CLASS`, `DATA_SIZE` (200Gi), `INGRESS_CLASS` (nginx),
`CLUSTER_ISSUER`, `TLS_SECRET`, `ROUTE_TLS_SECRET`, `MODE`
(`device-plugin`|`privileged`), `CPU_REQUEST` (4), `MEMORY_REQUEST` (8Gi),
`BASE_DISK_ARTIFACT`, `ORAS_IMAGE`.

### DNS and TLS

| Host | Goes to |
|---|---|
| `SADBOX_HOST` | the UI/API |
| `*.<ROUTE_DOMAIN>` | the named-routes listener (`7072`) |

Both need a certificate. cert-manager with a DNS-01 issuer is the usual way to
get a wildcard; otherwise create the two TLS secrets yourself and skip
`CLUSTER_ISSUER`. The Ingress annotations are for ingress-nginx; on the AWS Load
Balancer Controller, set `alb.ingress.kubernetes.io/target-type: ip` and an idle
timeout instead — the terminal WebSocket and the vitals SSE stream need long
timeouts and buffering off.

## What works, and what does not

| Works | Notes |
|---|---|
| UI, API, terminals, editor, vaults | through the UI Ingress; sessions are cookies, HTTPS recommended |
| Named routes | the Kubernetes-native way to expose an app in a VM; wildcard DNS/TLS |
| Project links | carried by the supervisor, no cluster networking involved |
| Egress proxy, vaults, agent logins/history | unchanged; VMs still have no NIC |
| Graceful stop | `SADBOX_STOP_VMS_ON_EXIT=1` + 180 s grace: SIGTERM powers each VM off and syncs its disk |

| Not there | Why |
|---|---|
| Port forwards for outside access | a forward is an arbitrary host port; there is no Service/Ingress for it. Use named routes. In-cluster they are still reachable at `podIP:port`. |
| `sadbox setup` / `sadbox update` in the pod | no Docker; the image and the disk are release artifacts |
| Horizontal scaling | one supervisor owns the SQLite DB and the VMs. One instance per pod/node. |
| Zero-downtime upgrades | a rollout stops the VMs (disks are kept). The fleet split in the research note is the eventual answer. |
| Liveness restarts | deliberately none: a busy supervisor is not a dead one |

## Operations

```sh
kubectl -n sadbox logs statefulset/sadbox -f
kubectl -n sadbox exec statefulset/sadbox -- sadbox doctor
kubectl -n sadbox rollout restart statefulset/sadbox   # stops VMs, keeps disks
```

- **Upgrade:** push the new image *and* the matching base-disk artifact. Scale the
  supervisor down first (`kubectl -n sadbox scale statefulset/sadbox --replicas=0`)
  so the `ReadWriteOnce` volume is free, run `./install.sh base-disk`, then set
  the new image and scale back to 1. The old pod gets SIGTERM, stops its VMs,
  and the new one starts them as stopped projects (start them from the UI).
  The recipe check fails if the disk and the binary are from different versions.
- **Backups:** everything is under `/data` (SQLite, `backups/`). Use EBS
  snapshots or your CSI's snapshot feature; the supervisor already takes workdir
  and DB backups on its own schedule.
- **Sizing:** `CPU_REQUEST`/`MEMORY_REQUEST` should cover the sum of the VMs you
  expect (default 2 vCPU / 2 GiB each) plus the supervisor. The scheduler
  cannot see inside Cloud Hypervisor, so overcommitting is invisible until the
  node runs out.
- **Node drain** stops the pod and therefore the VMs. There is no second
  replica; a `PodDisruptionBudget` cannot save it. Plan drains.
- **Volume:** EBS gp3 is the safe default; instance-store NVMe is faster and
  ephemeral. Never EFS — SQLite and sparse VM disks do not belong on NFS.

## Security

- A pod with `/dev/kvm` can run arbitrary VMs on the node: dedicated pool,
  taint, and only this workload on it. Do not schedule untrusted tenants there.
- The egress NetworkPolicy excludes private ranges and the metadata endpoint;
  adjust it if your internet egress goes through a private address.
- The pod currently runs as root (the image's default), like the compose
  deployment. Running as uid 1000 works when the device plugin grants `/dev/kvm`
  and the volume is owned accordingly; it also lets virtiofsd map ids without
  `translate-uid` — a hardening step, not done here.
- The sign-in password is a Secret. The vault's key material still lives on the
  PVC (a k8s Secret/KMS-backed KEK is a backlog item).
