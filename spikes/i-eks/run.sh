#!/usr/bin/env bash
# Host side of Spike I (EKS Phase 0).
#
#   ./run.sh build|push|check|run-ebs|run-local|logs|render|clean
#
# Everything is overridable from the environment; the manifests are rendered
# with sed into a temp dir, so nothing here writes into the repo.
set -euo pipefail
cd "$(dirname "$0")"

IMAGE=${IMAGE:-sadbox-phase0:latest}
NAMESPACE=${NAMESPACE:-sadbox-spike}
PLATFORM=${PLATFORM:-linux/amd64}
STORAGE_CLASS=${STORAGE_CLASS:-gp3}
LOCAL_PATH=${LOCAL_PATH:-/mnt/sadbox-spike}
RESULTS=${RESULTS:-results}
NODE_LABEL=${NODE_LABEL:-sadbox.io/vm-host=true}

say() { printf '\n== %s\n' "$*"; }
need() { command -v "$1" >/dev/null || { echo "missing $1" >&2; exit 1; }; }

# One temp dir for rendered manifests, removed when the script exits.
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

render() {
  local out=$1; shift
  mkdir -p "$out"
  for f in "$@"; do
    sed -e "s|__IMAGE__|${IMAGE}|g" \
        -e "s|__NAMESPACE__|${NAMESPACE}|g" \
        -e "s|__STORAGE_CLASS__|${STORAGE_CLASS}|g" \
        -e "s|__LOCAL_PATH__|${LOCAL_PATH}|g" \
        "k8s/$f" >"$out/$f"
  done
}

preflight_nodes() {
  local n
  n=$(kubectl get nodes -l "$NODE_LABEL" -o name 2>/dev/null | wc -l | tr -d ' ')
  if [ "$n" = "0" ]; then
    echo "no node carries $NODE_LABEL." >&2
    echo "label the KVM node:  kubectl label node <name> $NODE_LABEL" >&2
    exit 1
  fi
  echo "$n node(s) with $NODE_LABEL"
}

build() {
  need docker
  say "building $IMAGE for $PLATFORM"
  docker buildx build --platform "$PLATFORM" -t "$IMAGE" --load .
  echo "built; now: ./run.sh push"
}

push() {
  need docker
  say "pushing $IMAGE"
  docker push "$IMAGE"
}

check() {
  need kubectl
  preflight_nodes
  render "$TMP" namespace.yaml kvm-check.yaml
  kubectl apply -f "$TMP/namespace.yaml"
  kubectl apply -f "$TMP/kvm-check.yaml"
  say "waiting for the check pods"
  kubectl -n "$NAMESPACE" rollout status ds/kvm-check --timeout=300s || true
  sleep 3
  say "KVM facts"
  kubectl -n "$NAMESPACE" logs -l app=kvm-check --prefix --tail=-1 || true
}

run_job() { # run_job <ebs|local>
  need kubectl
  local kind=$1 job="phase0-$1" files=(namespace.yaml "job-$1.yaml")
  preflight_nodes
  mkdir -p "$RESULTS"
  render "$TMP" "${files[@]}"
  kubectl apply -f "$TMP/namespace.yaml"
  kubectl -n "$NAMESPACE" delete job "$job" --ignore-not-found >/dev/null
  if [ "$kind" = "ebs" ]; then
    kubectl apply -f "$TMP/job-ebs.yaml"
  else
    kubectl apply -f "$TMP/job-local.yaml"
  fi

  say "waiting for $job (up to 40 min)"
  local ok=0 st
  for _ in $(seq 1 240); do
    st=$(kubectl -n "$NAMESPACE" get "job/$job" \
      -o jsonpath='{range .status.conditions[*]}{.type}={.status}{"\n"}{end}' 2>/dev/null || true)
    case "$st" in
      *Complete=True*) ok=1; break ;;
      *Failed=True*) ok=0; break ;;
    esac
    sleep 10
  done

  local log
  log="$RESULTS/$kind-$(date -u +%Y%m%dT%H%M%SZ).log"
  kubectl -n "$NAMESPACE" logs "job/$job" --tail=-1 >"$log" 2>&1 || true
  say "log saved to $log"
  cat "$log"
  if [ "$ok" != "1" ]; then
    echo >&2
    echo "the job did not complete; see $log and the pod above" >&2
    kubectl -n "$NAMESPACE" describe "job/$job" | tail -20 >&2 || true
    exit 1
  fi
}

logs() {
  need kubectl
  local kind=${1:-ebs}
  kubectl -n "$NAMESPACE" logs "job/phase0-$kind" --tail=-1
}

clean() {
  need kubectl
  say "deleting namespace $NAMESPACE"
  kubectl delete namespace "$NAMESPACE" --ignore-not-found --wait=false
  echo "the EBS volume (if any) is released by the cluster's CSI driver"
}

render_cmd() {
  local out=${1:-rendered}
  render "$out" namespace.yaml kvm-check.yaml job-ebs.yaml job-local.yaml
  say "rendered into $out (IMAGE=$IMAGE STORAGE_CLASS=$STORAGE_CLASS LOCAL_PATH=$LOCAL_PATH)"
}

case "${1:-}" in
  build) build ;;
  push) push ;;
  check) check ;;
  run-ebs) run_job ebs ;;
  run-local) run_job local ;;
  logs) logs "${2:-ebs}" ;;
  render) render_cmd "${2:-rendered}" ;;
  clean) clean ;;
  *) sed -n '2,8p' "$0"; exit 1 ;;
esac
