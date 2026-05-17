# Minecraft Bedrock MCP Server

A TypeScript-based MCP server for controlling Minecraft Bedrock Edition and Education Edition.

## Features

- **Core Tools**: Player, Agent, Blocks, World, Camera, System control
- **Advanced Building**: 12 types of 3D shape tools (cube, sphere, helix, torus, bezier curves, etc.)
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
bun start
```

### 2. Minecraft Connection

This server uses a **behavior pack** as its Minecraft transport — there is no
`/connect` step. Install the included behavior pack into your world (cheats
enabled) and run the bridge so the pack can reach it. The pack polls the bridge
over HTTP; see `.mcp.json` and the deployment docs for the containerized setup.

### 3. AI Assistant Setup

Add to your MCP client configuration (e.g., Claude Desktop):

```json
{
  "mcpServers": {
    "minecraft-bedrock": {
      "command": "bun",
      "args": ["C:/path/to/minecraft-bedrock-education-mcp/dist/server-pack.js"]
    }
  }
}
```

**Claude Desktop**: `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
For other MCP clients, refer to their respective documentation.

## Available Tools

### Core Tools

- `player` - Player management (location, items, abilities)
- `agent` - Agent control (movement, rotation, inventory)
- `blocks` - Block operations (place, remove, fill)
- `world` - World control (time, weather, game rules)
- `camera` - Camera control (viewpoint, fade, cinematic)
- `system` - Scoreboard and UI display
- `minecraft_wiki` - Wiki search
- `sequence` - Multi-tool chaining execution
- `scan` - Non-destructive area readback (heightmap/column/probe; captures block states)
- `effects` - Apply/query/remove status effects on a player
- `entities` - Query/filter/remove/tag entities (mobs, items, projectiles)
- `block_query` - Read the real block type + permutation state at coordinates
- `sounds` - Play a sound to a player or at a world location
- `persistent_data` - Read/write key-value data that persists in the world save

### Building Tools (12 types)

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
- `build_rotate` - Rotation transform
- `build_transform` - Coordinate transform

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
