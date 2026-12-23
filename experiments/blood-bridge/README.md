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
- It uses the pack's older protocol, without negotiated revisions or result receipts.
