# Phase 0 spike image: the product's Cloud Hypervisor and guest kernel, plus
# enough tools to build a tiny ext4 disk and benchmark it. Deliberately not the
# sadbox image: this measures the node, not the base rootfs.
#
# The ARGs are kept in step with src/driver/kvm/vmm.ts (the unit tests check
# the product side); bump them together.
FROM debian:trixie-slim

ARG CH_VERSION=v54.0
ARG KERNEL_TAG=ch-release-v7.2.8-20261009
ARG TARGETARCH

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl busybox-static e2fsprogs fio jq procps coreutils \
 && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) ch=cloud-hypervisor-static; kernel=vmlinux-x86_64 ;; \
      arm64) ch=cloud-hypervisor-static-aarch64; kernel=Image-arm64 ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    mkdir -p /opt/sadbox; \
    curl -fsSL -o /opt/sadbox/cloud-hypervisor \
      "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/${ch}"; \
    curl -fsSL -o /opt/sadbox/kernel \
      "https://github.com/cloud-hypervisor/linux/releases/download/${KERNEL_TAG}/${kernel}"; \
    chmod 0755 /opt/sadbox/cloud-hypervisor

COPY guest-init.sh /opt/sadbox/guest-init.sh
COPY run-in-pod.sh /usr/local/bin/run-in-pod
RUN chmod 0755 /usr/local/bin/run-in-pod

ENTRYPOINT ["/usr/local/bin/run-in-pod"]
