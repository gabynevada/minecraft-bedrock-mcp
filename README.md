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

### Core Tools

- `player` - Player management (location, items, abilities)
- `blocks` - Block operations (place, remove, fill)
- `world` - World control (time, weather, game rules)
- `camera` - Move a player's camera for cinematics (viewpoint, fade) — shows the human, not the agent
- `system` - Scoreboard and UI display
- `minecraft_wiki` - Wiki search
- `sequence` - Multi-tool chaining execution
- `scan` - Non-destructive area readback that the model can _see_: heightmap and structure scans return PNG renders (top-down map, 3D isometric, floor-plan cutaways, facade elevations) with real block colors and players/mobs marked, plus column/probe readback with full block states
  Structure scans default to images plus sample counts, coordinates, and bounds warnings. Add `analysis:true` for heuristic window/door/hole estimates, `ascii:true` for an ASCII cross-section, or `detail:true` for the cross-section and floor plans. `image:false` suppresses structure images without enabling other output; use `image:false,ascii:true` for text maps. Views and `cut_y` cutaways remain available without analysis.
- `look` - First-person view: what a player standing somewhere would see (from a player's eyes or any point; sees through glass, marks visible mobs)
- `effects` - Apply/query/remove status effects on a player
- `entities` - Query/filter/remove/tag entities (mobs, items, projectiles)
- `block_query` - Read the real block type + permutation state at a coordinate, or find a block type in a box
- `sounds` - Play a sound to a player or at a world location
- `persistent_data` - Read/write key-value data that persists in the world save

### Building Tools (10 types)

- `build_cube` - Cube (hollow/filled)
- `build_sphere` - Sphere
- `build_cylinder` - Cylinder
- `build_line` - Line
- `build_torus` - Torus (donut)
- `build_helix` - Helix (spiral)
- `build_ellipsoid` - Ellipsoid
- `build_paraboloid` - Paraboloid
- `build_hyperboloid` - Hyperboloid
- `build_bezier` - Bezier curve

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
