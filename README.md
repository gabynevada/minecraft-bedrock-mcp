# Minecraft Bedrock MCP

Control a Minecraft Bedrock world through MCP: build structures, inspect terrain,
manage players, and run named characters with bounded gameplay goals.

```text
MCP client → Bun bridge → HTTP polling → Bedrock behavior pack
```

The supported, tested deployment uses **Bedrock Dedicated Server (BDS)** with
cheats and the **Beta APIs** experiment enabled. The current pack uses experimental
`server`, `server-net`, and `server-gametest` APIs; it was tested on BDS 1.26.52.3.
Education Edition compatibility is unverified. There is no `/connect` step.

## Quick start

Install **Bun 1.4 or newer**, Node.js/npm for compiling the behavior pack, and
Docker with Compose for the local server. BDS runs as Linux amd64; ARM hosts need
container emulation.

```sh
bun install --frozen-lockfile
bun run pack:build
bun run build
```

For a first run in a disposable world, use the checked-in test stack. It prepares
a flat world, activates the pack, and builds a small scene:

```sh
.agents/skills/local-test-world/scripts/bds.sh up --scene
```

This exposes MCP at `http://localhost:8060/mcp` with the disposable test token
`e2e-token` (or your exported `MCP_BRIDGE_TOKEN`). Its offline world resets on BDS
restart. See the [local-test-world runbook](.agents/skills/local-test-world/SKILL.md)
for checks and teardown:

```sh
.agents/skills/local-test-world/scripts/bds.sh down
```

For a persistent world, copy `.env.example` to `.env`, set `BDS_DATA_DIR` and a
strong `MCP_BRIDGE_TOKEN`, and follow [persistent deployment](docs/deployment.md).
The pack API on port 8059 is an unauthenticated internal interface; keep it on the
private container network. MCP clients use the authenticated port 8060.

## Connect an MCP client

This bridge requires **MCP 2026-07-28**. Use a compatible host and the repository's
`.mcp.json`, or copy `.codex/config.example.toml` to the gitignored
`.codex/config.toml` and set its URL. The client environment must contain
`MCP_BRIDGE_TOKEN` matching the bridge. The included client can check connectivity:

```sh
# For the disposable stack; use your configured token for a persistent server.
MCP_BRIDGE_TOKEN=e2e-token bun tools/mcp-client.ts
```

The default URL is `http://localhost:8060/mcp`; set `MCP_URL` for another bridge.
Remote connections also need the server's `MCP_ALLOWED_HOSTS` to permit the Host
header. Give each worker a distinct stable `X-MCP-Controller-Id` header to keep
its controller ownership separate. See [transport configuration and migration](docs/mcp-modern-architecture.md).

## Capabilities

The administrative `/mcp` endpoint exposes 22 tools for blocks, shapes, schematics,
terrain surveys, rendered views, players, world state, commands, and characters.
The optional `/mcp/agent` endpoint uses separate owner credentials and exposes
four tools: `agent`, `agent_goal`, `observe`, and gameplay-only `jobs`.

- [Tool reference](docs/tools.md): inputs, terrain workflows, command execution,
  migration examples, and bounded results with retrievable resources.
- [Named characters](docs/agents.md): setup, ownership, permissions, and gameplay.
- [Character goals](docs/agent-goals.md): follow, farm, retreat, protect, and hunt.
- [Streaming jobs](docs/jobs.md): ordered operations, progress, cancellation, and
  reconnecting after bridge restarts.
- [Standalone controller](docs/controller.md): optional Jev decision loop.

`batch` schedules raw commands, `sequence` chains validated tool calls, and `jobs`
streams larger workloads with receipts and progress. The [architecture guide](docs/architecture.md)
explains these boundaries.

## Development

```sh
bun run dev               # Run the bridge from TypeScript
bun run typecheck
bun run typecheck:tests
bun run lint
bun run format:check
bun test
bun run build
```

Shared instructions are in [AGENTS.md](AGENTS.md); shared skills are in
[.agents/skills](.agents/skills/). Rebuild and commit `behavior-pack/scripts/`
when changing pack source. CI checks that compiled output matches.

See [development conventions](docs/development.md), [integration testing](docs/INTEGRATION-TESTING.md),
and the [documentation index](docs/README.md). Unit and fake-world tests verify
bridge logic; real BDS tests verify Minecraft behavior.

## License

[MIT](LICENSE).
