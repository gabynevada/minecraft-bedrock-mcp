# Blood bridge (experiment)

A small version of the MCP bridge in [Blood](https://github.com/anomalyco/blood), a
pre-alpha language. It works with the unmodified behavior pack and with MCP
2026-07-28 clients. Do not deploy it: Blood's ownership checker has known gaps, and
its APIs change without backward compatibility.

```sh
blood test
blood build -o bridge
MCP_BRIDGE_TOKEN=... ./bridge --port=8059 --mcp-port=8060
```

`package.blood` pins Blood 0.0.20. The build needs Clang 16 or newer.

## What it does

| Tool              | Supported                                       | Missing                                    |
| ----------------- | ----------------------------------------------- | ------------------------------------------ |
| `execute_command` | All commands                                    |                                            |
| `world`           | Every action except `sequence`                  | Player names, connection time (see limits) |
| `effects`         | `add`, `list`, `remove`, `clear`                |                                            |
| `sounds`          | `play_player`, `play_world`                     |                                            |
| `blocks`          | `set_block`, `fill_area`, `get_top_solid_block` | `sequence`                                 |
| `block_query`     | `get`, `get_many`, `find`                       | `read`                                     |

It also has bearer authentication, Host and Origin checks, held polls, and a clean
shutdown on SIGINT and SIGTERM. The TypeScript bridge has 23 tools, resources, jobs,
agents and per-player access, none of which exist here.

- `hub.blood`: the queue between tool calls and the pack.
- `pack.blood`: the HTTP API that the pack polls.
- `mcp.blood`: the MCP endpoint.
- `tools.blood`: tool dispatch, shared helpers, `execute_command` and `block_query`.
- `world.blood`, `effects.blood`, `sounds.blood`, `blocks.blood`: one tool each.
- `fields.blood`: strict argument checks, JSON objects and JavaScript number text.
- `hints.blood`: the advice added to failure messages.

## Parity with the TypeScript bridge

```sh
bun install --frozen-lockfile # at the repo root
blood build -o bridge && bun parity/tools.ts
```

The script sends the same calls to both bridges, each with its own simulated pack. It
compares the tasks, the results and the advertised schemas, and takes under 30 seconds.
Accepted differences are listed in the script with their reasons.

## Measurements

Taken on 2026-12-23 on Apple Silicon against the native TypeScript bridge. That
bridge does much more, so size, memory and startup are not a like-for-like
comparison of the languages.

|                                   | Blood      | TypeScript |
| --------------------------------- | ---------- | ---------- |
| Executable                        | 845 KB     | 71 MB      |
| Startup                           | 3 ms       | 30 ms      |
| Memory after load                 | 5 MB       | 64 MB      |
| `server/discover`, one client     | 0.04 ms    | 0.11 ms    |
| One block read, simulated pack    | 1.4–2.8 ms | 1.3–1.7 ms |
| One block read, Bedrock 1.26.71.1 | 200 ms     | 102 ms     |

Real reads are slower because the TypeScript bridge returns the next read in its reply
to the previous result (`readDispatch`), which saves a round trip through the game.

## Known limits

- Each waiting tool call holds one of eight threads.
- `world` reports no players and a null connection time: `hub.blood` keeps neither yet.
- `blocks` always probes whether chunks are loaded and always sends placement modes,
  without checking that an older pack supports them.
- A ticking area whose removal fails stays in the world. TypeScript retries on shutdown.
- A task that times out before the pack polls stays queued and can still run later.
- Results over 32 KB are sent inline, because there are no resources to hold them.
- It uses the pack's older protocol, without negotiated revisions or result receipts.
