# Deployment

[Project overview](../README.md) · [Documentation index](README.md)

## Persistent quick start

The recommended first install is `compose.quickstart.yml`. From a fresh checkout:

```sh
# Accept only after reading https://www.minecraft.net/eula
bash scripts/setup.sh --accept-eula
docker compose -f compose.quickstart.yml up -d --build
docker compose -f compose.quickstart.yml logs -f minecraft-bedrock bridge
```

Setup requires Docker Compose, Bash, OpenSSL, `zip`, and `unzip`. It uses the
compiled pack included in the checkout/release; no host Bun or Node is needed.
Linux amd64 is native; Apple Silicon/ARM requires Docker amd64 emulation.
On Windows, run these Bash commands inside WSL2 with Docker integration.
The template is a minimal flat creative world with Beta APIs enabled. Docker
imports it only when no world exists; `FORCE_WORLD_COPY=false` preserves it on
restarts. `FORCE_PACK_COPY=true` updates the bundled behavior pack on startup.
The game server authenticates players through Xbox services. Gameplay ports
19132/19133 are published for LAN access; the administrator MCP endpoint is
published only on 127.0.0.1:8060. The pack HTTP interface is not published.

The generated `.env` has mode 600 and a random 256-bit token. Setup refuses to
overwrite an existing `.env`. Keep it private. Edit `SERVER_NAME`, `LEVEL_NAME`,
`BDS_DATA_DIR`, or ports before first startup; changing `LEVEL_NAME` later selects
a different world. Default world data lives in `.local/data`, outside Git.

After the server starts:

```sh
docker compose -f compose.quickstart.yml exec -T bridge \
  bedrock-mcp call world '{"action":"get_time"}'
```

The container reads `.env`; external MCP hosts need the same `MCP_BRIDGE_TOKEN` in their
own environment. Use the repository's client example and a host supporting
MCP 2026-07-28. Education Edition and Java Edition are not supported targets.
The pack was tested on BDS 1.26.71.1. Revalidate beta APIs on upgrades.
The container downloads the currently available BDS build by
default because older downloads may disappear.

### Stop, back up, and upgrade

Stop the server before copying world data to obtain a consistent backup:

```sh
docker compose -f compose.quickstart.yml stop
# Default data path; adjust if BDS_DATA_DIR was changed.
mkdir -p .local/backups
tar -czf ".local/backups/world-$(date +%Y%m%d-%H%M%S).tar.gz" -C .local data
```

Copy backups to separate storage and do not commit them. Protect any separately
backed-up `.env` as a credential. To restore, stop the stack and restore the data
directory from your backup, preserving permissions and the original world name.

After checking out a new release, keep `.env` and `.local/data`, then run:

```sh
bash scripts/assemble-world-pack.sh
docker compose -f compose.quickstart.yml up -d --build --force-recreate
```

If developing from edited pack source, run `bun run pack:build` before assembling
the world-pack archive. Do not rerun setup or delete the data directory to upgrade. Validate major BDS
changes against a backup first. The `.mcpack` download is only the add-on;
BDS still needs world experiments and script permissions configured.

For remote MCP access, use a trusted private network or TLS proxy, configure
`MCP_ALLOWED_HOSTS`, and intentionally change `MCP_BIND_ADDRESS` if needed.
Read [SECURITY.md](../SECURITY.md). Never publish port 8059.

## Existing persistent Docker world

Copy `.env.example` to `.env`. Set `BDS_DATA_DIR` to your server data directory
and replace the placeholder `MCP_BRIDGE_TOKEN` with a strong secret. Set
`LEVEL_NAME` to your world's directory name under `BDS_DATA_DIR/worlds`. The
default is `mcpworld`, and BDS creates a new, empty world if there is none with
that name. Prepare your world with cheats and Beta APIs enabled and activate the
behavior pack in its `world_behavior_packs.json`:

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
networking so BDS owns the VM's LAN ports directly. The pinned container
image waits for old TCP connections to clear on restart. A Bash check
also runs before the image entrypoint because the image's own check uses
`grep`, which can crash under x86 emulation on ARM. This works around
[BDS-23133](https://github.com/itzg/docker-minecraft-bedrock-server/issues/709),
which can leave the game running without a NetherNet listener. The image
digest pins the launcher. The Minecraft server download still follows the
image's default version policy.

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
should discover your `SERVER_NAME` under Play -> Friends -> LAN Games when the VM
is on the same LAN.

Both VMware scripts copy `SERVER_NAME` and `LEVEL_NAME` from the local `.env` to
the VM. They stop without changing anything if the server data has worlds but
none named `LEVEL_NAME`.

For routine code/config updates after the VM exists:

```bash
tools/vmware-update.sh user@VM_IP   # or set VM_TARGET in .env
```

Use this after pack or image changes to recreate Bedrock with the pinned image:

```bash
RESTART_BDS=1 tools/vmware-update.sh user@VM_IP
```

On initial deployment and recreation, Compose waits up to 240 seconds for
readiness. The game check queries the NetherNet join endpoint on TCP port 19132. A bridge-only update checks the running game without restarting it.
If the check fails, inspect the game logs and container health before retrying.
A successful probe verifies local connectivity. A LAN client still needs to
be able to reach the VM.

Use the heavier `tools/vmware-deploy.sh` only for first-time setup or when
intentionally re-syncing world data from the Mac to the VM.
