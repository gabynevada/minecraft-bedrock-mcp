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

| Tool              | Supported         |
| ----------------- | ----------------- |
| `execute_command` | All commands      |
| `world`           | `get_time`        |
| `block_query`     | `get` (one block) |

It also has bearer authentication, Host and Origin checks, held polls, and a clean
shutdown on SIGINT and SIGTERM. The TypeScript bridge has 23 tools, resources, jobs,
agents and per-player access, none of which exist here.

- `hub.blood`: the queue between tool calls and the pack.
- `pack.blood`: the HTTP API that the pack polls.
- `mcp.blood`: the MCP endpoint.
- `tools.blood`: the three tools.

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

## Known limits

- At most 32 tool calls wait for the game at once. Another 256 may queue.
- Jobs, agent events and bulk writes are not implemented.
