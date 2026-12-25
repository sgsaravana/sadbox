# sadbox on Kubernetes (EKS)

One sadbox instance is **one pod**: the supervisor and every project's Cloud
Hypervisor process live in it, and each project is a microVM on the node's
`/dev/kvm`. There is exactly one replica; the data volume and the VMs belong to
that pod. Multiple instances mean one release per node/subdomain — not
`replicas: 2`.

```
Ingress sadbox.example.com ─┐
Ingress *.sadbox.example.com┴─→ Service sadbox ─→ pod
                                                   ├─ supervisor (7070, 7072)
                                                   ├─ Cloud Hypervisor × N  (VMs, no NIC)
                                                   └─ /data PVC: SQLite, base disk, VM disks
```

There are two install paths: the manifests in [`k8s/`](k8s) driven by
[`install.sh`](install.sh), and the Helm chart in [`chart/`](chart). Both build
the same objects; the chart adds values, existing-volume/secret support, and a
first-install disk Job. Pick one — do not mix them on the same release.

> **Use an EKS-capable release.** The image and disk must come from a tag that
> contains the Kubernetes work (`v0.9.0` or later, or a pre-release cut from
> `main`). The `v0.8.3` artifacts predate it: that image has no `/api/health`,
> no `SADBOX_SKIP_IMAGE_BUILD` and no graceful shutdown, so the readiness probe
> and project creation fail. Check:
>
> ```sh
> docker run --rm ghcr.io/<owner>/sadbox:vX.Y.Z sadbox version   # → vX.Y.Z's version
> ```

## What you need

| Thing | Why |
|---|---|
| A node pool with KVM | nested virt on C8i/M8i/R8i, or a `.metal` node. Fargate, Graviton virtual nodes and EKS Auto Mode have none. |
| Supervisor image | `linux/amd64` or `linux/arm64`; releases publish both |
| Prebuilt base disk | the pod has no Docker daemon, so it never builds one |
| KVM device plugin (or privileged mode) | to hand `/dev/kvm` to the pod |
| A `ReadWriteOnce` volume | EBS gp3 (safe) or instance-store NVMe (fast, ephemeral). Never EFS. |
| EBS CSI driver | provides that volume; the runbook installs the add-on and a `gp3` class |
| Ingress + DNS/TLS | the UI; a wildcard host is needed only for named routes |

## 1. A KVM node pool

The pool must be Intel **C8i/M8i/R8i with nested virtualization enabled**, or a
`.metal` node. Fargate, Graviton virtual instances and EKS Auto Mode expose no
KVM.

### Nested virtualization (x86)

`CpuOptions` is fixed when the instance launches, so it belongs on a launch
template:

```sh
aws ec2 create-launch-template \
  --launch-template-name sadbox-kvm \
  --version-description "nested virt for sadbox" \
  --launch-template-data '{
    "InstanceType": "c8i.2xlarge",
    "CpuOptions": { "NestedVirtualization": "enabled" }
  }'
```

Then a managed node group that uses it (the launch template has no ImageId, so
`--ami-type` supplies the EKS image):

```sh
aws eks create-nodegroup \
  --cluster-name "$CLUSTER" \
  --nodegroup-name sadbox-kvm \
  --node-role "arn:aws:iam::<account>:role/<EKSNodeRole>" \
  --subnets <subnet-a> <subnet-b> \
  --launch-template name=sadbox-kvm,version=1 \
  --ami-type AL2023_x86_64_STANDARD \
  --capacity-type ON_DEMAND \
  --scaling-config minSize=1,maxSize=1,desiredSize=1 \
  --labels '{"sadbox.io/vm-host":"true"}' \
  --taints '[{"key":"sadbox.io/vm-host","value":"true","effect":"NO_SCHEDULE"}]'
```

If your CLI version rejects `--taints`, add it after the node joins — and
remember that a replacement node will need it again, so prefer the node-group
setting or a launch-template user-data that applies it:

```sh
kubectl taint node -l sadbox.io/vm-host=true sadbox.io/vm-host=true:NoSchedule
```

**Bare metal** (`c8i.metal-24xl` for x86, `c8g.metal-24xl` for arm64) needs no
nesting: label and taint it the same way. Those are self-managed/Karpenter
nodes; the arm64 disk is not published yet.

### Prove KVM before installing

The AMI's kernel is the unknown: a nested-virt instance is useless if
`kvm_intel` is not available. Check before going further:

```sh
kubectl apply -n default -f packaging/eks/k8s/kvm-check.yaml
kubectl -n default logs -l app=sadbox-kvm-check
# → SADBOX_KVM_OK
kubectl -n default delete -f packaging/eks/k8s/kvm-check.yaml
```

`SADBOX_KVM_MISSING` (or a pod stuck in `ContainerCreating` with a CharDevice
mount error) means the AMI has no KVM. Use a custom AL2023 AMI with the module,
or a metal node. The fuller Phase 0 boot and disk-I/O test is in
[`spikes/i-eks/`](../../spikes/i-eks/README.md).

## 2. Give the pod `/dev/kvm`

**Device plugin (recommended).** The scheduler then knows which nodes have KVM:

```sh
kubectl apply -f https://raw.githubusercontent.com/kvaps/kvm-device-plugin/master/deploy/kvm-device-plugin.yaml
```

The manifests request `kvaps/kvm`; the chart does the same with
`kvm.mode: device-plugin` (the default). Constrain the plugin's DaemonSet to
the tainted pool if it is not already.

**Privileged mode** instead (`MODE=privileged` for `install.sh`,
`kvm.mode=privileged` for the chart) uses a `hostPath` on the real `/dev/kvm`
and a privileged pod. Simpler, but the pod can then do anything on the node and
the scheduler does not know which nodes have KVM.

Either way: **the node is dedicated.** A pod with `/dev/kvm` can run any VM.

## 3. EBS CSI and a gp3 StorageClass

The supervisor's `/data` is a `ReadWriteOnce` volume. On EKS that means the EBS
CSI driver, installed as an add-on with IRSA (skip this if your platform team
already provides storage):

```sh
eksctl utils associate-iam-oidc-provider --cluster "$CLUSTER" --approve
eksctl create iamserviceaccount \
  --cluster "$CLUSTER" \
  --namespace kube-system \
  --name ebs-csi-controller-sa \
  --role-name AmazonEKS_EBS_CSI_DriverRole \
  --attach-policy-arn arn:aws:iam::aws:policy/service-role/AmazonEBSCSIDriverPolicy \
  --approve --role-only

aws eks create-addon \
  --cluster-name "$CLUSTER" \
  --addon-name aws-ebs-csi-driver \
  --service-account-role-arn "arn:aws:iam::<account>:role/AmazonEKS_EBS_CSI_DriverRole"
```

If the add-on already exists, `aws eks update-addon …` instead. Then the class
this runbook assumes:

```sh
kubectl apply -f packaging/eks/k8s/storageclass-gp3.yaml
```

`WaitForFirstConsumer` lets the scheduler choose the availability zone together
with the pod, instead of pinning the volume before a node is known. Pass
`STORAGE_CLASS=gp3` to `install.sh`, or set `persistence.storageClass: gp3` in
the chart (the example does).

Instance-store NVMe is faster and free, but ephemeral; it needs a `local` PV on
the node. EFS is not supported: SQLite and sparse VM disks do not belong on NFS.

## 4. Get the artifacts

### Supervisor image

Each release publishes
[`ghcr.io/<owner>/sadbox:<tag>`](https://github.com/sgsaravana/sadbox/pkgs/container/sadbox)
as a multi-arch manifest (`linux/amd64` + `linux/arm64`) from the tagged commit
by [`.github/workflows/image.yml`](../../.github/workflows/image.yml). Pin the
tag or digest; `imagePullPolicy: IfNotPresent` will not follow a moving
`:latest`.

### Base disk

The guest rootfs is a release artifact, built from the **same tag** by
[`.github/workflows/base-disk.yml`](../../.github/workflows/base-disk.yml):

```
ghcr.io/<owner>/sadbox-base:<tag>-amd64
```

The tag carries the architecture — a disk boots one arch's Cloud Hypervisor and
holds one arch's guest binaries. Only amd64 is published today; an arm64 disk
needs an arm64 host with `/dev/kvm` (see `docs/TODO.md`).

`meta.json` carries the recipe hash of that version. The supervisor runs with
`SADBOX_SKIP_IMAGE_BUILD=1`, never builds, and **refuses** a disk whose recipe
does not match the running binary. So **image and disk must be the same
release**; a mismatch is reported when a project is created. The tool pins
under Settings → Base image must also stay at the defaults the artifact was
built with.

### Private packages

GHCR packages start **private**. Either make both packages public, or pull
them with credentials:

- **image:** add an `imagePullSecret` (`imagePullSecrets` in the chart).
- **disk:** the base-disk Job uses ORAS, which reads a Docker config. Create a
  Secret with that file and give it to the chart:

  ```sh
  kubectl create namespace sadbox   # or let helm --create-namespace do it
  kubectl -n sadbox create secret generic ghcr-oras \
    --from-file=config.json="$HOME/.docker/config.json"
  # chart: baseDisk.pullJob.dockerConfigSecret=ghcr-oras
  # manifests: mount it at /root/.docker/config.json (subPath) in base-disk-job.yaml
  ```

### Build your own (a fork or another registry)

```sh
# image
docker buildx build --platform linux/amd64 -t <registry>/sadbox:vX.Y.Z --push .

# disk, on a Linux host with KVM from the same version
SADBOX_DATA=/tmp/sadbox-artifact sadbox setup
./scripts/push-base-disk.sh <registry>/sadbox-base:vX.Y.Z-amd64 \
  /tmp/sadbox-artifact/kvm/images/sadbox-base_latest
```

`push-base-disk.sh` pushes `rootfs.ext4` + `meta.json` as an OCI artifact and
pulls it back to verify the round trip.

## 5. DNS and TLS

| Host | Goes to |
|---|---|
| `SADBOX_HOST` (e.g. `sadbox.example.com`) | the UI/API |
| `*.<ROUTE_DOMAIN>` | the named-routes listener (`7072`) |

Both need a certificate. cert-manager with a DNS-01 issuer is the usual way to
get a wildcard (`clusterIssuer` in the chart, `CLUSTER_ISSUER` for
`install.sh`); otherwise create the two TLS secrets yourself. Without wildcard
DNS, set `routes.enabled: false` (chart) or `ROUTE_DOMAIN=""` (script) and use
only the UI.

The Ingress annotations default to ingress-nginx. On the AWS Load Balancer
Controller, layer the chart's ALB values over your own (see below).

#### AWS Load Balancer Controller (ALB)

This needs the controller installed with its IAM policy and IRSA — an AWS
prerequisite, not part of this chart:
[install instructions](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/deploy/installation/).
Then:

```sh
helm install sadbox packaging/eks/chart -n sadbox --create-namespace \
  -f packaging/eks/chart/values.example.yaml \
  -f packaging/eks/chart/values.alb.example.yaml
```

[`values.alb.example.yaml`](chart/values.alb.example.yaml) sets:

- `ingress.className: alb`, `target-type: ip`, and one ALB for both Ingresses
  via `group.name`
- an HTTPS listener with an ACM certificate; the certificate must cover **both**
  the UI host and the routes wildcard (`sadbox.example.com` **and**
  `*.sadbox.example.com` — an ACM wildcard does not cover the apex)
- `idle_timeout.timeout_seconds=3600` for the terminal WebSocket and the SSE
  stream
- health checks on `/api/health`; the routes target group serves `7072` but
  health-checks `7070`, because the routes listener has no health endpoint of
  its own
- `ingress.tls.enabled: false`: the ALB uses the certificate ARN, not a
  Kubernetes TLS secret, so cert-manager is not involved
- no nginx annotations at all when the class is not `nginx`

Point DNS at the ALB (or use ExternalDNS). Both the UI host and the wildcard
record must resolve.

## Install

### Option A — manifests and `install.sh`

```sh
cd packaging/eks

export IMAGE=ghcr.io/<owner>/sadbox:vX.Y.Z
export BASE_DISK_ARTIFACT=ghcr.io/<owner>/sadbox-base:vX.Y.Z-amd64
export SADBOX_HOST=sadbox.example.com
export SADBOX_PASSWORD='a-long-password'
export STORAGE_CLASS=gp3            # your EBS class
export ROUTE_DOMAIN=sadbox.example.com   # or "" for the UI only
export CLUSTER_ISSUER=letsencrypt   # omit if you supply TLS secrets yourself
# MODE=privileged                   # if there is no device plugin

./install.sh install
```

That applies, in order: the namespace, the password Secret, the PVC, the
base-disk Job (waited for), the StatefulSet, the Service, the Ingresses and the
egress NetworkPolicy. `./install.sh render` writes the rendered manifests to
`./rendered` without applying anything.

| Variable | Default | |
|---|---|---|
| `NAMESPACE`, `IMAGE`, `SADBOX_HOST`, `SADBOX_PASSWORD` | — | required |
| `BASE_DISK_ARTIFACT` | — | skip with a warning if the disk is already on the volume |
| `ROUTE_DOMAIN` | `SADBOX_HOST` | `""` for UI only |
| `STORAGE_CLASS`, `DATA_SIZE` | `gp3`, `200Gi` | |
| `INGRESS_CLASS`, `CLUSTER_ISSUER`, `TLS_SECRET`, `ROUTE_TLS_SECRET` | `nginx`, —, `sadbox-tls`, `sadbox-routes-tls` | |
| `MODE` | `device-plugin` | or `privileged` |
| `CPU_REQUEST`, `MEMORY_REQUEST` | `4`, `8Gi` | sum of the VMs + supervisor |
| `ORAS_IMAGE` | `ghcr.io/oras-project/oras:v1.2.0` | Job image |
| `METRICS_TOKEN` | — | creates `sadbox-metrics` and enables bearer-token `/metrics` |
| `MASTER_KEY` | — | creates `sadbox-master-key` from a base64 32-byte key |

`install.sh uninstall` deletes the namespace and therefore the data volume.

### Option B — Helm chart

```sh
helm install sadbox packaging/eks/chart -n sadbox --create-namespace \
  -f packaging/eks/chart/values.example.yaml \
  -f packaging/eks/chart/values.bootstrap.example.yaml
```

That first release runs with **zero replicas** and a Job that pulls the disk:
the data volume is `ReadWriteOnce`, so the Job must hold it alone. Wait for the
Job, then start the supervisor:

```sh
kubectl -n sadbox get job
kubectl -n sadbox wait --for=condition=complete job \
  -l app.kubernetes.io/instance=sadbox --timeout=1h

helm upgrade sadbox packaging/eks/chart -n sadbox \
  -f packaging/eks/chart/values.example.yaml
```

The upgrade removes the Job and starts the pod. (The chart refuses
`baseDisk.pullJob.enabled` with `replicaCount: 1` for exactly this reason.)

If the volume already holds the right disk — an upgrade, or a volume you
provisioned yourself — skip the bootstrap file and install normally:

```sh
helm install sadbox packaging/eks/chart -n sadbox --create-namespace \
  -f packaging/eks/chart/values.example.yaml
```

Already have a volume, Secret or TLS? Set `persistence.create=false` +
`persistence.existingClaim=<claim>`, `auth.existingSecret=<secret>`,
`ingress.tls.secretName`, or `ingress.enabled=false` when another controller
owns the Ingress.

`helm uninstall` keeps the data PVC (`helm.sh/resource-policy: keep`); delete
the claim by hand when it really is time.

#### Key values

| Value | Default | |
|---|---|---|
| `image.tag` | — | required; the release tag |
| `host` | — | required; UI hostname |
| `auth.password` / `auth.existingSecret` | — | one is required (8+ chars) |
| `persistence.storageClass`, `.size` | cluster default, `200Gi` | |
| `ingress.className`, `ingress.clusterIssuer` | `nginx`, — | |
| `routes.enabled`, `routes.domain` | `true`, `host` | wildcard DNS required |
| `kvm.mode` | `device-plugin` | or `privileged` |
| `baseDisk.pullJob.enabled` + `.artifact` | `false`, — | first install, with `replicaCount: 0` |
| `resources.requests` | `4` / `8Gi` | sum of VMs + supervisor |
| `nodeSelector`, `tolerations` | vm-host label/taint | change if your pool differs |
| `networkPolicy.enabled` | `true` | egress: DNS + internet, not cluster services |
| `extraEnv` | `[]` | additional `SADBOX_*` |
| `metrics.enabled`, `.token` / `.existingSecret` | `false`, — | Prometheus `/metrics` on port `ui` |
| `metrics.serviceMonitor.enabled` | `false` | Prometheus Operator ServiceMonitor |
| `crypto.existingSecret`, `.value` | — | master key (KEK) in a Secret instead of `/data/master.key` |

The full list with comments is [`chart/values.yaml`](chart/values.yaml).

#### Private image

```sh
kubectl -n sadbox create secret docker-registry ghcr \
  --docker-server=ghcr.io --docker-username=<user> --docker-password=<token>

helm install sadbox packaging/eks/chart -n sadbox --create-namespace \
  -f packaging/eks/chart/values.example.yaml \
  --set 'imagePullSecrets[0].name=ghcr' \
  --set baseDisk.pullJob.dockerConfigSecret=ghcr-oras
```

### Option C — GitOps (Argo CD / Flux)

Render the chart and commit the YAML; no Helm release is needed at runtime:

```sh
helm template sadbox packaging/eks/chart -n sadbox \
  -f my-values.yaml > sadbox.yaml
```

The bootstrap Job is imperative on purpose: it must hold the `ReadWriteOnce`
volume **before** the supervisor starts. In GitOps, split it into two syncs:

1. **Volume + disk** (earlier wave/application): the PVC and a base-disk Job.
   Render just those two from the chart:

   ```sh
   helm template sadbox packaging/eks/chart -n sadbox \
     -f my-values.yaml -f packaging/eks/chart/values.bootstrap.example.yaml \
     --show-only templates/pvc.yaml \
     --show-only templates/base-disk-job.yaml > disk.yaml
   ```

   Apply that, wait for the Job to complete, then sync the workload below.

2. **Workload** (later wave): the rest of the chart with
   `persistence.existingClaim=<claim>`, `persistence.create=false`, and
   `baseDisk.pullJob.enabled=false`.

Do not make the disk a Helm `pre-install` hook: hooks run before the PVC exists,
and a PVC hook would be outside the release's lifecycle. For the same reason,
mark the PVC `Prune=false` in Argo CD if you let it manage the claim.

## What works, and what does not

| Works | Notes |
|---|---|
| UI, API, terminals, editor, vaults | through the UI Ingress; cookies, so HTTPS |
| Named routes | the Kubernetes-native way to expose an app in a VM; wildcard DNS/TLS |
| Project links | carried by the supervisor, no cluster networking involved |
| Egress proxy, vaults, agent logins/history | unchanged; VMs still have no NIC |
| Graceful stop | SIGTERM → each guest powers off and syncs its disk, within the 180 s grace |
| Helm, raw manifests, rendered GitOps | same objects |

| Not there | Why |
|---|---|
| Port forwards for outside access | an arbitrary host port has no Service/Ingress. Use named routes. In-cluster they are still at `podIP:port`. |
| `sadbox setup` / `sadbox update` in the pod | no Docker; image and disk are release artifacts |
| Horizontal scaling | one supervisor owns the SQLite database and the VMs. One instance per pod/node. |
| Zero-downtime upgrades | a rollout stops the VMs (disks are kept). The fleet split in the research note is the eventual answer. |
| Liveness restarts | deliberately none: a busy supervisor is not a dead one |

## Operations

```sh
kubectl -n sadbox logs statefulset/sadbox -f
kubectl -n sadbox exec statefulset/sadbox -- sadbox doctor
kubectl -n sadbox rollout restart statefulset/sadbox   # stops VMs, keeps disks
```

### Prometheus metrics

`/metrics` is on the supervisor port (the Service's `ui` port, `7070`). It is
off until a bearer token is configured, then requires
`Authorization: Bearer <token>` and returns 401 otherwise. It exposes
`sadbox_build_info`, uptime, memory and SQLite size, live project counts by
state, per-project `sadbox_project_info`, the latest sampled CPU/memory/disk
gauges and pending-approval count. Nothing in it touches a VM on scrape.

Helm:

```sh
helm upgrade sadbox packaging/eks/chart -n sadbox --reuse-values \
  --set metrics.enabled=true \
  --set metrics.token="$(openssl rand -hex 24)" \
  --set metrics.serviceMonitor.enabled=true
```

`metrics.serviceMonitor.enabled` needs the Prometheus Operator CRDs; the
chart creates the bearer-token Secret and ServiceMonitor. Without the
Operator, point Prometheus at `sadbox.<namespace>.svc:7070/metrics` with a
`bearer_token`/`authorization` config.

Raw manifests: set `METRICS_TOKEN` for `install.sh`, or create the Secret from
[`k8s/metrics-secret.example.yaml`](k8s/metrics-secret.example.yaml) and apply
[`k8s/servicemonitor.example.yaml`](k8s/servicemonitor.example.yaml) if needed.

### Vault master key (KEK)

By default the master key is `/data/master.key` on the volume. To keep it in a
Kubernetes Secret instead (and use an External Secrets/KMS/CSI integration to
feed that Secret), generate a base64 32-byte key and set `crypto.existingSecret`
or `crypto.value`:

```sh
kubectl -n sadbox create secret generic sadbox-master-key \
  --from-literal=master-key="$(openssl rand -base64 32)"
helm upgrade sadbox packaging/eks/chart -n sadbox --reuse-values \
  --set crypto.existingSecret=sadbox-master-key
```

The supervisor reads `SADBOX_MASTER_KEY` (or `SADBOX_MASTER_KEY_FILE`) instead
of the keyfile. **Keep the key for the life of the volume**: changing it makes
existing encrypted vault items and logins unreadable. Raw manifests can use
[`k8s/master-key-secret.example.yaml`](k8s/master-key-secret.example.yaml).

**Upgrade** both artifacts together. The recipe check makes a mismatch an
error, not a surprise:

```sh
# 1. free the volume and pull the new disk
#    Helm: stop first (the Job needs the RWO volume to itself)
helm upgrade sadbox packaging/eks/chart -n sadbox --reuse-values \
  --set replicaCount=0 \
  --set image.tag=<new tag> \
  --set baseDisk.pullJob.enabled=true \
  --set baseDisk.pullJob.artifact=<new disk>
kubectl -n sadbox wait --for=condition=complete job \
  -l app.kubernetes.io/instance=sadbox --timeout=1h
helm upgrade sadbox packaging/eks/chart -n sadbox --reuse-values \
  --set baseDisk.pullJob.enabled=false --set replicaCount=1

#    Manifests: same order
kubectl -n sadbox scale statefulset/sadbox --replicas=0
kubectl -n sadbox wait --for=delete pod -l app.kubernetes.io/name=sadbox --timeout=5m
BASE_DISK_ARTIFACT=<new disk> ./install.sh base-disk
kubectl -n sadbox set image statefulset/sadbox sadbox=<new image>
kubectl -n sadbox scale statefulset/sadbox --replicas=1
```

VMs come back as stopped projects; start them from the UI. The terminal
workspace and agent conversations are restored per project.

**Node drain** stops the pod and therefore the VMs. There is no second replica;
a `PodDisruptionBudget` cannot save it. Plan drains.

**Backups** are under `/data` (SQLite, `backups/`). Use EBS snapshots or your
CSI's snapshot feature; the supervisor also copies workdirs and the database on
its own schedule. The chart's PVC survives `helm uninstall`; deleting the
namespace removes it in the script path.

For EBS snapshots, install the EBS CSI snapshotter CRDs and apply
[`k8s/volume-snapshot.example.yaml`](k8s/volume-snapshot.example.yaml) (edit the
namespace and timestamped name; the chart's claim is `<release>-data`, otherwise
`sadbox-data`). Snapshots are point-in-time copies of the whole data volume and
can be restored by creating a new PVC from the `VolumeSnapshot`, then pointing
`persistence.existingClaim` at it. If you prefer S3, sync the periodic
`/data/backups/` copies from the pod's volume with your organization's backup
agent; the supervisor's copies stay consistent while SQLite and VM disks are
live.

**Sizing:** requests should cover the sum of the VMs (default 2 vCPU / 2 GiB
each) plus the supervisor. The scheduler cannot see inside Cloud Hypervisor, so
overcommitting is invisible until the node runs out.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Pod never Ready, 404 on `/api/health` | the image predates the EKS work (v0.8.3). Use the release/pre-release with it. |
| Pod Pending | no node with `sadbox.io/vm-host=true`, or the device plugin is not advertising `kvaps/kvm` |
| Create fails: "prebuilt base disk … is missing" | the disk Job did not run, or it wrote to a different claim |
| Create fails: "different recipe" | image and disk are from different releases (or Settings → Base image pins changed) |
| `Multi-Attach error` while pulling the disk | the supervisor holds the `ReadWriteOnce` volume; install with `replicaCount: 0` first |
| Terminal or vitals disconnect after a minute | an Ingress/LB timeout; raise it and turn buffering off |
| Routes 404/502 | missing wildcard DNS/cert, wrong `ROUTE_DOMAIN`, or no routes Ingress |
| Forwards unreachable from outside | expected; use a named route |

## Security

- A pod with `/dev/kvm` can run arbitrary VMs on the node: dedicated pool,
  taint, and only this workload on it. Do not schedule untrusted tenants there.
- The egress NetworkPolicy excludes private ranges and the metadata endpoint;
  adjust it if internet egress goes through a private address.
- The pod runs as root (the image's default), like the compose deployment.
  Running as uid 1000 works when the device plugin grants `/dev/kvm` and the
  volume is owned accordingly; it also lets virtiofsd map ids itself — a
  hardening step, not done here.
- The sign-in password is a Secret. Vault key material lives on the PVC by
  default; set `crypto.existingSecret` (or `SADBOX_MASTER_KEY`) to keep the KEK
  in a Secret/KMS-backed Secret instead.

## Design and evidence

- [`docs/research/20-eks.md`](../../docs/research/20-eks.md) — the feasibility
  study, node options and the four packaging gaps.
- [`spikes/i-eks/`](../../spikes/i-eks/README.md) — Phase 0: prove KVM, boot
  Cloud Hypervisor and measure the volume.
- [`docs/TODO.md`](../../docs/TODO.md#kubernetes-eks) — what remains
  (real-cluster verification, arm64 disk, non-root).
