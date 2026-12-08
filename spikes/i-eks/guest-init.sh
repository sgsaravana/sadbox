#!/bin/busybox sh
# The spike guest's init. Busybox-static is the whole userspace.
#
# Boot → "SADBOX-READY" is the create target; the 64 MiB write proves the disk
# is really ours and writable; then it sleeps until the host shuts the VMM down.
BB=/bin/busybox

$BB mount -t devtmpfs devtmpfs /dev 2>/dev/null || {
  mkdir -p /dev
  $BB mknod /dev/console c 5 1
}
$BB mount -t proc proc /proc 2>/dev/null
$BB mount -t sysfs sysfs /sys 2>/dev/null

$BB echo "SADBOX-READY uptime=$($BB cat /proc/uptime | $BB cut -d' ' -f1)" > /dev/console

$BB dd if=/dev/zero of=/write.bin bs=1M count=64 2>/dev/null
$BB sync
$BB echo "SADBOX-WRITE-OK" > /dev/console

while :; do $BB sleep 3600; done
