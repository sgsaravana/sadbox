#!/usr/bin/env bash
# Phase 0 runner, executed inside the pod.
#
#   VOL=/vol DISK_MB=2048 BOOTS=3 /usr/local/bin/run-in-pod
#
# Proves /dev/kvm, boots Cloud Hypervisor three times from a fresh clone of a
# 2 GiB ext4 disk, times clone → guest marker, writes 64 MiB in the guest, runs
# fio on the same volume, and prints a SUMMARY block plus JSON. Everything
# measured here is the node; the guest is busybox on purpose.
set -euo pipefail

VOL=${VOL:-/vol}
DISK_MB=${DISK_MB:-2048}
FREE_MB=${FREE_MB:-32768} # the product gives a VM image + 32 GiB of free space
TOTAL_MB=$((DISK_MB + FREE_MB))
MEM_MB=${MEM_MB:-2048}
CPUS=${CPUS:-2}
BOOTS=${BOOTS:-3}
# Harness self-test only: build the disk and run fio without a KVM host or a
# guest boot. The real run leaves these unset.
SKIP_KVM=${SKIP_KVM:-0}
SKIP_BOOT=${SKIP_BOOT:-0}
CH=/opt/sadbox/cloud-hypervisor
KERNEL=/opt/sadbox/kernel
BASE="$VOL/base.ext4"
DISK="$VOL/disk.ext4"

now() { date +%s%3N; }
say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { say "FAIL: $*" >&2; exit 1; }

# A VMM that has exited is a zombie until waited for, and `kill -0` still
# finds a zombie; check its state instead.
alive() { case "$(ps -o stat= -p "$1" 2>/dev/null)" in ""|Z*) return 1 ;; *) return 0 ;; esac; }

pct() { # pct <percent> <values…>
  local p=$1; shift
  [ $# -gt 0 ] || { echo null; return; }
  printf '%s\n' "$@" | sort -n | awk -v p="$p" '
    { a[c++] = $1 }
    END {
      if (c == 0) { print "null"; exit }
      i = int((p / 100) * c); if (i >= c) i = c - 1
      print a[i]
    }'
}

# ---- 0. the node -----------------------------------------------------------
say "host=$(hostname) arch=$(uname -m) kernel=$(uname -r) cpus=$(nproc)"
say "cpu=$(awk -F': ' '/model name|Model|Hardware/{print $2; exit}' /proc/cpuinfo || true)"
say "flags=$(grep -m1 -oE '\b(vmx|svm)\b' /proc/cpuinfo || echo none) hypervisor=$(grep -qm1 hypervisor /proc/cpuinfo && echo yes || echo no)"
say "kvm-module=$(grep -E '^kvm_(intel|amd)' /proc/modules | cut -d' ' -f1 | head -1 || true)"
for m in kvm_intel kvm_amd; do
  [ -r "/sys/module/$m/parameters/nested" ] && say "$m.nested=$(cat /sys/module/$m/parameters/nested)"
done
token=$(curl -s --max-time 2 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  http://169.254.169.254/latest/api/token 2>/dev/null || true)
if [ -n "${token:-}" ]; then
  say "instance-type=$(curl -s --max-time 2 -H "X-aws-ec2-metadata-token: $token" \
    http://169.254.169.254/latest/meta-data/instance-type || true)"
  say "life-cycle=$(curl -s --max-time 2 -H "X-aws-ec2-metadata-token: $token" \
    http://169.254.169.254/latest/meta-data/instance-life-cycle || true)"
fi
say "volume=$VOL ($(df -h "$VOL" 2>/dev/null | awk 'NR==2{print $2" total, "$4" free, "$1}'))"
if [ "$(stat -c %d "$VOL")" = "$(stat -c %d /)" ]; then
  say "WARN: $VOL is on the root filesystem, not a separate volume — is the mount missing?"
fi

[ -c /dev/kvm ] || [ "$SKIP_KVM" = "1" ] || fail "/dev/kvm is not present in this pod"
if [ "$SKIP_KVM" = "1" ]; then
  say "WARN: SKIP_KVM=1 — this run proves the harness, not the node"
else
  [ -r /dev/kvm ] && [ -w /dev/kvm ] || fail "/dev/kvm is not readable and writable"
  [ -x "$CH" ] || fail "no Cloud Hypervisor at $CH"
  [ -f "$KERNEL" ] || fail "no guest kernel at $KERNEL"
fi

mkdir -p "$VOL"

# ---- 1. a 2 GiB base disk with a busybox init ------------------------------
root="$VOL/rootfs"
rm -rf "$root"
mkdir -p "$root/bin" "$root/dev" "$root/proc" "$root/sys" "$root/tmp"
cp /bin/busybox "$root/bin/busybox"
cp /opt/sadbox/guest-init.sh "$root/init"
chmod 0755 "$root/init" "$root/bin/busybox"

t0=$(now)
rm -f "$BASE"
truncate -s "${DISK_MB}M" "$BASE"
mke2fs -F -q -t ext4 -L sadbox-spike -d "$root" "$BASE" || fail "mke2fs failed"
base_ms=$(( $(now) - t0 ))
rm -rf "$root"
say "base disk ${DISK_MB} MiB built in ${base_ms} ms"

# ---- 2. clone + boot --------------------------------------------------------
W=$(mktemp -d /tmp/sbx-i.XXXXXX)
ch_pid=""
cleanup() { [ -n "$ch_pid" ] && kill -9 "$ch_pid" 2>/dev/null || true; }
trap cleanup EXIT

clone_ms=(); ready_ms=(); write_ms=(); stop_ms=()
guest_uptime=(); reflink_used="no"

for i in $(seq 1 "$BOOTS"); do
  if [ "$SKIP_BOOT" = "1" ]; then
    say "SKIP_BOOT=1 — not cloning or booting"
    break
  fi
  rm -f "$DISK"
  t0=$(now)
  if cp --reflink=always --sparse=always "$BASE" "$DISK" 2>/dev/null; then
    reflink_used="yes"
  else
    rm -f "$DISK"
    cp --reflink=auto --sparse=always "$BASE" "$DISK" || fail "could not clone the disk"
  fi
  truncate -s "${TOTAL_MB}M" "$DISK"
  clone_ms+=($(( $(now) - t0 )))

  rm -f "$W/api.sock" "$W/console.log" "$W/ch.log"
  t0=$(now)
  "$CH" --api-socket "path=$W/api.sock" \
    --kernel "$KERNEL" \
    --cmdline "console=hvc0 root=/dev/vda rw init=/init quiet" \
    --disk "path=$DISK,image_type=raw" \
    --cpus "boot=$CPUS" --memory "size=${MEM_MB}M" \
    --console "file=$W/console.log" --serial off \
    >"$W/ch.log" 2>&1 &
  ch_pid=$!

  ready=""
  for _ in $(seq 1 600); do # 60 s
    if grep -q 'SADBOX-READY' "$W/console.log" 2>/dev/null; then
      ready=$(( $(now) - t0 )); break
    fi
    alive "$ch_pid" || break
    sleep 0.1
  done
  if [ -z "$ready" ]; then
    say "--- console ($i)" >&2; tail -20 "$W/console.log" >&2 2>/dev/null || true
    say "--- ch.log ($i)" >&2; tail -20 "$W/ch.log" >&2 2>/dev/null || true
    fail "the guest did not reach SADBOX-READY (boot $i)"
  fi
  ready_ms+=("$ready")
  upt=$(grep -o 'uptime=[0-9.]*' "$W/console.log" | tail -1 | cut -d= -f2 || true)
  guest_uptime+=("${upt:-}")

  t0=$(now)
  for _ in $(seq 1 600); do
    grep -q 'SADBOX-WRITE-OK' "$W/console.log" 2>/dev/null && { write_ms+=($(( $(now) - t0 ))); break; }
    alive "$ch_pid" || break
    sleep 0.1
  done
  [ ${#write_ms[@]} -eq "$i" ] || fail "the guest did not finish its 64 MiB write (boot $i)"

  t0=$(now)
  curl -s -o /dev/null -X PUT --unix-socket "$W/api.sock" \
    http://localhost/api/v1/vmm.shutdown 2>/dev/null || true
  for _ in $(seq 1 200); do
    alive "$ch_pid" || break
    sleep 0.1
  done
  if alive "$ch_pid"; then kill -9 "$ch_pid" 2>/dev/null || true; fi
  wait "$ch_pid" 2>/dev/null || true
  stop_ms+=($(( $(now) - t0 )))
  ch_pid=""
  say "boot $i: clone ${clone_ms[-1]} ms, ready $ready ms (guest ${upt:-?} s), write ${write_ms[-1]} ms, stop ${stop_ms[-1]} ms"
done

# ---- 3. fio on the same volume ---------------------------------------------
fio_ms() { # fio_ms <name> <args…> → prints the JSON file's path, empty on failure
  local name=$1; shift
  local out="$VOL/fio-$name.json"
  if fio --name="$name" --filename="$VOL/fio.dat" --direct=1 --ioengine=libaio \
      --output-format=json --output="$out" "$@" >/dev/null 2>&1; then echo "$out"; fi
}
seq_json=$(fio_ms seq-write --rw=write --bs=1M --size=256M --iodepth=16 2>/dev/null || true)
rand_json=$(fio_ms rand-rw --rw=randrw --bs=4k --size=128M --iodepth=32 2>/dev/null || true)
seq_mibs=null; rand_read_iops=null; rand_write_iops=null
[ -n "${seq_json:-}" ] && seq_mibs=$(jq -r '(.jobs[0].write.bw_bytes / 1048576) | floor' "$seq_json" 2>/dev/null || echo null)
[ -n "${rand_json:-}" ] && rand_read_iops=$(jq -r '.jobs[0].read.iops | floor' "$rand_json" 2>/dev/null || echo null)
[ -n "${rand_json:-}" ] && rand_write_iops=$(jq -r '.jobs[0].write.iops | floor' "$rand_json" 2>/dev/null || echo null)

# ---- 4. results -------------------------------------------------------------
arr() { if [ $# -eq 0 ]; then echo '[]'; else printf '%s\n' "$@" | jq -s '.'; fi; }
result=$(jq -n \
  --arg host "$(hostname)" --arg arch "$(uname -m)" --arg kernel "$(uname -r)" \
  --arg cpu "$(awk -F': ' '/model name|Model|Hardware/{print $2; exit}' /proc/cpuinfo || true)" \
  --arg kvmModule "$(grep -E '^kvm_(intel|amd)' /proc/modules | cut -d' ' -f1 | head -1 || true)" \
  --argjson cpus "$(nproc)" --argjson memMb "$MEM_MB" \
  --arg volume "$VOL" --argjson diskMb "$DISK_MB" --argjson freeMb "$FREE_MB" \
  --argjson baseMs "$base_ms" --arg reflink "$reflink_used" \
  --argjson cloneMs "$(arr "${clone_ms[@]}")" \
  --argjson readyMs "$(arr "${ready_ms[@]}")" \
  --argjson writeMs "$(arr "${write_ms[@]}")" \
  --argjson stopMs "$(arr "${stop_ms[@]}")" \
  --argjson guestUptime "$(arr "${guest_uptime[@]}")" \
  --argjson cloneP50 "$(pct 50 "${clone_ms[@]}")" \
  --argjson cloneP95 "$(pct 95 "${clone_ms[@]}")" \
  --argjson readyP50 "$(pct 50 "${ready_ms[@]}")" \
  --argjson readyP95 "$(pct 95 "${ready_ms[@]}")" \
  --argjson seqWriteMibs "$seq_mibs" \
  --argjson randReadIops "$rand_read_iops" --argjson randWriteIops "$rand_write_iops" \
  '{
    host: $host, arch: $arch, kernel: $kernel, cpu: $cpu, cpus: $cpus,
    kvmModule: $kvmModule, memoryMb: $memMb, volume: $volume,
    diskMb: $diskMb, freeMb: $freeMb, baseBuildMs: $baseMs, reflink: $reflink,
    cloneMs: $cloneMs, cloneP50Ms: $cloneP50, cloneP95Ms: $cloneP95,
    bootReadyMs: $readyMs, bootReadyP50Ms: $readyP50, bootReadyP95Ms: $readyP95,
    guestWriteMs: $writeMs, guestUptimeS: $guestUptime, stopMs: $stopMs,
    createP50Ms: ($cloneP50 + $readyP50),
    fio: { seqWriteMibs: $seqWriteMibs, randReadIops: $randReadIops, randWriteIops: $randWriteIops }
  }')

echo "$result" >"$VOL/results.json"

echo
echo "================ SUMMARY ================"
printf '%-24s %s\n' "host" "$(hostname)"
printf '%-24s %s\n' "volume" "$VOL"
printf '%-24s %s\n' "/dev/kvm" "$([ "$SKIP_KVM" = "1" ] && echo skipped || echo ok)"
printf '%-24s %s\n' "reflink clone" "$reflink_used"
printf '%-24s %s ms\n' "clone 2 GiB p50" "$(pct 50 "${clone_ms[@]}")"
printf '%-24s %s ms\n' "boot -> ready p50" "$(pct 50 "${ready_ms[@]}")"
printf '%-24s %s ms\n' "boot -> ready p95" "$(pct 95 "${ready_ms[@]}")"
printf '%-24s %s ms\n' "guest 64 MiB write" "$(pct 50 "${write_ms[@]}")"
printf '%-24s %s ms\n' "create + boot p50" "$(jq -r '.createP50Ms' <<<"$result")"
printf '%-24s %s MiB/s\n' "fio seq write 1M" "$seq_mibs"
printf '%-24s %s / %s\n' "fio randrw 4k IOPS" "$rand_read_iops" "$rand_write_iops"
echo "========================================="
echo "JSON:"
echo "$result" | jq .
