# 20 — EKS: the supervisor and its project VMs on Kubernetes

> **Status: research note, 2026-12-08.** No code changes follow from this doc.
> Verdict up front: **the supervisor in a pod is routine; the project VMs in the
> same pod are feasible on nodes that expose `/dev/kvm`, and cheaper than the
> general "microVM in a container" story because sadbox's VMs have no network
> interface at all.** What stops this being a one-command install is not
> virtualisation — it is four pieces of packaging: the image-build pipeline
> (today it needs `docker.sock`), lifecycle (the supervisor is a singleton and
> VMs die with its pod), the network surface (dynamic host ports have no
> Ingress), and storage (sparse per-VM disks). None is architectural.

## The question

"Next major feature: EKS support. If I ran this app in EKS — the supervisor
*and* the VMs inside containers — how feasible is that?"

Two answers, because they are different problems:

| Part | Feasibility | Why |
|---|---|---|
| Supervisor in a pod (UI, API, SQLite, proxy, PTY bridge) | **High** — it is already a container image with no host-network requirement beyond forwards | `Dockerfile` + `docker-compose.yml` exist; nothing in the supervisor needs a VM host |
| Project VMs in the **same** pod, on `/dev/kvm` | **High on the right node**, impossible on the wrong one | Cloud Hypervisor needs `/dev/kvm` and nothing else; sadbox's VMs are NIC-less by design, so no tap devices, no `NET_ADMIN`, no CNI involvement |
| "One manifest, any EKS cluster" | **No** | Fargate and most generic node pools have no KVM; nested virt must be enabled per node group; the base disk must be built out-of-band |

Recommendation: **ship a single-instance deployment (one `StatefulSet`, one pod,
one KVM node pool), not a multi-tenant platform.** That is the honest first
step, it is roughly a week of work plus a CI change, and it reuses the whole
compose story. The control-plane/node-agent fleet split stays a later step.

## 1. What the app assumes today

From `src/driver/kvm/index.ts`, `src/config.ts`, `Dockerfile` and
`docker-compose.yml`:

- **Cloud Hypervisor per project**, spawned as a child process of the
  supervisor; one VM per project, disk as a sparse file under the data dir.
- **No NIC. No `--net`.** The guest reaches the world only through a relay on
  its loopback, carried over virtio-vsock to a unix socket, then into the
  supervisor's MITM proxy. Egress is enforced in user space, not by the host
  network.
- **Ports the supervisor binds:** `7070` UI/API (HTTP + WS + SSE), `7071` proxy
  (only for legacy networked VMs; isolated VMs use a per-project unix socket),
  `7072` named routes.
- **Port forwards** bind arbitrary `1024–65535` host ports, one listener per
  forward (`src/net/forwards.ts`).
- **State:** SQLite + image disks + VM disks + backups under `SADBOX_DATA`,
  unix sockets under `SADBOX_DATA/run`.
- **Image build:** `sadbox setup`, and lazily every create/rebuild, runs a
  Docker build through the host's docker socket to produce a base Docker image
  *and* a raw `rootfs.ext4` (`src/driver/diskimages.ts`).
- **VMs are children of the supervisor**, detached from its process group but in
  its PID/network namespace. When the container dies, they die with it — the
  compose docs already say so.

## 2. The good news: this is a "minimal privilege" VM host

The usual objection to microVMs in containers is the privilege set: Kata,
Firecracker-in-Docker and friends want `/dev/kvm`, `/dev/net/tun` and
`CAP_NET_ADMIN`, and the general research note
([02-deployment-portability.md](02-deployment-portability.md)) assumed exactly
that. The shipped Linux driver does **not**:

| Requirement | Needed? | Why |
|---|---|---|
| `/dev/kvm` | **Yes** | Cloud Hypervisor |
| `/dev/net/tun` | No | VMs have no NIC |
| `CAP_NET_ADMIN` | No | no taps, no bridges, no NAT |
| `CAP_SYS_ADMIN` / `privileged` | Only as a *shortcut* for the KVM device | device plugin or a device cgroup rule avoids it |
| Host network | No | forwards can bind pod ports; proxy is a unix socket |
| CNI features | No | no pod-to-VM traffic; the supervisor carries every byte |
| `docker.sock` | **Only for image builds** | removable — see §4.1 |

That is the same privilege set KubeVirt gives a `virt-launcher` pod. It makes an
EKS deployment materially easier than the research note feared, and it is worth
saying in the README: **sadbox's containers are KVM-only, not privileged.**

`virtiofsd` runs as a child too (`--sandbox=none`), needs no capabilities, and
is already in the image.

## 3. EKS node capability

The blocker is not Kubernetes — it is whether the node has KVM. The options,
using the platform facts already in this repo:

| Node option | `/dev/kvm` | Fit | Notes |
|---|---|---|---|
| **Fargate** | ❌ | — | no devices, no privileged pods |
| **Managed node group, virtual, C8i/M8i/R8i** (nested virt, 2026) | ⚠️ **must verify** | **Best x86 target** | enable `CpuOptions.NestedVirtualization` in the launch template; then prove the EKS-optimized AMI kernel ships/loads `kvm_intel`; 5–15 % overhead; x86 guest images |
| **Managed node group, virtual, Graviton (c8g/m8g)** | ❌ | — | AWS has no nested virt on Graviton virtual instances |
| **Bare-metal `.metal` x86** | ✅ | safe fallback | guaranteed KVM, no overhead; self-managed nodes / Karpenter custom AMI rather than a plain managed node group; expensive |
| **Bare-metal Graviton (`c8g.metal`)** | ✅ | arm64 parity | matches a Mac dev machine and the compose image; expensive |
| **EKS Auto Mode / Bottlerocket nodes** | ❓ likely no | — | Auto Mode doesn't let you set `CpuOptions`; Bottlerocket's minimal OS is not a KVM host by default — don't plan on it |

Practical consequence: **the guest architecture follows the node.** On C8i the
whole pipeline is amd64 (supervisor image, base image, `rootfs.ext4`, Cloud
Hypervisor binary, kernel). On Graviton metal it is arm64. The `Dockerfile`
already switches on `TARGETARCH` and downloads the matching CH/kernel — but
release CI must publish both, and a base disk is arch-specific, so it cannot be
shared across node pools.

### Getting `/dev/kvm` into the pod

Two workable shapes:

1. **Device plugin (recommended).** A small DaemonSet (`kvaps/kvm-device-plugin`
   or equivalent) advertises `kvm` as a schedulable resource and sets the
   device node's permissions. The pod asks for `kvaps/kvm: 1`; no
   `privileged`, no `hostPath`, and the scheduler won't place it on a node
   without KVM.
2. **`hostPath: /dev/kvm` + `privileged: true`.** Five lines of YAML and fine
   for a spike, but it hands the pod *all* devices and makes scheduling
   accidental.

Either way, put these nodes in a **dedicated node group with a taint** and only
tolerate it on the sadbox pod. A pod with `/dev/kvm` can run any VM on that
node; that is a node-level capability, and sadbox already assumes the operator
controls the workloads. Do not schedule untrusted tenants on that pool.

### Proving it (Phase 0)

One DaemonSet that runs on the tainted pool and checks:

```sh
test -r /dev/kvm && test -w /dev/kvm && echo kvm-ok
grep -E 'vmx|svm' /proc/cpuinfo | head -1
# then boot the smallest CH guest from the image and time it
```

This settles the only genuinely unknown item: **does the EKS-optimized AMI
expose KVM on a nested-virt instance?** If not, either a custom AMI with the
`kvm_intel` module (and the module loaded via user data) or metal nodes.

## 4. The four real gaps

### 4.1 The image pipeline assumes `docker.sock`

`sadbox setup` and every `create` can shell out to `docker build` via
`src/driver/diskimages.ts` and `src/driver/container.ts`. In a pod there is no
daemon; mounting the node's docker socket is wrong on EKS and hands the pod the
node. Options, in order of preference:

1. **Build out-of-band and ship the artifact.** CI produces `rootfs.ext4` +
   `meta.json` for each arch and publishes them as an OCI artifact (ORAS) or
   bakes them into a `sadbox-base` image layer. The pod pulls the disk into the
   data volume at startup (init container or first boot) and never builds.
   Reproducible, works with any node, keeps the runtime unprivileged. Needs a
   `SADBOX_DISK_ARTIFACT=`/prebuilt-disk path in `ensureBaseImage`, and
   Settings → Base image / `sadbox update` must either be disabled in-cluster
   or trigger an out-of-cluster build job.
2. **Daemonless build in-cluster.** Rootless BuildKit or buildah as a sidecar
   with a scratch PVC. More moving parts and a privileged-ish builder; only
   worth it if operators must rebuild the image from the UI.
3. **Bake the disk into the supervisor image.** Simplest to describe, but
   couples every tool-version bump to a supervisor release and makes the image
   ~2 GB. Acceptable as a stopgap, not the design.

This is the largest single piece of code, and it is useful beyond EKS: the same
"prebuilt disk" path is what a compose install on an air-gapped host wants.

### 4.2 Singleton lifecycle and `preStop`

The supervisor owns SQLite and the VM child processes:

- **One replica, forever.** `StatefulSet` with `replicas: 1` (stable identity,
  PVC) or a `Deployment` with `strategy: Recreate`. Never a rolling update with
  two pods: two supervisors on one SQLite file is corruption, and two pods
  cannot share the VM disks.
- **A pod restart stops every VM** (exactly like compose). Disks survive;
  the supervisor comes back and lists them as stopped. Acceptable, but it must
  be a documented consequence, and the upgrade story must say it.
- **Graceful termination.** Today there is no `SIGTERM` handler and no
  "stop everything" command. Add a `preStop` hook that calls an API
  (`POST /api/power/stop-all` or `sadbox stop --all`) so the guest agent
  poweroffs and syncs each disk, and set
  `terminationGracePeriodSeconds` to cover N VMs powering off in parallel.
  Without it, the kubelet's SIGKILL leaves ext4 to journal recovery.
- **Probes.** `readinessProbe` on `/api/health` only; **no** aggressive
  `livenessProbe` — a supervisor parsing a 1 GB push or cloning a disk is not
  dead, and killing it takes the VMs with it.
- **Eviction/drain.** `PodDisruptionBudget minAvailable: 1` does not save a
  single-replica pod; node drains are downtime. Put the pool on a schedule or
  accept it. `NodeAffinity` must keep the pod in the EBS volume's AZ.

### 4.3 The network surface: routes in, forwards out

| Feature | In EKS |
|---|---|
| UI/API `7070` | **Ingress/NLB → pod:7070.** HTTP + WebSocket (terminal) + SSE (vitals). Tune idle/read timeouts at the LB and Ingress; `proxy-body-size` for workspace pushes. HTTPS is not optional — the session cookie is `Secure` when forwarded as https, and auth already honours `X-Forwarded-Host`/`-Proto` (`src/core/auth.ts`). Set `SADBOX_HOST=0.0.0.0`. |
| Named routes `7072` | **The k8s-native answer.** Wildcard DNS `*.sadbox.example.com` + wildcard cert + one Ingress host rule → the pod's routes listener, which applies the sign-in gate and tunnels into the VM. This is exactly the shape named routes were built for. |
| Port forwards | **Awkward, and that is fine.** A forward is a dynamically allocated host port; there is no Service/Ingress for that. Inside the cluster they are reachable at `podIP:port`; outside, use a named route. Treat forwards as a local-dev feature in k8s, or add a small controller that materialises a `Service` per forward later. |
| Raw TCP (a database in the VM) | No Ingress story at all. Out of scope for v1. |
| Project links | **Work unchanged** — the guest relay carries them, no cluster DNS involved. |
| Proxy `7071` | **Do not expose it.** Isolated VMs dial the per-project unix socket, not a port. |

One consequence: the UI's origin and a route's origin are different hosts, which
is the security property `research/17-named-routes.md` relies on. Keep that —
never path-prefix the UI.

### 4.4 Storage: EBS or instance store, never EFS

`SADBOX_DATA` holds SQLite, the base disk (≈1–2 GB per image), a sparse disk per
VM (image size + 32 GiB default free), and backups. A project's disk must be on
the same node as its Cloud Hypervisor process.

| Volume | Verdict |
|---|---|
| **EBS gp3 PVC, RWO** | Safe default. Sparse files work; the 2 GB disk clone at create and agent I/O are noticeably slower than local NVMe. AZ-pinned, single-attach; reattach on reschedule takes tens of seconds. |
| **Instance-store NVMe + `hostPath`/local PV** | Fastest and free, and what a VM host wants. Node loss = that node's stopped VMs' disks are gone; the workdir/DB backups soften it. Good for throughput-heavy use, if operators accept the ephemerality. |
| **EFS** | Don't. SQLite on NFS is unsafe; sparse files and rename-heavy disk builds behave badly; latency is wrong for VM disks. |

Because the two supervisors can never share state, a "many instances" deployment
is *one StatefulSet per instance* (own PVC, own subdomain), not replicas of one.

## 5. Reference shape (sketch)

```yaml
# one sadbox instance = one pod on a KVM node pool
kind: StatefulSet
spec:
  replicas: 1
  serviceName: sadbox
  podManagementPolicy: OrderedReady
  template:
    spec:
      nodeSelector: { sadbox.io/vm-host: "true" }
      tolerations: [{ key: sadbox.io/vm-host, operator: Exists }]
      terminationGracePeriodSeconds: 180
      securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
      containers:
        - name: sadbox
          image: ghcr.io/<org>/sadbox:<version>   # amd64 or arm64, matching the pool
          resources:
            requests: { cpu: "8", memory: 24Gi, kvaps/kvm: 1 }  # device plugin
            limits:   { kvaps/kvm: 1 }
          env:
            - { name: SADBOX_HOST, value: "0.0.0.0" }
            - { name: SADBOX_DATA, value: /data }
            - { name: SADBOX_KVM_RUN, value: /run/sadbox }
            - { name: SADBOX_ROUTE_DOMAIN, value: sadbox.example.com }
            - { name: SADBOX_PASSWORD, valueFrom: { secretKeyRef: { name: sadbox, key: password } } }
          ports: [{ containerPort: 7070 }, { containerPort: 7072 }]
          readinessProbe: { httpGet: { path: /api/health, port: 7070 }, periodSeconds: 10 }
          lifecycle:
            preStop: { exec: { command: ["sadbox", "stop-all"] } }
          volumeMounts: [{ name: data, mountPath: /data }]
  volumeClaimTemplates:
    - metadata: { name: data }
      spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 200Gi } } }
```

Plus: an Ingress for `sadbox.example.com` → 7070, one for
`*.sadbox.example.com` → 7072, a `NetworkPolicy` that admits only the ingress
controller and kubelet probes, and the device plugin DaemonSet. Room for the
`kvaps/kvm` resource request is what keeps the pod off non-KVM nodes; the
taint on the pool is what keeps everything else off KVM nodes.

Sizing note: requests are the **sum** of what the VMs may use (default
2 vCPU / 2 GiB each), because the scheduler cannot see inside Cloud Hypervisor.
Overcommit with care — CH ballooning is not wired up.

## 6. Alternatives considered

**Kata Containers / Firecracker runtime class, one project per pod.** The most
"Kubernetes-native" design: the supervisor talks to the API server instead of
spawning CH. It is a much larger change and it *weakens* the current model: each
project would get a CNI address, so "no NIC, only the proxy" becomes
"a NIC plus NetworkPolicy", and the vsock agent path would have to be replaced
by `exec`/port-forward/PVC plumbing. It also asks every node to run Kata plus a
VMM, which is a bigger ask than `/dev/kvm` on a tainted pool. Revisit only if
the goal is "let the cluster own VM lifecycle and autoscaling" — not for v1.

**Firecracker instead of Cloud Hypervisor.** No virtio-fs, so workdir/agent
history sharing gets worse; no reason to switch.

**Supervisor in EKS, VMs on separate EC2 hosts (the fleet split).** This is
option B in [02](02-deployment-portability.md): a stateless control-plane
Deployment plus per-host agents (DaemonSet or separate EC2). It is the eventual
multi-tenant shape and EKS makes the control plane trivial, but it is strictly
more work than lifting the pod, and it only pays off when you actually need more
than one VM host. Keep the driver interface socket-shaped; don't build this
first.

**Fargate.** No `/dev/kvm`; not a maybe.

## 7. Phased plan

| Phase | Work | Size |
|---|---|---|
| **0 — spike** | DaemonSet proving `/dev/kvm` on (a) a nested-virt C8i managed node group and (b) a metal node; boot one real project VM; measure create and disk I/O on gp3 vs instance store | 1–2 days |
| **1 — deployable** | Manifests (`packaging/eks`): StatefulSet + PVC + Services + UI Ingress + device plugin or privileged hostPath; prebuilt base disk pulled from an OCI artifact (`SADBOX_SKIP_IMAGE_BUILD=1`); graceful stop on SIGTERM (`SADBOX_STOP_VMS_ON_EXIT=1`) with `terminationGracePeriodSeconds`; `/api/health` readiness; password Secret; docs page in README | ~1 week |
| **2 — network** | Wildcard DNS/cert + routes Ingress; verify terminal WS, SSE, workspace push, sign-in cookie behind the LB; decide forwards' fate (UI hint that routes are the k8s way) | ~3–5 days |
| **3 — ops** | DB + workdir backups to S3/PVC snapshots; base-image rebuild via CI (now: `base-disk.yml` publishes the disk); upgrade runbook (drain = VM downtime); Prometheus metrics (today vitals are UI-only) | ~1 week |
| **4 — optional fleet** | Control plane Deployment + node agents, or Kata-per-project | large |

The deployment can ship after Phase 1 and be honest: "one instance per pod, VMs stop
when the pod does, routes are the ingress story, forwards are local-only."

**Phase 0 is already laid out** in [`spikes/i-eks/`](../../spikes/i-eks/README.md):
a KVM-check DaemonSet, an EBS Job and an instance-store Job that build a 2 GiB
disk, clone and boot it three times under Cloud Hypervisor, write 64 MiB in the
guest and run `fio` on the same volume — plus the same harness on a GitHub KVM
runner as a non-nested baseline.

**Phase 1 is implemented in [`packaging/eks/`](../../packaging/eks/README.md)**:
the StatefulSet and its Service/Ingress/NetworkPolicy, a device-plugin and a
privileged variant, a Helm chart, the prebuilt-disk Job
(`SADBOX_SKIP_IMAGE_BUILD=1`), graceful shutdown on SIGTERM
(`SADBOX_STOP_VMS_ON_EXIT=1`) and `/api/health` for readiness. Releases publish
the supervisor image (`.github/workflows/image.yml`, a multi-arch
`ghcr.io/<owner>/sadbox:<tag>`) and the matching amd64 disk
(`.github/workflows/base-disk.yml`,
`ghcr.io/<owner>/sadbox-base:<tag>-amd64`) with `scripts/push-base-disk.sh`.
It has not been exercised on a real cluster yet — that is the first item under
Phase 3.

## 8. Open questions and risks

1. **EKS-optimized AMI + KVM** — the one hard unknown. Test before anything
   else; fall back to a custom AL2023 AMI or metal.
2. **Nested-virt overhead** on C8i for agent workloads (I/O-heavy: git, `bun
   install`, compiles) — the documented 5–15 % is CPU; disk-heavy work may be
   worse. Measure in Phase 0, compare to metal.
3. **Pod restart semantics** — VMs are not independently schedulable. If
   "upgrade sadbox without killing running agents" becomes a requirement, that
   forces the fleet split (or running each VM in its own pod), not a packaging
   tweak.
4. **Image build provenance** — an out-of-band disk artifact needs signing and
   versioning (it contains Claude Code, bun, the guest agent). Today it is built
   locally from recipes embedded in the binary; in EKS it becomes a release
   artifact.
5. **Vault KEK** — keyfiles on the PVC are the current story; a k8s Secret (or
   KMS-backed CSI) is the natural replacement and is already a backlog item.
6. **Multi-tenant safety** — `/dev/kvm` is a node capability. Dedicated pool,
   taint, NetworkPolicy, no untrusted tenants. Say it in the docs.
7. **Autoscaling** — cluster-autoscaler/Karpenter can add VM hosts, but a
   single supervisor cannot spread across them; autoscaling is per-instance
   (one StatefulSet per node), not within one. Don't promise HPA.

## Sources

- This repo: `Dockerfile`, `docker-compose.yml`, `src/driver/kvm/`, `src/driver/diskimages.ts`,
  `src/net/forwards.ts`, `src/net/routes.ts`, `src/net/proxy.ts`, `src/core/auth.ts`,
  [02-deployment-portability.md](02-deployment-portability.md),
  [17-named-routes.md](17-named-routes.md)
- Kata Containers hypervisor requirements (the general KVM-in-container privilege set): https://katacontainers.io/
- KubeVirt `virt-launcher` and the KVM device-plugin pattern: https://kubevirt.io/user-guide/cluster_admin/kvm_device_plugin/
- `kvaps/kvm-device-plugin`: https://github.com/kvaps/kvm-device-plugin
- AWS nested virtualization on virtual EC2 instances (C8i/M8i/R8i, Intel-only): https://aws.amazon.com/about-aws/whats-new/2026/02/amazon-ec2-nested-virtualization-on-virtual/
- EKS node types and launch template `CpuOptions`: https://docs.aws.amazon.com/eks/latest/userguide/launch-templates.html
- Gateway/Ingress WebSocket and idle-timeout behaviour: https://kubernetes.github.io/ingress-nginx/user-guide/miscellaneous/
