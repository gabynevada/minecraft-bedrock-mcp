# Minecraft Bedrock MCP Server

A TypeScript-based MCP server for controlling Minecraft Bedrock Edition and Education Edition.

## Features

- **Core Tools**: Player, Blocks, World, Camera, System control
- **Advanced Building**: 10 types of 3D shape tools (cube, sphere, helix, torus, bezier curves, etc.)
- **Wiki Integration**: Search Minecraft Wiki for accurate information
- **Sequence System**: Automatic chaining of multiple operations
- **Natural Language**: Control Minecraft with natural language

## Quick Start

### 1. Installation

```bash
git clone https://github.com/Mming-Lab/minecraft-bedrock-education-mcp.git
cd minecraft-bedrock-education-mcp
bun install
bun run build
```

### 2. Minecraft Connection

This server uses a **behavior pack** as its Minecraft transport — there is no
`/connect` step. Install the included behavior pack into your world (cheats
enabled) and run the bridge so the pack can reach it. The pack polls the bridge
over HTTP.

Run it locally with `docker compose up -d` (MCP at `http://localhost:8060/mcp`),
or, for console LAN discovery, on the bridged VMware Fusion VM described below,
which exposes:

- Minecraft Bedrock: `<VM_IP>:19132`
- MCP Streamable HTTP: `http://<VM_IP>:8060/mcp`

### 3. AI Assistant Setup

Use the repo `.mcp.json` from an MCP client that supports project MCP config.
The client environment must include `MCP_BRIDGE_TOKEN` matching `.env`. It
connects to `http://localhost:8060/mcp` by default; set `MCP_URL` (e.g.
`http://<VM_IP>:8060/mcp`) in the client environment to use a remote bridge.
For Codex, copy `.codex/config.example.toml` to `.codex/config.toml` and edit
the `url`. A remote bridge must allow the client's Host header via
`MCP_ALLOWED_HOSTS` (the VMware scripts default it to the VM's LAN /24).

For manual MCP client configuration:

```json
{
  "mcpServers": {
    "minecraft-bedrock": {
      "type": "http",
      "url": "http://localhost:8060/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_BRIDGE_TOKEN}"
      }
    }
  }
}
```

**Claude Desktop**: `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
For other MCP clients, refer to their respective documentation for Streamable
HTTP MCP server configuration.

## Agent-controlled players

The pack uses the experimental `@minecraft/server-gametest` module, tested on
BDS 1.26.52.3 with Beta APIs enabled. Deploy all compiled files in
`behavior-pack/scripts`, the updated manifest and permissions. Ensure BDS script
module permissions allow GameTest alongside server/server-net. A server that
cannot load this manifest dependency cannot start the pack; setting `MCP_AGENT_MODE=off` does not remove the dependency. These players are server-controlled
entities, not Xbox-authenticated accounts.

Named players are explicitly created. Enable the tool and configure a safe,
loaded default spawn (solid ground with two air blocks above):

```sh
export MCP_AGENT_MODE=manual
export MCP_AGENT_SPAWN='{"x":24,"y":-60,"z":20}'
```

The default mode is `off`. Optional `MCP_AGENT_PROFILES` entries keyed by the
client's `X-MCP-Agent-Id` header can set connection-specific mode, default spawn,
dimension, and gamemode. The header does not select a player or authenticate a
separate user. The shared bridge bearer token remains the trust boundary.

Each AI subagent can create its own player through the same MCP connection:

```json
{"action":"create","name":"Builder","spawn":{"x":24,"y":-60,"z":20},"request_id":"create-builder-1"}
{"action":"create","name":"Farmer","spawn":{"x":24,"y":-60,"z":24}}
{"action":"navigate","agent":"Builder","position":{"x":54,"y":-60,"z":20},"timeout_ms":30000,"wait_ms":31000}
{"action":"rename","agent":"Builder","name":"Architect"}
{"action":"list"}
{"action":"leave","agent":"Architect"}
{"action":"join","agent":"Architect"}
```

Creation returns an immutable `agent_id`. Target every subsequent action with
exactly one of `agent` (current control name) or `agent_id`. Names are unique,
case-insensitive, and accept 1–32 letters, digits, underscores, or hyphens.
Rename updates the registry and visible name tag without replacing the live
entity. Bedrock's immutable spawn name is returned as `player_name`; player and
look tools resolve it for you:

```json
{ "action": "get_inventory", "agent": "Architect" }
```

The example above is a `player` call. Use `look {"agent":"Architect","quality":"low"}`
for a rendered head-position view. Agent views currently support the overworld.
The old implicit `target:"self"` allocation is replaced by explicit selectors.
Human players can still be targeted with `player_name`.

`leave` suspends a player and saves its appearance and supported visible
equipment. `join` resumes the same logical identity at its configured spawn;
an optional `spawn` changes that location. `remove` disconnects the player and
deletes its saved record/equipment. Records are stored in the world save and
survive bridge and world restarts. Replacing/resetting the world removes them.
No player is automatically spawned by opening an MCP session.

Skin settings are exposed through `appearance`:

```json
{
  "action": "appearance",
  "agent": "Architect",
  "appearance": {
    "arm_size": "Slim",
    "skin_color": { "red": 0.6, "green": 0.35, "blue": 0.2 }
  }
}
```

Appearance changes require native readback to match. **On the tested BDS
1.26.52.3 build, changed arm size/color were not reflected by `getPlayerSkin`, so
these overrides return `APPEARANCE_UNSUPPORTED` and keep the prior profile.**
`list` and `status` expose capabilities; `appearance` and `applied_appearance`
separate saved settings from native readback. Persona outfit presets and custom
PNG skins are not available. A rendering client is still needed to verify visual
skin fidelity; block-renderer images do not prove skin appearance.

Visible equipment persistence covers armor, offhand, and the selected mainhand
stack, including supported durability, enchantments, names, lore, item locks,
adventure restrictions, and dynamic properties. Colored leather, banners/shields,
charged crossbows, books, containers, and other unsupported item metadata return
`UNSUPPORTED_EQUIPMENT` before suspension; the live player is retained. Other
inventory slots, health, experience, and last location are not persisted.
Use `leave` before a planned BDS shutdown to save equipment. An unexpected restart
of an active player reports that gear was not saved; an interrupted item transfer
reports `EQUIPMENT_RECOVERY_REQUIRED` and will not replay uncertain equipment.
Death follows world drop/keep-inventory rules and never restores a stale snapshot.

Each player has a queue of up to 16 waiting actions. Different players run
concurrently; same-player actions run serially. `stop` cancels active and queued
work immediately. A separate MCP session can observe but cannot mutate a player
through `agent` while another session holds its control lease. Administrative
`player`/command operations retain shared bridge privileges and bypass this
gameplay queue. Subagents sharing a session share
that permission. Session teardown cancels work; after 60 seconds without control,
the pack attempts to save and suspend the player. A bridge outage expires control
in 15 seconds, followed by the same grace period. Unsupported equipment keeps the
player present with a reported suspension error.

`batch` runs up to 64 ordered gameplay steps in the pack and returns per-step
results, stopping on the first failure:

```json
{
  "action": "batch",
  "agent": "Architect",
  "steps": [
    { "action": "turn", "yaw": 90 },
    { "action": "move", "forward": 1, "duration_ms": 300 }
  ],
  "wait_ms": 5000
}
```

Steps inherit their target and derive retry IDs from the batch; do not put agent
selectors, lifecycle actions, nested batches, or request IDs in steps. `queued`
and `running` are pending states, not completion. Query `status` with `action_id`
or set `wait_ms` (0–31000). Navigation/mining use `timeout_ms` (100–30000,
default 10000). Long routes use bounded short waypoints and replanning. Move/use
require `duration_ms` (50–5000); strafe defaults to zero. Placement defaults to
selected hotbar slot and takes the SUPPORT block plus face. Interaction accepts
an optional face and searches for a visible point on small block hitboxes.

Reuse `request_id` only for an identical retry. The latest 128 actions are retained
in memory; up to 16 completed lifecycle/appearance receipts are saved with each
record. The world allows 64 existing player records and 4096 total creation/removal records; removed records retain retry protection. Gameplay is never replayed automatically across a restart. `RESULT_UNKNOWN`
requires checking status before retrying. The world registry namespace
`mcp_agents:` is reserved from generic persistent-data writes/deletes.

Deploy using the local-test-world skill and run `bun tests/bds/agent-player.ts`.
It saves evidence under `/tmp/mcp-named-agents`. Run `agent-ramp.ts` for slab-ramp navigation. `agent-lifecycle.ts` restarts the
local bridge/BDS, explicitly preserving the world save to test persistence;
`agent-dimensions.ts` checks dimension boundaries with the optional network bot.
Stop the bot and remove test agents before no-player regression suites.

## Agent development setup

Shared repository instructions live in [AGENTS.md](AGENTS.md). Project skills
live in [`.agents/skills/`](.agents/skills/), which Codex discovers automatically.
Claude Code uses the same files through the relative `.claude/skills` symlink.
Edit skills at their canonical `.agents/skills/` paths. Archived evaluation runs
and skill snapshots live in `.agents/skill-evals/`, outside skill discovery.

Start your harness from this repository. If you use the local `codex-work`
wrapper, a read-only discovery smoke test is:

```bash
codex-work exec --ephemeral --sandbox read-only \
  'Without using tools, list the project skills available in your startup context and summarize the repository instructions from AGENTS.md.'
```

## Available Tools

19 tools are registered; there is no legacy alias mode.

### Core Tools

- `agent` - Session-owned simulated player: join, rename, navigation, bounded movement, turn, jump, inventory equip, mine, place, interact, use, attack, stop, respawn and leave
- `player` - Player management (location, items, abilities)
- `blocks` - Block operations (place, remove, fill)
- `world` - Time, weather, online players, connection information and chat
- `camera` - Move a player's camera for cinematics (viewpoint, fade) — shows the human, not the agent
- `system` - Scoreboard and UI display
- `minecraft_wiki` - Wiki search
- `sequence` - Multi-tool chaining execution
- `scan` - Non-destructive area readback that the model can _see_: heightmap and structure scans return PNG renders (top-down map, 3D isometric, floor-plan cutaways, facade elevations) with real block colors and players/mobs marked, plus column/probe readback with full block states
  Structure scans default to images plus sample counts, coordinates, and bounds warnings. Add `analysis:true` for heuristic window/door/hole estimates, `ascii:true` for an ASCII cross-section, or `detail:true` for the cross-section and floor plans. `image:false` suppresses structure images without enabling other output; use `image:false,ascii:true` for text maps. Views and `cut_y` cutaways remain available without analysis.
- `look` - First-person view: what a player standing somewhere would see (from a player's eyes or any point; sees through glass, marks visible mobs)
- `effects` - Apply/query/remove status effects on a player
- `entities` - Query/filter/remove/tag entities; `op:"spawn"` arranges mobs in a ring, grid or scatter pattern
- `block_query` - Read the real block type + permutation state at a coordinate, or find a block type in a box
- `sounds` - Play a sound to a player or at a world location
- `persistent_data` - Read/write key-value data that persists in the world save

### Construction and commands

- `build_shape` - Cube, line, sphere, cylinder, ellipsoid, torus, helix, Bezier curve, paraboloid and hyperboloid. Use `action:"describe"` with a `shape` to retrieve its parameter schema, then pass those parameters in `params` to build. Existing geometry, optimization and chunk-loading behavior is retained.
- `schematic` - Place multi-material structures from regions or compressed voxels, including block states.
- `execute_command` - Execute a single raw command, preserving failures and success counts.
- `batch` - Execute multiple raw commands with loading assistance and per-command failure summaries.

### Migrating callers

The separate `build_*` tools, `spawn`, `send_message`, and `world` action `run_command` have been removed. Update callers as follows:

```json
{"tool":"build_shape","arguments":{"shape":"sphere","params":{"centerX":0,"centerY":70,"centerZ":0,"radius":4,"material":"stone"}}}
{"tool":"entities","arguments":{"op":"spawn","entityType":"cow","count":3,"x":0,"y":64,"z":0,"pattern":"ring","radius":4}}
{"tool":"world","arguments":{"action":"send_message","message":"Hello!"}}
{"tool":"execute_command","arguments":{"command":"time set day"}}
```

For targeted chat, use `player` action `send_message` or `world` action `send_message` with `target`. Sequences use the registered tool name and its action/op as `type`; tools without an action/op use `type:"execute"`. Sequences retain per-step data and images, stop on errors by default, and report failure even with `on_error:"continue"`. Retries repeat the operation; use them only when repeating a mutation is appropriate. Nested cross-tool sequences are rejected.

Unsupported player ping, Xbox ID, UUID and device ID are reported as `null`, as are unmeasured world latency and player capacity. `uniqueId` remains the scripting entity ID.

## Usage Examples

### Basic Usage

Just talk naturally to the AI assistant:

```
Tell me my current coordinates
→ Gets player position

Place a diamond block in front of me
→ Places block

Build a glass dome with radius 10
→ Sphere building (hollow)

Create a spiral staircase with stone bricks
→ Helix building

How many villagers are nearby?
→ Entity search
```

### Complex Building

```
I want to build a castle
→ AI automatically combines multiple tools to build

Create a smooth bridge using bezier curves
→ Natural curved bridge with bezier tool

Make it night and start raining
→ World control (time & weather)
```

### Automatic Error Correction

```
User: "Place a daimond_block"
System: ❌ Unknown block: minecraft:daimond_block
        💡 Use the minecraft_wiki tool to search for valid block IDs

AI: Let me search the wiki for the correct ID...
    → Automatically searches for and corrects to "diamond_block"
```

## Development

This project is **pure ESM** (`"type": "module"`) and runs on the **Bun** runtime.

```bash
bun run dev      # run TypeScript source directly (no build step)
bun run build    # type-check + emit ESM to dist/ via tsc
bun start        # run the compiled dist/server-pack.js
bun test         # run the test suite
```

## VMware Fusion Bedrock Host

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

### Module conventions

`tsconfig.json` uses `"module"`/`"moduleResolution": "nodenext"`. Under ESM,
relative imports **must include an explicit extension**. Always use the `.js`
extension even though the source files are `.ts` — TypeScript and Bun both
resolve `./foo.js` to `./foo.ts`:

```ts
import { Thing } from "./thing.js"; // resolves thing.ts
import { util } from "../utils/geometry/index.js"; // directory → /index.js
```

CommonJS is **not supported**: no `require`, `module.exports`, `__dirname`, or
`__filename`. Use `import.meta.url` (and `fileURLToPath`) where a module path is
needed.

## Technical Specifications

- **Token Optimization**: Automatic data compression (98% reduction)
- **Error Auto-correction**: AI detects and fixes mistakes automatically
- **Multilingual**: Japanese/English support

## Requirements

- **Bun** 1.3.0 or higher
- **Minecraft Bedrock Edition** or **Education Edition**
- World with **cheats enabled**
- **MCP client** (e.g., Claude Desktop)

## License

GPL-3.0

## Acknowledgments

- [Model Context Protocol](https://modelcontextprotocol.io) - AI integration protocol specification
- [Anthropic](https://www.anthropic.com) - Claude AI and MCP TypeScript SDK

## Related Links

- [Official MCP Specification](https://modelcontextprotocol.io)
- [Minecraft Wiki](https://minecraft.wiki)
