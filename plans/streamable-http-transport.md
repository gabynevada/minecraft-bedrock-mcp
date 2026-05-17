# Plan: Migrate the MCP transport to Streamable HTTP (remove stdio)

Status: proposed
Owner: TBD
Related: Option C containerized deployment (PR #1), `src/transport/pack-bridge.ts`, `src/server-pack.ts`

## Goal

Replace the stdio MCP transport with **Streamable HTTP only**, so multiple
agents can drive the **same Minecraft world** concurrently through one shared,
long-lived bridge. stdio is **fully removed** — not kept as a fallback.

Non-goal: per-agent isolation. This is a _collaborative_ shared world; all
agents' commands interleave through the single behavior pack. Isolated sessions
would require separate worlds (separate BDS) and are out of scope.

## Current state (what we're changing)

- `src/server-pack.ts` — `MinecraftMCPServer`:
  - `setupMCPServer()` creates a single `StdioServerTransport` and one
    `McpServer`, `await mcpServer.connect(transport)`.
  - `setupBridge()` starts one `PackBridge` (its own `node:http` server on
    `--port`, default 8059) serving `/api/*` to the behavior pack, and wires
    `onConnect/onDisconnect/onPlayerJoin/onPlayerLeave`.
  - Console logging is gated on `process.stdin.isTTY !== false` — a stdio
    artifact (stdout was the protocol channel; logs had to avoid it).
  - `updateToolsWithBridgeAdapters()` injects the shared bridge adapters into
    the single `this.tools` set.
- `Dockerfile.bridge` — `CMD ["bun","run","src/server-pack.ts","--port=8059"]`.
- `.mcp.json` — active entry is `docker run -i … mcp-bridge:local` (stdio over
  the pipe); `_host_mode` is `bun src/server-pack.ts` (stdio); `_socket_mode`
  is the unrelated socket-be transport (`src/server.ts`).
- SDK `@modelcontextprotocol/sdk@^1.29.0` ships
  `@modelcontextprotocol/sdk/server/streamableHttp.js`
  (`StreamableHTTPServerTransport`) — no dependency change needed.

The pack ↔ bridge wire protocol, `PackBridge` task queue/`pending`
correlation, behavior pack, and all tool implementations are **unchanged** by
this migration.

## Target architecture

```
agent A ─┐
agent B ─┼─ HTTP /mcp (Streamable HTTP, 1 transport/session) ─┐
agent C ─┘                                                    │
                                          one McpServer/session│
                                                    │          │
                                       shared PackBridge singleton
                                          (1 taskQueue, pending by id)
                                                    │
                                   /api/poll  /api/results  (port 8059)
                                                    │
                                        single behavior pack in BDS
                                                    │
                                            one shared world
```

- One **shared `PackBridge`** instance. Every MCP session gets its own
  `McpServer` + `StreamableHTTPServerTransport`, but all tool handlers delegate
  to the **same** shared tool set / bridge adapters. Concurrency funnels into
  the one `taskQueue`, correlated by task `id` (already implemented).
- Bridge is a **persistent service** (compose), not a per-session container.
- The behavior pack still polls `http://bridge:8059/api/*` exactly as today.

## Decisions (locked)

1. **stdio removed entirely.** Delete `StdioServerTransport` usage,
   `_host_mode`, and the `docker run -i` stdio entry. `_socket_mode`
   (socket-be, a different Minecraft transport) is orthogonal — left as-is,
   out of scope.
2. **Two ports, separate concerns.** Keep PackBridge's `node:http` on `:8059`
   for `/api/*` (pack) untouched; add a second listener on `:8060` for `/mcp`
   (agents). Smallest blast radius — PackBridge and the behavior pack (the
   hardened parts) are not modified.
3. **Stateful sessions.** `StreamableHTTPServerTransport` with
   `sessionIdGenerator: randomUUID`; `Map<sessionId, transport>`; `POST /mcp`
   initialize → new session, route by `Mcp-Session-Id`, `GET` = SSE stream,
   `DELETE` = teardown.
4. **One shared tool set + shared bridge.** Tools are stateless wrappers over
   the bridge adapters; register per-session `McpServer` handlers that delegate
   to the shared instances. `onConnect/onDisconnect` update the shared tools
   once (not per session).
5. **Auth is mandatory** (HTTP is networked; stdio's implicit local trust is
   gone). Shared bearer token + DNS-rebinding protection.

## Work breakdown

### Phase 1 — HTTP transport + session manager

- New module `src/transport/mcp-http.ts`: an HTTP listener on `--mcp-port`
  (default 8060) handling `POST/GET/DELETE /mcp`, a `Map<sessionId,
StreamableHTTPServerTransport>`, session create/route/teardown.
- On a new session: construct an `McpServer`, register all tools (delegating to
  the shared tool set/bridge), `connect(transport)`.
- `StreamableHTTPServerTransport` options: `sessionIdGenerator`,
  `enableDnsRebindingProtection: true`, `allowedHosts`, `allowedOrigins`.

### Phase 2 — Rework `MinecraftMCPServer`

- Delete `setupMCPServer()`'s stdio path; remove the
  `@modelcontextprotocol/sdk/server/stdio.js` import.
- Construct `PackBridge` once; build the shared tool set once; start the
  Phase‑1 HTTP listener.
- Replace `process.stdin.isTTY` log gating with normal logging (stdout is no
  longer a protocol channel) — a small logger or plain `console.error` with a
  level env.
- `--port` (pack/`:8059`) and `--mcp-port` (`:8060`) CLI/env.

### Phase 3 — Deployment

- `Dockerfile.bridge`: `EXPOSE 8059 8060`; CMD unchanged (entry now serves
  both). Healthcheck hits `/api/status` (still valid).
- `docker-compose.yml`: add a long-lived `bridge` service — image
  `mcp-bridge:local`, network `minecraft-bedrock_default`,
  `network-alias: bridge`, publish `8060:8060` (and keep `8059` internal for
  the pack). `restart: unless-stopped`. (The pack already targets
  `http://bridge:8059`.)
- `.mcp.json`: replace `mcpServers.minecraft-bedrock` with
  `{ "type": "http", "url": "http://localhost:8060/mcp", "headers": { "Authorization": "Bearer ${MCP_BRIDGE_TOKEN}" } }`.
  Remove `_host_mode`. Keep `_socket_mode`. Update `_switch_instructions`.
- `.env.example`: add `MCP_BRIDGE_TOKEN`. `.env` (gitignored) holds the real
  token; the bridge reads it from env.

### Phase 4 — Security

- Bearer-token middleware on `/mcp` (401 on mismatch) before the transport.
- `allowedHosts`/`allowedOrigins` set to the expected bridge host(s).
- Document that `:8060` should not be exposed beyond the trusted LAN/Docker
  network without TLS termination in front.

### Phase 5 — Tests

- New `tests/mcp-http.test.ts`: two concurrent simulated sessions issuing
  overlapping tool calls → assert (a) task-id correlation, (b) independent MCP
  sessions but a single shared world queue, (c) session init/`DELETE`
  teardown, (d) 401 without/with bad token.
- Existing `tests/pack-bridge.test.ts` stays valid (pack side unchanged).
- Remove any stdio-specific assertions if present.

### Phase 6 — Docs

- README: new connection model (HTTP, multi-agent, token), removal of stdio.
- Update the project memory note (deployment now a persistent HTTP service;
  `.mcp.json` is an `http` entry; no per-session containers).

## Rollout / cutover

1. Implement Phases 1–2 behind the existing image; `bun test` green locally.
2. Rebuild `mcp-bridge:local`; `docker compose up -d` brings up the persistent
   `bridge` service on `minecraft-bedrock_default`.
3. Switch `.mcp.json` to the `http` entry; reconnect MCP; smoke-test
   (`get_time`, a command round-trip).
4. Open a second agent against the same URL; verify concurrent tool calls both
   land in the one world and correlate correctly.
5. Delete the now-dead stdio paths/entries in the same PR.

Verification gates: `bun run format:check`, `bun test`, live `connected:true`,
two-agent concurrent round-trip.

## Risks & mitigations

- **Shared failure domain** — `PackBridge.markDisconnected` rejects _all_
  agents' pending tasks on a pack blip. Mitigation: the self-healing pack
  `tick()` reconnects in ~150 ms; document the behavior; consider per-task
  retry later (out of scope).
- **Throughput** — one ~150 ms poll loop, ≤20 tasks/poll, `cmdTimeoutMs` 10 s.
  Many agents → queue pressure/timeouts. Mitigation: document limits; tune
  poll interval / batch size if needed (separate change).
- **Security exposure** — `:8060` is networked. Mitigation: mandatory token +
  DNS-rebinding protection; keep the port on the trusted network only.
- **Session leaks** — abandoned sessions retain transports. Mitigation: idle
  timeout / cleanup on transport `close`; cap concurrent sessions.
- **Lost local trust** — anything that could reach `:8060` can drive the world.
  Mitigation: token is required, not optional; document.

## Out of scope

- Per-agent isolation / multiple worlds.
- socket-be (`_socket_mode`) changes.
- Behavior pack / wire protocol / tool logic changes.
- TLS (assume a trusted network or front proxy).
