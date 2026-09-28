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

This bridge requires **MCP 2026-07-28**. Upgrade your MCP host before deploying;
initialization-based clients are rejected with a supported-version diagnostic.
Use the repo `.mcp.json` from a host supporting this revision and project config.
The included modern client works with `MCP_BRIDGE_TOKEN=... bun tools/mcp-client.ts`.
See [transport architecture and migration](docs/mcp-modern-architecture.md).
The client environment must include `MCP_BRIDGE_TOKEN` matching `.env`. It
connects to `http://localhost:8060/mcp` by default; set `MCP_URL` (e.g.
`http://<VM_IP>:8060/mcp`) in the client environment to use a remote bridge.
For Codex, copy `.codex/config.example.toml` to `.codex/config.toml` and edit
the `url`. A remote bridge must allow the client's Host header via
`MCP_ALLOWED_HOSTS`, e.g. `192.168.1.*,minecraft-bedrock.localdomain`.
Set a distinct stable `X-MCP-Controller-Id` header per worker; omitting it shares
that credential's default controller. This is independent of persistent player names.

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
separate user. For the full `/mcp` endpoint, the shared admin bearer token remains the trust boundary. The restricted connection described below uses separate owner credentials.

On the full administrative connection, each AI subagent can create its own player:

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
No player is automatically spawned by discovering or calling MCP.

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
work immediately. A separate application controller can observe but cannot mutate a player
through `agent` while another controller holds its control lease. Administrative
`player`/command operations retain shared bridge privileges and bypass this
gameplay queue. Subagents sharing a controller share
that permission. Explicit release or controller idle cleanup cancels work; after 60 seconds without control,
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

## Restricted agent MCP

One bridge serves two MCP connections to the same world:

| Endpoint     | Credential                           | Tools                                        |
| ------------ | ------------------------------------ | -------------------------------------------- |
| `/mcp`       | `MCP_BRIDGE_TOKEN`                   | All 20 administrative tools                  |
| `/mcp/agent` | A token from `MCP_AGENT_CREDENTIALS` | `agent`, `observe`, and gameplay-only `jobs` |

Enable named players and configure one stable owner identity per team:

```sh
export MCP_AGENT_MODE=manual
export MCP_AGENT_SPAWN='{"x":24,"y":-60,"z":20}'
export MCP_AGENT_CREDENTIALS='{"builders":{"token":"replace-with-a-separate-secret","max_agents":4}}'
```

Use a safe, loaded spawn in your world. Each credential may also specify `spawn`
with `x`, `y`, `z`. Restricted creation always uses survival in the Overworld;
`X-MCP-Agent-Id` cannot select a privileged profile. The token must be nonempty
and distinct from the admin token and every other owner token. Without configured
agent credentials, the restricted endpoint rejects all authentication attempts.

Configure the gameplay client with URL `http://localhost:8060/mcp/agent` and
`Authorization: Bearer <builders-token>`. Give gameplay workers only this
connection and credential. Keep the admin connection for setup and recovery.
The endpoints reject each other's credentials. Every request authenticates
independently; controller IDs are scoped to the authenticated owner and endpoint.

A gameplay worker can call:

```json
{"action":"create","name":"Builder"}
{"action":"inventory","agent":"Builder"}
{"action":"navigate","agent":"Builder","position":{"x":28,"y":-60,"z":20},"wait_ms":5000}
{"action":"batch","agent":"Builder","steps":[{"action":"turn","yaw":90},{"action":"move","forward":1,"duration_ms":300}],"wait_ms":5000}
```

Those are `agent` calls. To see through the character, call `observe`:

```json
{ "agent": "Builder", "quality": "low", "image": true }
```

Observation uses the character's head position and facing, fixed 80° horizontal
FOV and 64-block range. Turn the character to change the view. It returns the
crosshair block, visible entity IDs for targeting, and a schematic raycast image.
`image:false` returns text/data without an attachment. Entity visibility uses
native visibility samples on entity bounds plus per-pixel model/block depth tests;
fully occluded entities are omitted, while exposed body parts remain visible.
Entity checks are conservative: glass or passable blocks can hide an entity
even where the block image shows through them. Views currently support only the
Overworld and do not simulate lighting/darkness. This is bounded geometric
perception, not a pixel-identical Minecraft client view.

`look`, `observe`, and isometric `scan` images share schematic entity models:
players/humanoids, creepers, spiders, common farm animals, wolves/cats, chickens,
and slime/magma cubes. Facing, native height (including babies), sheep wool color,
and supported equipped armor/held items affect the image. First-person responses
include observed appearance metadata alongside visible IDs. Top-down maps retain
compact category markers; admin maps may mark covered entities with pins.
Player bodies are neutral mannequins, not verified skins. Unknown entities use a
generic box; unsupported variants, resource-pack textures, leather dyes, poses,
and animations are not reproduced. Armor and held-item shapes are approximate.
No inventories or item lore are collected by the appearance pipeline.

Run `bun tests/bds/entity-images.ts` against the configured local test stack for
live image/appearance and restricted-observation checks. PNG/JSON evidence goes
to `/tmp/mcp-entity-images`.

`agent inventory` reads the character's slots and visible equipment, including
counts, names, lore, damage and enchantments. It does not grant items. Dedicated
crafting, container transfer, item dropping, and armor management remain outside
the current gameplay surface.

Owner identities are persisted with characters in the world save, independently
of temporary controller leases. `list`, `status`, inventory, observation and
all actions are limited to the authenticated owner's characters. A name or
`agent_id` is a selector, never authorization. Subagents sharing a credential can
create and control separate characters; separate credentials provide isolation.
The default quota is four existing characters per owner (configurable 1–64),
within the global 64-record limit. Keep owner keys stable when rotating tokens.

Restricted callers cannot set spawn, leave, remove, run commands, use remote
cameras, inspect arbitrary blocks, or invoke cross-tool batches/sequences. The
restricted `agent batch` validates every step and cannot change its target or
nest batches. The bridge and pack both enforce gameplay action restrictions;
the pack also enforces persistent ownership and quotas before returning data or
running native actions.

**Releasing control does not despawn a restricted character.** Call
`agent {"action":"release"}` for immediate release of this controller's players. Actions stop and control
is released, but the character remains physically in the world, subject to normal
damage and death, preserving its live inventory and location. After an unclean
connection loss, the application controller may retain its lease until idle cleanup
(default 60 seconds plus up to 5 seconds for a sweep); `CONTROL_IN_USE` is retryable after release. `join` reclaims
a live owned character without moving it. Native `respawn` is allowed only after
death. The restricted caller cannot use suspension/rejoining as teleportation.

After a world/pack restart, ownership still exists, but an absent character returns
`AGENT_RECOVERY_REQUIRED` on `join`. An administrator must recover it with `agent
join` at a safe spawn and release that admin controller before gameplay resumes.
Admin `leave`/`remove` remain available for deliberate shutdown or cleanup. Full
inventory/location recovery across world restarts is not implemented; supported
visible equipment can be saved by an admin `leave` before shutdown as described
above. Restricted characters are exempt from automatic 60-second suspension.

The pack API on port 8059 is a **trusted internal interface**, not an authenticated
agent endpoint. Both Compose configurations keep it unpublished; keep it private
when deploying without Docker too. A gameplay worker must not also have access
to admin credentials, Docker/host administration, or that internal network if the
restriction is intended as an enforced boundary.

Run `bun test tests/agent-access.test.ts tests/agent-controller.test.ts` for
permission checks. For real Minecraft, configure the disposable stack with test
credentials `team` / `access-team-token` (quota 2, spawn 24.5,-60,20.5) and
`other` / `access-other-token` (quota 2, spawn 28.5,-60,20.5), enable manual mode,
and run `bun tests/bds/agent-access.ts`. It sets up and removes a small fixture,
checks gameplay and blocked bypasses, and saves JSON/images under
`/tmp/mcp-agent-access`. These are test-only credentials, never production secrets. Set
`MCP_ACCESS_RESTART_TEST=1` to also restart the local bridge and BDS, preserve the
world save, and verify owner isolation and admin recovery after restart. This
leaves the disposable BDS container configured to preserve its world on restart.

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

The full `/mcp` endpoint registers 20 tools; `/mcp/agent` registers `agent`, `observe`, and gameplay-only `jobs`. There is no legacy alias mode.

### Core Tools

- `agent` - Named simulated players: create, list, join, rename, appearance, status, inventory inspection, navigation, movement, turn, jump, equip, mine, place, interact, use, attack, stop, respawn and gameplay batch; admin-only leave/remove and spawn overrides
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
- `batch` - Execute multiple raw commands with native scheduling, loading assistance, and failure summaries.
- `jobs` - Stream large ordered operation sets with progress, bounded buffers, cancellation, and reconnectable receipts.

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

Run `bun tests/bds/mcp-modern.ts` against the disposable stack for modern SDK, idle recovery, control handoff, cancellation, and bridge-restart acceptance checks.

### Streaming large jobs from code

Use `MinecraftClient.jobs` when a script generates thousands of operations. The
`jobs` tool exposes `capabilities`, `create`, `append`, `seal`, `status`, `results`,
and `cancel`. Jobs live in the behavior pack independently of MCP requests and
controller connections. Acceptance is distinct from completion.

```ts
import { MinecraftClient } from "./src/client/minecraft-client.js";
import type { JobOperation } from "./src/client/jobs.js";

const client = new MinecraftClient({
  url: process.env.MCP_URL!, // /mcp or /mcp/agent
  token: process.env.MCP_BRIDGE_TOKEN!,
});
await client.connect();
try {
  // Create/join Builder through the agent tool first. The job acquires its
  // idle character exclusively; ordinary actions resume after the job ends.
  const job = await client.jobs.create({ kind: "agent", agent: "Builder" });
  console.log(job.key); // Save job_id + generation for reconnect/resume.
  function* steps(): Generator<JobOperation> {
    for (let i = 0; i < 10000; i++)
      yield {
        type: "agent",
        input: { action: "move", forward: 1, duration_ms: 50 },
      };
  }
  await job.write(steps(), { batchSize: 64, maxBufferedBatches: 4 });
  await job.seal();
  console.log(await job.wait()); // Inspect state, failed, skipped, failures.
} finally {
  await client.close();
}
```

Administrative jobs use `kind:"commands"`. Operations can be
`{type:"command",command:"..."}`, `{type:"set",position:{x,y,z},block:"stone"}`,
or `{type:"fill",from:{x,y,z},to:{x,y,z},block:"stone"}`. Typed block writes accept
`states`; fills are limited to 4,096 blocks per operation. The optional
`coalesceSets()` client generator compresses consecutive identical X-adjacent
sets into fills. Use it only where intermediate block updates do not matter.
Restricted credentials can submit only physical gameplay operations; jobs do not
bypass reach, inventory, movement, mining time, or character ownership.

The client accepts synchronous or asynchronous operation generators, uses one
ordered upload stream, and waits for buffer capacity. It retries identical
uploads after transport failures. Do not invoke multiple writers on one job.
Independent jobs may progress concurrently; character jobs claim one character
for their lifetime. Close/disconnect does **not** cancel a job: use `job.cancel()`.
An unsealed job with no requests for two minutes is cancelled automatically.

Limits: 100,000 operations/job, 1,024 operations/append, 4,096 buffered operations
and 1 MiB conservative encoded size/job, eight active jobs globally, 64 retained
jobs. A round-robin scheduler executes at most 64 operations or three milliseconds
per tick. The bridge also bounds pending transport work to 512 tasks / 8 MiB,
with a 2 MiB maximum task. One expensive Minecraft command cannot be preempted; use small typed
fills for predictable workloads. Polling, character lease heartbeats, and other
jobs continue between ticks. Native gameplay advances at its normal tick rate.

`results` returns a rolling 128-operation window with an `after` cursor and
`truncated` flag. Summaries retain exact tallies and the first 50 failures. Append
receipts retain 128 sequence/hash pairs; older append numbers are rejected,
never replayed. Terminal jobs remain queryable for ten minutes. Creation IDs
combine the `server_time` from `capabilities` with a UUID, preventing an expired
job ID from being reused. The TypeScript helper manages these details.

Jobs and receipts survive **bridge restarts**, but are not persisted across a
world/script restart. Save both fields of `job.key` and use
`client.jobs.resume(key)` after reconnecting. Continue the same operation plan
from `job.summary.accepted` (counted after any compression); do not upload already accepted operations as new
sequence numbers. A generation mismatch or missing job means the outcome is unknown; inspect the world rather than starting the
mutations again. No exactly-once guarantee is claimed across world crashes.

Native jobs incrementally load bounded regions for typed edits and absolute
`setblock`, `fill`, `clone`, and `summon` commands. A single operation may span at
most 64 chunks. Relative coordinates, nested `execute`, and structure commands
need caller-managed chunk loading. Areas acquired by a job are released when it
ends. Existing `batch` and internal command-building batches use the same native
scheduler while retaining their public limits and loading guards.

Job steps use bounded job receipts instead of consuming the ordinary character
request-ID history. The existing 64-step `agent batch` also shares its parent
receipt rather than consuming one history entry per child step. Ordinary standalone actions retain their existing retry
history bounds; use jobs for sustained streams.

Run `bun tests/bds/jobs.ts` against the local test stack for 1k/10k/50k command
benchmarks, non-idempotent retry and bridge-restart checks, cancellation, remote
block readback, restricted access, and 4,200 physical character steps. Results
are written to `/tmp/jobs-live-results.json`.
