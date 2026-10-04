# Deployment

[Project overview](../README.md) · [Documentation index](README.md)

## Persistent Docker world

Copy `.env.example` to `.env`. Set `BDS_DATA_DIR` to your server data directory
and replace the placeholder `MCP_BRIDGE_TOKEN` with a strong secret. The default
Compose file uses the world name `Escorial`. Prepare that world with cheats and
Beta APIs enabled and activate the behavior pack in its
`world_behavior_packs.json`:

```json
[{ "pack_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890", "version": [1, 0, 0] }]
```

Keep the pack's `manifest.json`, `permissions.json`, and compiled scripts
together. The manifest requires experimental `server`, `server-net`, and
`server-gametest` modules; disabling agent mode does not remove that dependency.
Ensure BDS script permissions allow those modules and HTTP access to
`bridge:8059`. The included Compose mounts the pack into the server's data
directory; activating it and enabling world experiments are separate setup steps.
For an automatically prepared disposable world, use the
[local-test-world runbook](../.agents/skills/local-test-world/SKILL.md).

```sh
bun run pack:build
docker compose up -d --build
```

MCP listens at `http://localhost:8060/mcp`. The unauthenticated pack API on 8059
stays on the private container network. Configure `MCP_ALLOWED_HOSTS` for remote
clients and export the same `MCP_BRIDGE_TOKEN` in the client environment. Keep
credentials in `.env` or a secret environment; do not commit them.

After pack edits, rebuild it and restart BDS; after bridge edits, rebuild the
bridge image:

```sh
bun run pack:build
docker compose restart minecraft-bedrock
docker compose up -d --build bridge
```

## VMware Fusion Bedrock host

For console LAN discovery, run BDS inside a bridged Linux VM instead of
macOS/OrbStack NAT. The VM deployment uses `docker-compose.vmware.yml` with host
networking so BDS owns the VM's LAN `19132/udp` directly.

1. Create an Ubuntu VM in VMware Fusion.
2. Set the VM network adapter to **Bridged**, not NAT/shared.
3. Enable SSH in the VM. The scripts use your ssh agent/config; set `SSH_KEY`
   to use a specific private key.
4. From this Mac, deploy and start the stack:

```bash
tools/vmware-deploy.sh user@VM_IP
```

To create the bridged Ubuntu VM automatically first:

```bash
tools/vmware-create-vm.sh
tools/vmware-deploy.sh ubuntu@VM_IP
```

The script stops the local BDS container, copies the repo and world data, writes
the VM `.env`, installs Docker if needed, installs amd64 emulation on ARM Linux
VMs if needed, and starts:

```bash
docker compose -f docker-compose.vmware.yml up -d --build
```

After deployment, direct-connect Minecraft clients to `VM_IP:19132`. Consoles
should discover `Escorial` under Play -> Friends -> LAN Games when the VM is on
the same LAN.

For routine code/config updates after the VM exists:

```bash
tools/vmware-update.sh user@VM_IP   # or set VM_TARGET in .env
```

Use this when behavior-pack files changed so BDS reloads the pack:

```bash
RESTART_BDS=1 tools/vmware-update.sh user@VM_IP
```

Use the heavier `tools/vmware-deploy.sh` only for first-time setup or when
intentionally re-syncing world data from the Mac to the VM.
