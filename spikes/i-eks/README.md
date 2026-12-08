# Spike I — EKS Phase 0: KVM, Cloud Hypervisor and disk I/O in a pod

This is Phase 0 from [`docs/research/20-eks.md`](../../docs/research/20-eks.md):
the de-risk study that decides whether an EKS node pool can host sadbox's
project VMs, and which volume to put them on.

It answers three questions with numbers:

1. **Does the pod have KVM?** `/dev/kvm` readable and writable, `vmx`/`svm` in
   `/proc/cpuinfo`, the `kvm_intel`/`kvm_amd` module loaded, and – the real
   test – Cloud Hypervisor boots a guest.
2. **How expensive is a project create?** A 2 GiB disk clone plus boot to a
   marker inside the guest, measured the way `src/driver/vm.ts` clones
   (`cp --reflink=always`, then `--reflink=auto --sparse=always`).
3. **Which volume?** The same three boots and `fio` on an EBS PVC and on the
   node's instance-store NVMe.

It uses the **same pinned Cloud Hypervisor and guest kernel as the product**
(`Dockerfile` ARGs kept in step with `src/driver/kvm/vmm.ts`) and a throwaway
busybox guest, so the numbers are about the node, not about the base image. The
real `rootfs.ext4` is Phase 1's problem: building it needs Docker, which is the
gap this spike deliberately steps around.

## What it does not prove

- The **sadbox base image** boots (Phase 1, once the disk is prebuilt).
- The supervisor, proxy, forwards or routes work in a pod (Phases 1–2).
- Multi-VM density or long-run stability.

## Prerequisites

- An EKS cluster whose node pool has KVM (see below).
- `kubectl` pointed at it, `docker` with `buildx`, and permission to push an
  image the cluster can pull.
- A node labelled `sadbox.io/vm-host=true` and tainted
  `sadbox.io/vm-host=true:NoSchedule`. The manifests select and tolerate that;
  change both if you name it differently.

### Getting a KVM node pool

| Option | Instance | Notes |
|---|---|---|
| Nested virt, x86 (preferred) | `c8i.2xlarge` or larger | create a launch template with `CpuOptions.NestedVirtualization=enabled`, then a managed node group that uses it. Verify the AMI kernel exposes KVM — that is this spike's first question. |
| Bare metal, x86 | `c8i.metal-24xl` | self-managed node or Karpenter with a custom AMI. Guaranteed KVM, no nesting overhead, expensive. |
| Bare metal, arm64 | `c8g.metal-24xl` | same, and matches a Mac/compose image (arm64). |

Nested virt is set on the **launch template**, not after boot:

```sh
aws ec2 create-launch-template \
  --launch-template-name sadbox-kvm \
  --launch-template-data '{
    "ImageId": "ami-…",
    "InstanceType": "c8i.2xlarge",
    "CpuOptions": { "NestedVirtualization": "enabled" }
  }'

aws eks create-nodegroup \
  --cluster-name "$CLUSTER" \
  --nodegroup-name sadbox-kvm \
  --launch-template '{"name":"sadbox-kvm"}' \
  --labels sadbox.io/vm-host=true \
  --taints 'key=sadbox.io/vm-host,value=true,effect=NO_SCHEDULE'
```

(Managed node groups accept `--labels`/`--taints`; if your CLI predates the
taint flag, label and taint the node after it joins.)

Do **not** use Fargate, Graviton virtual instances, or EKS Auto Mode: none
expose KVM. If the EKS AMI turns out to have no `kvm_intel`, this spike fails
at step 1 and the fallback is a custom AL2023 AMI (with the module loaded) or
metal.

## Run it

```sh
cd spikes/i-eks

export IMAGE=ghcr.io/<you>/sadbox-phase0:latest   # must be pullable by the cluster
export STORAGE_CLASS=gp3                          # the EBS class in your cluster

./run.sh build          # docker buildx, linux/amd64 (or arm64 on a Graviton pool)
./run.sh push
./run.sh check          # DaemonSet: KVM facts from every vm-host node
./run.sh run-ebs        # PVC + Job: clones, boots, fio  → results/ebs-<ts>.log
./run.sh run-local      # hostPath (+ instance store): same  → results/local-<ts>.log
./run.sh clean
```

`run-local` writes under `/mnt/sadbox-spike` on the node and needs that path to
be on the instance-store volume. The AL2023 EKS AMI does not auto-mount NVMe;
format and mount it once per node (or use a `local` PV whose path you control),
then pass `LOCAL_PATH=/your/mount`:

```sh
# on the node
sudo mkfs.ext4 /dev/nvme1n1
sudo mkdir -p /mnt/sadbox-spike && sudo mount /dev/nvme1n1 /mnt/sadbox-spike
```

The Job writes `results.json` on the volume and also prints it, so
`./run.sh` captures it from the pod log into `results/`.

### Harness self-test (no KVM needed)

The scripts can be checked on any machine with Docker, without a hypervisor:

```sh
docker build -t sadbox-phase0:dev .
mkdir -p /tmp/sbx-i
docker run --rm -v /tmp/sbx-i:/vol \
  -e SKIP_KVM=1 -e SKIP_BOOT=1 -e DISK_MB=64 -e FREE_MB=64 \
  sadbox-phase0:dev
```

That builds the ext4 disk, runs `fio` and emits the JSON — everything except
the boot. `SKIP_KVM`/`SKIP_BOOT` exist only for this; never set them for a real
run. `.github/workflows/spike-i.yml` runs the full harness on GitHub's x86_64
KVM runner, which gives a non-nested baseline to compare the EKS numbers with.

## The device-plugin alternative

The manifests use a `privileged` pod plus a `hostPath` on `/dev/kvm` — the
two-line way to get the device for a spike. The chart should instead use a KVM
device plugin so the scheduler knows the node's capacity and the pod needs no
extra privilege:

```sh
kubectl apply -f https://raw.githubusercontent.com/kvaps/kvm-device-plugin/master/deploy/kvm-device-plugin.yaml
# then: resources.requests["kvaps/kvm"]: "1" and drop privileged/hostPath
```

Either way, the node is only for this pod: a pod with `/dev/kvm` can run any VM.

## Reading the result

The pod prints a `SUMMARY` block and a JSON object. Fill this in:

| Measure | EBS gp3 | Instance store |
|---|---|---|
| `/dev/kvm` | | |
| clone 2 GiB (`cp --sparse=always`) | | |
| boot → ready (p50 of 3) | | |
| boot → ready (p95) | | |
| guest write 64 MiB | | |
| fio seq write 1M, MiB/s | | |
| fio randrw 4k, read/write IOPS | | |
| create + boot total | | |

**Go/no-go:**

- **Go** if `/dev/kvm` works on the nested-virt pool, 3/3 boots reach
  `SADBOX-READY`, and clone + boot is in the low seconds — the product's
  create target. Instance store should beat gp3 on clone and fio; if it is not
  clearly better, gp3 is the simpler stateful choice.
- **No-go on nested virt** if `/dev/kvm` is missing or CH cannot boot: the EKS
  AMI lacks the module. Retry with a custom AMI, then with metal.
- **Watch** if clone + boot is much worse than on a Mac (compose) or than the
  CI KVM numbers: that is the nested-virt tax, and Phase 1 should say so.

## Files

| File | What it is |
|---|---|
| `Dockerfile` | Debian trixie + pinned CH and kernel + busybox/`mke2fs`/`fio`/`jq` |
| `guest-init.sh` | The throwaway guest's `/init`: mounts, says `SADBOX-READY`, writes 64 MiB, says `SADBOX-WRITE-OK` |
| `run-in-pod.sh` | Builds the base disk, clones + boots 3×, runs `fio`, emits JSON |
| `k8s/kvm-check.yaml` | DaemonSet printing the KVM facts per node |
| `k8s/job-ebs.yaml` | PVC (`__STORAGE_CLASS__`) + Job |
| `k8s/job-local.yaml` | Job on a `hostPath` for instance store |
| `run.sh` | Host side: build/push/apply/logs/clean, `sed`-renders the manifests |
| `.github/workflows/spike-i.yml` | The same harness on a KVM runner, as a baseline |
