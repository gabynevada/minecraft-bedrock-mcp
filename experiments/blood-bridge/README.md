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

|                                   | Blood  | TypeScript |
| --------------------------------- | ------ | ---------- |
| Executable                        | 0.9 MB | 71 MB      |
| Startup                           | 3 ms   | 30 ms      |
| Memory after the run below        | 10 MB  | 52 MB      |
| One block read, Bedrock 1.26.71.1 | 101 ms | 104 ms     |
| Eight block reads at once         | 99 ms  | 101 ms     |
| One command                       | 202 ms | 200 ms     |

The game's 50 ms ticks set the last three rows, not the language. Repeat them with:

```sh
bun run build                        # from the repository root
blood build -o /tmp/blood-bridge     # from this directory
parity/real.sh parity/reads.ts blood=/tmp/blood-bridge ts=../../dist/bedrock-mcp
```

## The first-person view

`look` casts the same rays as the TypeScript bridge and draws them pixel for pixel the
same, except that it does not draw mobs or players yet. Drawing and encoding take
3.6–5.7 ms, against 8.6–13.6 ms for the TypeScript code under Bun
(`parity/first-person.ts`). `parity/look-real.ts` compares pictures of a real world.

## Known limits

- `look` does not draw mobs or players, and has no managed-player selectors.
- At most 32 tool calls wait for the game at once. Another 256 may queue.
- Jobs, agent events and bulk writes are not implemented.
- `blocks` always probes whether chunks are loaded and always sends placement modes,
  without checking that an older pack supports them.
- A ticking area whose removal fails stays in the world. TypeScript retries on shutdown.
- Results over 32 KB are sent inline, because there are no resources to hold them.
