#!/usr/bin/env bash
# Install one sadbox instance on a Kubernetes cluster whose node pool has KVM.
#
#   ./install.sh install        # namespace, secret, PVC, base disk, StatefulSet
#   ./install.sh render [dir]   # only write the manifests (default: ./rendered)
#   ./install.sh base-disk      # (re)run the prebuilt-disk pull Job
#   ./install.sh uninstall      # delete the namespace
#
# All settings are environment variables; see README.md.
set -euo pipefail
cd "$(dirname "$0")"

NAMESPACE=${NAMESPACE:-sadbox}
IMAGE=${IMAGE:-}
SADBOX_HOST=${SADBOX_HOST:-}
ROUTE_DOMAIN=${ROUTE_DOMAIN-$SADBOX_HOST}
STORAGE_CLASS=${STORAGE_CLASS:-gp3}
DATA_SIZE=${DATA_SIZE:-200Gi}
INGRESS_CLASS=${INGRESS_CLASS:-nginx}
CLUSTER_ISSUER=${CLUSTER_ISSUER:-}
TLS_SECRET=${TLS_SECRET:-sadbox-tls}
ROUTE_TLS_SECRET=${ROUTE_TLS_SECRET:-sadbox-routes-tls}
MODE=${MODE:-device-plugin} # device-plugin | privileged
CPU_REQUEST=${CPU_REQUEST:-4}
MEMORY_REQUEST=${MEMORY_REQUEST:-8Gi}
BASE_DISK_ARTIFACT=${BASE_DISK_ARTIFACT:-}
ORAS_IMAGE=${ORAS_IMAGE:-ghcr.io/oras-project/oras:v1.2.0}
SADBOX_PASSWORD=${SADBOX_PASSWORD:-}
METRICS_TOKEN=${METRICS_TOKEN:-}
MASTER_KEY=${MASTER_KEY:-}        # base64 32-byte value; optional
NODE_LABEL=${NODE_LABEL:-sadbox.io/vm-host=true}

say() { printf '\n== %s\n' "$*"; }
need() { command -v "$1" >/dev/null || { echo "missing $1" >&2; exit 1; }; }
require() { [ -n "${!1:-}" ] || { echo "$1 is required (see README.md)" >&2; exit 1; }; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

subst() { # subst <src> <dst>
  local src=$1 dst=$2
  sed -e "s|__NAMESPACE__|${NAMESPACE}|g" \
      -e "s|__IMAGE__|${IMAGE}|g" \
      -e "s|__STORAGE_CLASS__|${STORAGE_CLASS}|g" \
      -e "s|__DATA_SIZE__|${DATA_SIZE}|g" \
      -e "s|__SADBOX_HOST__|${SADBOX_HOST}|g" \
      -e "s|__ROUTE_DOMAIN__|${ROUTE_DOMAIN}|g" \
      -e "s|__ROUTE_WILDCARD__|*.${ROUTE_DOMAIN}|g" \
      -e "s|__INGRESS_CLASS__|${INGRESS_CLASS}|g" \
      -e "s|__CLUSTER_ISSUER__|${CLUSTER_ISSUER}|g" \
      -e "s|__TLS_SECRET__|${TLS_SECRET}|g" \
      -e "s|__ROUTE_TLS_SECRET__|${ROUTE_TLS_SECRET}|g" \
      -e "s|__CPU_REQUEST__|${CPU_REQUEST}|g" \
      -e "s|__MEMORY_REQUEST__|${MEMORY_REQUEST}|g" \
      -e "s|__BASE_DISK_ARTIFACT__|${BASE_DISK_ARTIFACT}|g" \
      -e "s|__ORAS_IMAGE__|${ORAS_IMAGE}|g" \
      "$src" | {
        # leave cert-manager out entirely when no issuer is configured
        if [ -n "$CLUSTER_ISSUER" ]; then cat; else grep -v 'cert-manager.io/cluster-issuer:'; fi
      } >"$dst"
}

render() { # render <dir>
  local out=${1:-rendered}
  case "$MODE" in device-plugin|privileged) ;; *) echo "MODE must be device-plugin or privileged" >&2; exit 1 ;; esac
  mkdir -p "$out"
  for f in namespace pvc "statefulset-$MODE" service ingress-ui networkpolicy; do
    subst "k8s/$f.yaml" "$out/$f.yaml"
  done
  [ -n "$ROUTE_DOMAIN" ] && subst k8s/ingress-routes.yaml "$out/ingress-routes.yaml"
  [ -n "$BASE_DISK_ARTIFACT" ] && subst k8s/base-disk-job.yaml "$out/base-disk-job.yaml"
  say "rendered into $out (namespace=$NAMESPACE host=$SADBOX_HOST routes=$ROUTE_DOMAIN mode=$MODE)"
}

preflight() {
  local n
  n=$(kubectl get nodes -l "$NODE_LABEL" -o name 2>/dev/null | wc -l | tr -d ' ')
  [ "$n" != "0" ] || { echo "no node carries $NODE_LABEL — label the KVM node first (README.md)" >&2; exit 1; }
  echo "✔ $n KVM node(s)"
}

apply_base_disk() {
  local job=sadbox-base-disk
  [ -n "$BASE_DISK_ARTIFACT" ] || { echo "BASE_DISK_ARTIFACT is not set" >&2; exit 1; }
  [ -f "$TMP/base-disk-job.yaml" ] || subst k8s/base-disk-job.yaml "$TMP/base-disk-job.yaml"
  kubectl apply -f "$TMP/namespace.yaml"
  kubectl apply -f "$TMP/pvc.yaml"
  kubectl -n "$NAMESPACE" delete job "$job" --ignore-not-found >/dev/null
  kubectl apply -f "$TMP/base-disk-job.yaml"
  say "pulling $BASE_DISK_ARTIFACT onto the data volume (may take minutes)"
  local ok=0 st
  for _ in $(seq 1 360); do
    st=$(kubectl -n "$NAMESPACE" get "job/$job" \
      -o jsonpath='{range .status.conditions[*]}{.type}={.status}{"\n"}{end}' 2>/dev/null || true)
    case "$st" in
      *Complete=True*) ok=1; break ;;
      *Failed=True*) break ;;
    esac
    sleep 10
  done
  kubectl -n "$NAMESPACE" logs "job/$job" --tail=20 || true
  [ "$ok" = "1" ] || { echo "the base-disk job did not complete — see its pod" >&2; exit 1; }
}

install() {
  need kubectl
  require IMAGE
  require SADBOX_HOST
  require SADBOX_PASSWORD
  [ "${#SADBOX_PASSWORD}" -ge 8 ] || { echo "SADBOX_PASSWORD must be at least 8 characters" >&2; exit 1; }
  preflight
  render "$TMP"

  say "namespace, password and volume"
  kubectl apply -f "$TMP/namespace.yaml"
  kubectl -n "$NAMESPACE" create secret generic sadbox \
    --from-literal=password="$SADBOX_PASSWORD" --dry-run=client -o yaml | kubectl apply -f -
  if [ -n "$METRICS_TOKEN" ]; then
    kubectl -n "$NAMESPACE" create secret generic sadbox-metrics \
      --from-literal=token="$METRICS_TOKEN" --dry-run=client -o yaml | kubectl apply -f -
  fi
  if [ -n "$MASTER_KEY" ]; then
    kubectl -n "$NAMESPACE" create secret generic sadbox-master-key \
      --from-literal=master-key="$MASTER_KEY" --dry-run=client -o yaml | kubectl apply -f -
  fi
  kubectl apply -f "$TMP/pvc.yaml"

  if [ -n "$BASE_DISK_ARTIFACT" ]; then
    apply_base_disk
  else
    echo "⚠ BASE_DISK_ARTIFACT is not set: the base disk must already be at"
    echo "  /data/kvm/images/sadbox-base_latest/{rootfs.ext4,meta.json} in the volume"
  fi

  say "supervisor, service, ingress"
  kubectl apply -f "$TMP/statefulset-$MODE.yaml"
  kubectl apply -f "$TMP/service.yaml"
  kubectl apply -f "$TMP/ingress-ui.yaml"
  [ -n "$ROUTE_DOMAIN" ] && kubectl apply -f "$TMP/ingress-routes.yaml"
  kubectl apply -f "$TMP/networkpolicy.yaml"

  say "waiting for the pod"
  kubectl -n "$NAMESPACE" rollout status statefulset/sadbox --timeout=300s
  echo
  echo "→ https://$SADBOX_HOST  (sign in with SADBOX_PASSWORD)"
  echo "  VM state lives in $NAMESPACE/sadbox-data; removing the namespace destroys it."
}

case "${1:-}" in
  install) install ;;
  render) [ -n "${2:-}" ] && render "$2" || render ;;
  base-disk) need kubectl; render "$TMP"; apply_base_disk ;;
  uninstall)
    need kubectl
    say "deleting namespace $NAMESPACE"
    kubectl delete namespace "$NAMESPACE" --ignore-not-found --wait=false
    ;;
  *) sed -n '2,8p' "$0"; exit 1 ;;
esac
