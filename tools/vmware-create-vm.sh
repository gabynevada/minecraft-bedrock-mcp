#!/usr/bin/env bash
set -euo pipefail

VM_NAME="${VM_NAME:-Minecraft Bedrock}"
VM_DIR="${VM_DIR:-$HOME/Virtual Machines.localized/$VM_NAME.vmwarevm}"
VMX="$VM_DIR/$VM_NAME.vmx"
VM_DISK="$VM_DIR/$VM_NAME.vmdk"
SEED_ISO="$VM_DIR/seed.iso"
IMAGE_URL="${IMAGE_URL:-https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-arm64.img}"
IMAGE_CACHE="${IMAGE_CACHE:-$HOME/Downloads/ubuntu-noble-server-cloudimg-arm64.img}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519.pub}"
VM_CPUS="${VM_CPUS:-4}"
VM_MEMORY_MB="${VM_MEMORY_MB:-6144}"
VM_DISK_SIZE="${VM_DISK_SIZE:-40G}"
VMNET="${VMNET:-vmnet2}"
VM_BSD_NAME="${VM_BSD_NAME:-en0}"
VM_DISPLAY_NAME="${VM_DISPLAY_NAME:-Ethernet}"
VM_START_MODE="${VM_START_MODE:-gui}"
VMRUN="/Applications/VMware Fusion.app/Contents/Public/vmrun"

if [[ -e "$VM_DIR" ]]; then
  echo "VM already exists: $VM_DIR" >&2
  echo "Set VM_NAME to a new name or remove the existing VM first." >&2
  exit 1
fi

for cmd in curl qemu-img hdiutil "$VMRUN"; do
  if ! command -v "$cmd" >/dev/null 2>&1 && [[ ! -x "$cmd" ]]; then
    echo "Missing required command: $cmd" >&2
    exit 1
  fi
done

if [[ ! -f "$SSH_KEY" ]]; then
  echo "Missing SSH public key: $SSH_KEY" >&2
  exit 1
fi

mkdir -p "$VM_DIR"
TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "Downloading Ubuntu ARM cloud image if needed..."
curl -L --fail --continue-at - --output "$IMAGE_CACHE" "$IMAGE_URL"

echo "Preparing VM disk..."
cp "$IMAGE_CACHE" "$TMP_DIR/root.img"
qemu-img resize "$TMP_DIR/root.img" "$VM_DISK_SIZE"
qemu-img convert -p -O vmdk -o subformat=monolithicSparse,adapter_type=lsilogic "$TMP_DIR/root.img" "$VM_DISK"

echo "Creating cloud-init seed ISO..."
SSH_AUTHORIZED_KEY="$(cat "$SSH_KEY")"
mkdir -p "$TMP_DIR/seed"
cat > "$TMP_DIR/seed/meta-data" <<EOF
instance-id: minecraft-bedrock
local-hostname: minecraft-bedrock
EOF

cat > "$TMP_DIR/seed/user-data" <<EOF
#cloud-config
hostname: minecraft-bedrock
manage_etc_hosts: true
users:
  - default
  - name: ubuntu
    gecos: Ubuntu
    groups: [adm, cdrom, dip, lxd, sudo]
    shell: /bin/bash
    sudo: ["ALL=(ALL) NOPASSWD:ALL"]
    lock_passwd: true
    ssh_authorized_keys:
      - $SSH_AUTHORIZED_KEY
ssh_pwauth: false
package_update: true
packages:
  - open-vm-tools
  - curl
  - rsync
  - ca-certificates
  - qemu-user-static
runcmd:
  - [ systemctl, enable, --now, open-vm-tools.service ]
  - [ systemctl, enable, --now, ssh.service ]
final_message: "minecraft-bedrock cloud-init complete"
EOF

hdiutil makehybrid -iso -joliet -default-volume-name cidata -o "$SEED_ISO" "$TMP_DIR/seed" >/dev/null

echo "Writing VMware config..."
cat > "$VMX" <<EOF
.encoding = "UTF-8"
config.version = "8"
virtualHW.version = "22"
virtualHW.productCompatibility = "hosted"
displayName = "$VM_NAME"
guestOS = "arm-ubuntu-64"
firmware = "efi"
nvram = "$VM_NAME.nvram"
uefi.secureBoot.enabled = "FALSE"

numvcpus = "$VM_CPUS"
cpuid.coresPerSocket = "1"
memsize = "$VM_MEMORY_MB"

pciBridge0.present = "TRUE"
pciBridge4.present = "TRUE"
pciBridge4.virtualDev = "pcieRootPort"
pciBridge4.functions = "8"
pciBridge5.present = "TRUE"
pciBridge5.virtualDev = "pcieRootPort"
pciBridge5.functions = "8"
pciBridge6.present = "TRUE"
pciBridge6.virtualDev = "pcieRootPort"
pciBridge6.functions = "8"
pciBridge7.present = "TRUE"
pciBridge7.virtualDev = "pcieRootPort"
pciBridge7.functions = "8"

vmci0.present = "TRUE"
hpet0.present = "TRUE"
tools.syncTime = "TRUE"
tools.upgrade.policy = "upgradeAtPowerCycle"

nvme0.present = "TRUE"
nvme0:0.present = "TRUE"
nvme0:0.fileName = "$VM_NAME.vmdk"

sata0.present = "TRUE"
sata0:1.present = "TRUE"
sata0:1.deviceType = "cdrom-image"
sata0:1.fileName = "seed.iso"
sata0:1.startConnected = "TRUE"

usb.present = "TRUE"
ehci.present = "TRUE"
usb_xhci.present = "TRUE"
sound.present = "FALSE"
floppy0.present = "FALSE"

ethernet0.present = "TRUE"
ethernet0.connectionType = "custom"
ethernet0.vnet = "$VMNET"
ethernet0.bsdName = "$VM_BSD_NAME"
ethernet0.displayName = "$VM_DISPLAY_NAME"
ethernet0.virtualDev = "e1000e"
ethernet0.addressType = "generated"
ethernet0.linkStatePropagation.enable = "TRUE"

powerType.powerOff = "soft"
powerType.powerOn = "soft"
powerType.suspend = "soft"
powerType.reset = "soft"
extendedConfigFile = "$VM_NAME.vmxf"
EOF

cat > "$VM_DIR/$VM_NAME.vmxf" <<EOF
<?xml version="1.0"?>
<Foundry>
  <VM>
    <VMId type="string">$VM_NAME</VMId>
  </VM>
</Foundry>
EOF

echo "Starting VM..."
"$VMRUN" start "$VMX" "$VM_START_MODE"

echo
echo "Created and started: $VMX"
echo "SSH user: ubuntu"
echo "After the VM receives DHCP, deploy with:"
echo "  tools/vmware-deploy.sh ubuntu@VM_IP"
