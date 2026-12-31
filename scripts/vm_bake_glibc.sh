#!/usr/bin/env bash
# vm_bake_glibc.sh — offline guest-agent bake into the glibc golden image.
#
# Why: the jammy cloud image's cloud-init (26.1) completed with DataSourceNone
# despite a valid cidata-labeled seed disk (host blkid confirms LABEL="cidata";
# guest kernel sees /dev/vdb) — the NoCloud path is not reliable here, so the
# agent is provisioned offline instead: copy the agent + a systemd unit into
# the golden's rootfs and enable the unit. No cloud-init dependency at boot.
#
# Needs root for nbd + mount (owner approval, 2026-12-30). Bakes into a NEW
# file (glibc-golden-baked.qcow2); the base golden stays pristine.
# Writes a bake record (hashes) to glibc-cloud.baked.json for the bring-up to
# prefer, with hash verification.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)" # repo root, location-independent
IMAGES="$ROOT/project/images"
GOLDEN="$IMAGES/glibc-golden.qcow2"
BAKED="$IMAGES/glibc-golden-baked.qcow2"
AGENT="$ROOT/harness/vm/guest_agent.py"
MNT=/mnt/graphene-golden
NBD=/dev/nbd0

[ -f "$GOLDEN" ] || { echo "missing golden: $GOLDEN (run: graphene vm golden glibc-cloud)"; exit 1; }
[ -f "$AGENT" ] || { echo "missing agent: $AGENT"; exit 1; }

BASE_HASH=$(sha256sum "$GOLDEN" | cut -d' ' -f1)
AGENT_HASH=$(sha256sum "$AGENT" | cut -d' ' -f1)

# 1. bake target: fresh copy of the pristine golden
rm -f "$BAKED"
qemu-img convert -O qcow2 "$GOLDEN" "$BAKED"

# 2. connect via nbd, find the rootfs partition (LABEL=cloudimg-rootfs)
sudo modprobe nbd
sudo qemu-nbd --connect="$NBD" "$BAKED"
sleep 1
ROOTDEV=$(sudo blkid -o device -t LABEL=cloudimg-rootfs "$NBD"p* 2>/dev/null | head -1 || true)
if [ -z "$ROOTDEV" ]; then
  echo "rootfs partition not found on $NBD"; sudo qemu-nbd -d "$NBD" || true; exit 1
fi
echo "rootfs: $ROOTDEV"

sudo mkdir -p "$MNT"
sudo mount "$ROOTDEV" "$MNT"

# 3. evidence: what the image's cloud-init was configured to do (recorded)
echo "=== datasource_list in image ==="
sudo grep -rh "datasource_list" "$MNT/etc/cloud/" 2>/dev/null | head -3 || echo "(none found)"
echo "=== python3 present ==="
ls "$MNT"/usr/bin/python3* 2>/dev/null | head -2 || echo "PYTHON3 MISSING — agent runtime absent"

# 4. bake: agent binary + systemd unit + enable
sudo install -m 0755 "$AGENT" "$MNT/usr/local/bin/graphene-guest-agent"
sudo tee "$MNT/etc/systemd/system/graphene-guest-agent.service" > /dev/null <<'EOF'
[Unit]
Description=graphene guest agent (virtio-serial JSON-RPC)
After=systemd-udev-settle.service

[Service]
ExecStart=/usr/local/bin/graphene-guest-agent --serial /dev/virtio-ports/org.graphene.agent
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
sudo mkdir -p "$MNT/etc/systemd/system/multi-user.target.wants"
sudo ln -sf ../graphene-guest-agent.service \
  "$MNT/etc/systemd/system/multi-user.target.wants/graphene-guest-agent.service"

# 5. verify the bake landed, then detach
sudo test -x "$MNT/usr/local/bin/graphene-guest-agent" && echo "agent installed"
sudo test -L "$MNT/etc/systemd/system/multi-user.target.wants/graphene-guest-agent.service" && echo "unit enabled"
sudo sync
sudo umount "$MNT"
sudo qemu-nbd -d "$NBD"

BAKED_HASH=$(sha256sum "$BAKED" | cut -d' ' -f1)
BAKED_BYTES=$(stat -c %s "$BAKED")
UNIT_HASH=$(sha256sum "$MNT/../etc/systemd/system/graphene-guest-agent.service" 2>/dev/null | cut -d' ' -f1 || echo unknown)

cat > "$IMAGES/glibc-cloud.baked.json" <<EOF
{
  "class": "glibc-cloud",
  "baked_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "base_disk": { "path": "$GOLDEN", "hash": "sha256:$BASE_HASH" },
  "baked_disk": { "path": "$BAKED", "hash": "sha256:$BAKED_HASH", "bytes": $BAKED_BYTES },
  "agent": { "path": "$AGENT", "hash": "sha256:$AGENT_HASH" },
  "method": "qemu-nbd offline bake (cloud-init NoCloud unreliable: DataSourceNone on jammy cloud-init 26.1)",
  "kernel": "$(sudo blkid -o value -t LABEL=cloudimg-rootfs $NBD 2>/dev/null || echo n/a)"
}
EOF
echo "BAKE-DONE: $BAKED (sha256:$BAKED_HASH)"