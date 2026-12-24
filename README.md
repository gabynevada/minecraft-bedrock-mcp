# Bedrock MCP Bridge

**In-world MCP automation for Minecraft Bedrock.**

Connect AI to your world through an HTTP-polling behavior pack, with no WebSocket
`/connect` step. Build structures, inspect terrain,
manage players, and run named characters with bounded gameplay goals.

```text
MCP client → Bun bridge → HTTP polling → Bedrock behavior pack
```

The supported, tested deployment uses **Bedrock Dedicated Server (BDS)** with
cheats and the **Beta APIs** experiment enabled. The current pack uses experimental
`server`, `server-net`, and `server-gametest` APIs. It was tested on BDS 1.26.70.3.
Education Edition compatibility is unverified. There is no `/connect` step.

## Quick start (persistent world)

Install **Docker with Compose**, Git, Bash, `zip`, `unzip`, and OpenSSL.
On Windows, use WSL2 with Docker integration. BDS runs as Linux amd64; ARM
hosts need container emulation. The quick start uses the checked-in compiled
pack and builds the bridge in Docker; no host Node.js or Bun is required.

```sh
git clone https://github.com/gabynevada/minecraft-bedrock-mcp.git
cd minecraft-bedrock-mcp
# Read the Minecraft EULA before accepting it:
# https://www.minecraft.net/eula
bash scripts/setup.sh --accept-eula
docker compose -f compose.quickstart.yml up -d --build
```

Setup creates a private `.env` with a random token and packages a flat world with
Beta APIs and the behavior pack enabled. World data persists in `.local/data`
across restarts. Setup refuses to overwrite an existing `.env`; see
[deployment](docs/deployment.md) for configuration, existing worlds, backups,
and upgrades. Docker downloads BDS on first start; no game binary is included.

Join the server from Minecraft using your host's address and port `19132`.
MCP is available on this machine at `http://localhost:8060/mcp`. After the
server finishes starting, check a real round trip through the behavior pack:

```sh
docker compose -f compose.quickstart.yml exec -T bridge \
  bedrock-mcp call world '{"action":"get_time"}'
```

The container already has its token. Other MCP clients must receive `MCP_BRIDGE_TOKEN`
from that file through their own environment; keep the token private.

For a disposable developer demo, use the
[local-test-world runbook](.agents/skills/local-test-world/SKILL.md). That test
stack resets its world and uses different configuration from the persistent setup.

## Connect an MCP client

This bridge requires **MCP 2026-07-28**. Use a compatible host and the repository's
`.mcp.json`, or copy `.codex/config.example.toml` to the gitignored
`.codex/config.toml` and set its URL. The client environment must contain
`MCP_BRIDGE_TOKEN` matching the bridge. For the persistent quick start, list tools
using the included container client:

```sh
docker compose -f compose.quickstart.yml exec -T bridge bedrock-mcp call
```

The default URL is `http://localhost:8060/mcp`; set `MCP_URL` for another bridge.
Remote connections also need the server's `MCP_ALLOWED_HOSTS` to permit the Host
header. Give each worker a distinct stable `X-MCP-Controller-Id` header to keep
its controller ownership separate. See [transport configuration and migration](docs/mcp-modern-architecture.md).

## Capabilities

The administrative `/mcp` endpoint exposes 23 tools for blocks, shapes, schematics,
terrain surveys, rendered views, players, world state, commands, and characters.
The optional `/mcp/agent` endpoint uses separate owner credentials and exposes
four tools: `agent`, `agent_goal`, `observe`, and gameplay-only `jobs`.
[Player Mode](docs/player-mode.md) on `/mcp/player` binds a credential to one
survival character with first-person observations and physical controls.

- [Tool reference](docs/tools.md): inputs, terrain workflows, command execution,
  migration examples, and bounded results with retrievable resources.
- See [Named characters](docs/agents.md) for setup, ownership and permissions.
- [Managed Agents](docs/agent-goals.md) carry out delegated goals such as
  following, farming or protecting a player. They can also use the
  [standalone controller](docs/controller.md).
- [Embodied Agents](docs/embodied-agents.md) play autonomously through Player Mode.
  Call `embodied_agent` on the admin endpoint with
  `{"action":"create","name":"Pip","mode":"role","intent":"Stay with Kai and Sam.","players":["Kai","Sam"],"max_model_calls":4}`
  to start an ongoing role. Omit `mode` for a task that can finish early.
  The bridge needs manual agent mode, a safe spawn
  and a private TypeSafe key. The standalone CLI is also available.
  [Record a local Bedrock test](docs/embodied-agents.md#record-a-test)
  with `bun run test:record` to get annotated MP4s and event logs.
- [Streaming jobs](docs/jobs.md): ordered operations, progress, cancellation, and
  reconnecting after bridge restarts.

`batch` schedules raw commands, `sequence` chains validated tool calls, and `jobs`
streams larger workloads with receipts and progress. The [architecture guide](docs/architecture.md)
explains these boundaries.

## Development

Install Bun 1.5.0+, then run `bun install --frozen-lockfile`
and `bun run pack:build`.

```sh
bun run dev               # Run the bridge from TypeScript
bun run typecheck
bun run typecheck:tests
bun run lint
bun run format:check
bun run test
bun run build
```

Shared instructions are in [AGENTS.md](AGENTS.md); shared skills are in
[.agents/skills](.agents/skills/). Rebuild and commit `behavior-pack/scripts/`
when changing pack source. CI checks that compiled output matches.

See [development conventions](docs/development.md), [integration testing](docs/INTEGRATION-TESTING.md),
and the [documentation index](docs/README.md). Unit and fake-world tests verify
bridge logic; real BDS tests verify Minecraft behavior.

### The bridge in Blood

[`blood/`](blood/README.md) holds the same bridge in [Blood](https://github.com/anomalyco/blood),
a pre-alpha language. It uses the same behavior pack, starts faster and needs less memory. It is an
experiment: releases and images contain only the TypeScript bridge, and Blood's TLS is unaudited.
Both are kept in step by comparisons that send the same calls to each:

```sh
scripts/install-blood.sh  # the pinned version, needs Clang 16 or newer
bun run blood:check
bun run blood:build
bun run blood:parity
```

## License and attribution

[MIT](LICENSE).

Initially based on [Mming-Lab/minecraft-bedrock-education-mcp](https://github.com/Mming-Lab/minecraft-bedrock-education-mcp),
licensed under MIT. Independently developed and maintained by
[Elvis Nieves Miranda](https://github.com/gabynevada).

Redistributions, including Docker images and release archives, must retain the
copyright notices and full MIT license text in [LICENSE](LICENSE).

## Contributing and support

Read [CONTRIBUTING.md](CONTRIBUTING.md) to report bugs or submit changes,
[SECURITY.md](SECURITY.md) for private vulnerability reporting, and
[release instructions](docs/releases.md) for packaging and upgrade notes.
This project is experimental and maintained on a best-effort basis.

Not an official Minecraft product. Not approved by or associated with Mojang
or Microsoft. Minecraft is a trademark of Mojang/Microsoft.
