# Stateless MCP architecture

Implemented protocol target: **2026-07-28**, TypeScript SDK **2.1**. This is a
breaking upgrade. The server rejects initialization-based clients; there is no
legacy transport or alias endpoint.

## Design

```mermaid
flowchart LR
    C[Modern MCP client] --> G[Host, Origin, bearer authentication]
    G --> R[Per-request MCP server]
    R --> T[Role-specific shared tools]
    T --> A[Application controllers and control leases]
    T --> B[Shared pack queue]
    A --> B
    B --> J[Pack-resident jobs and bounded tick scheduler]
    J --> W[Bedrock world and persistent named players]
    B --> W
```

- `/mcp`, `/mcp/agent` and [`/mcp/player`](player-mode.md) are POST endpoints, with separate credentials and
  tool catalogs. Credentials and authorization are checked on every request.
- SDK `createMcpHandler` creates a fresh server per request. The SDK owns metadata
  validation, discovery, version errors, JSON/SSE response framing and cancellation.
  No initialization handshake, session map, session header, GET stream, session
  DELETE, or transport idle reaper remains.
- Client identity/capabilities/protocol version travel in each request's metadata.
  `server/discover` is available; a tools request can also be the first request.
- Tools and the behavior-pack queue remain shared. World entities and ownership
  belong to the world save, never to a transport instance. This remains a
  single-world, single-bridge deployment; stateless HTTP alone does not make
  the application horizontally scalable.

## Application control

`X-MCP-Controller-Id` selects a controller within the authenticated principal and
endpoint role. Use a distinct stable identifier (1–64 letters/digits/underscore/
hyphen) for each worker. If omitted, clients sharing the same credential share
its `default` controller. It is a selector, not a credential. Separate credentials
are necessary for isolation; workers with the same credential can intentionally
share a controller. `X-MCP-Agent-Id` still selects an administrator-configured
profile; it grants no authority and cannot change while a controller is active.

Each controller has an opaque internal lease owner. HTTP requests increment its
active response count until response finish/close, not merely SDK dispatch.
After `MCP_CONTROLLER_IDLE_MS` without requests (default 60 seconds, sweep every
5 seconds), the controller releases its gameplay leases and is removed. A later
request creates a fresh application context and succeeds without reconnecting MCP.
An active response prevents idle cleanup. Use `agent {"action":"release"}` to
stop and release all players controlled by this controller immediately. No player
record is deleted. Long pauses can release control; reclaim a live character with
`join`. Restricted characters remain in the world; admin characters retain the
existing automatic suspension behavior after release unless bound through Player Mode.
Player Mode uses its own `release` tool and ignores `X-MCP-Agent-Id`.

Limits are explicit: `MCP_MAX_CONTROLLERS=32`, `MCP_MAX_IN_FLIGHT=128`, bounded
request bodies (SDK default 4 MiB), and `MCP_SSE_KEEP_ALIVE_MS=15000`. Overload
returns 503 with Retry-After. Controller cleanup never returns a stale-session 404. Defaults and environment values are validated at startup.

## Cancellation and retries

HTTP cancellation propagates through the SDK into each tool's async context.
Undelivered pack tasks are removed; later tasks in a multi-step tool are rejected.
For an agent action already delivered, cancellation addresses its request ID and
cancels only that running/queued action, including its batch, best effort. Other
queued actions remain intact. An atomic world mutation already executed cannot
be undone by a disconnect. No automatic mutation replay is added. Preserve agent
`request_id` and inspect `status` if the result is uncertain.

SDK SSE comments keep request streams active through intermediaries. There is
no standalone connection whose loss removes the tool catalog. A server restart
can interrupt a call; a subsequent request requires no prior transport state.
Application leases may remain owned by the old process until the pack's watchdog
expires. No vendor host reconnection behavior is assumed.

## Bulk execution

The `jobs` tool streams validated operations into a pack-resident queue. It is
available on `/mcp` and `/mcp/agent`. Restricted agent credentials can submit only native
character gameplay. Administrative jobs also support commands and typed block
writes. Both bridge and pack enforce the execution boundary.

A job belongs to an authenticated principal and role, independently of an HTTP
controller. Character jobs acquire an exclusive native lease and renew it in the
pack. Controller expiry, explicit controller release, and bridge restarts do not
cancel accepted jobs. Use `jobs cancel` to stop a job. An unsealed job expires
after two minutes with no buffered or executing operations, even when polled.
Each restricted principal can use four of the eight global slots.
World/script restarts discard jobs and change the generation,
so old handles report an unknown outcome instead of replaying world mutations.

Uploads carry monotonic sequence numbers and content hashes. Retained receipts
make identical retries safe; forgotten sequence numbers are rejected. Timestamped
job IDs cannot be recreated after retention expiry. Buffer credits bound queued
operations and bytes; the scheduler shares a three-millisecond / 64-operation
budget per tick. Transport admission additionally bounds pending work to 512
tasks / 8 MiB. Results use bounded detail windows, exact outcome counts and a
capped failure summary. See [streaming jobs](jobs.md)
for limits and client usage.

HTTP cancellation of a job-management request does not roll back previously
accepted operations. The synchronous `batch` wrapper explicitly cancels its
native job on termination; long-running scripts should keep a job handle, stream
input, seal it, and poll progress. Character job steps use their job's receipts
rather than accumulating standalone character action IDs.

## Clients and deployment

- `src/client/minecraft-client.ts` is the official SDK v2 client, explicitly pinned
  to the modern protocol (v2's default client mode is still legacy).
- `bun tools/mcp-client.ts` lists tools; append a tool name and JSON to invoke it.
  Set `MCP_URL`, `MCP_BRIDGE_TOKEN`, optionally `MCP_CONTROLLER_ID`.
- The repository integration client and local-world scripts use modern metadata
  and explicit release, without session headers or DELETE.
- Third-party hosts such as agy must themselves support 2026-07-28. Changing a URL
  or headers cannot upgrade a vendor's protocol implementation. This repository
  cannot patch those binaries; a legacy-only host receives a version diagnostic.
- Keep Host and Origin validation ahead of routing. Allow intended IPs and DNS
  names explicitly, e.g. `MCP_ALLOWED_HOSTS=192.168.1.*,minecraft-bedrock.localdomain`.
  Native clients need no Origin. Browser origins default to http/https for allowed
  hosts; set `MCP_ALLOWED_ORIGINS` for an explicit override. Do not infer trust from
  a DNS resolution or an incoming Host header.
- VMware helpers use an explicit allowlist when supplied, otherwise the SSH
  target's /24 or hostname. They propagate lifecycle settings and agent settings.
  Compose reads these settings from `.env`; the test stack exposes overrides.

## Validation plan

1. Verify discovery, direct tool calls, wire metadata/version rejection and SDK v2.
2. Verify idle cleanup followed by calls from the same client, concurrent controller
   isolation, capacity admission and release.
3. Verify Host/Origin/auth checks and all three tool catalogs on every request.
4. Verify cancellation of undelivered tasks and individual native actions.
5. Run all checks and real BDS gameplay/access tests, including idle recovery,
   identity/inventory retention, controller handoff and bridge restart.

References: [MCP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http),
[versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
[SDK HTTP architecture](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.html).

## Verified outcome

- 347 automated tests pass, including official SDK v2 interoperability, metadata
  validation, idle recovery, controller isolation/admission/release, cancellation
  and late-response cleanup.
- 28 real-BDS checks pass: 5 modern-protocol checks, 7 restricted-access checks,
  and 16 gameplay checks. The same SDK client survived a 67-second idle period
  and a bridge restart; entity ID and inventory were retained.
- Typechecks, lint, formatting, bridge build, pack build, frozen dependency
  installation and VMware script syntax checks pass.
- The disposable local stack was updated. Production deployment and upgrades to
  third-party MCP host binaries are separate rollout steps.

### Controller and goal lifetimes

A goal can have up to 64 simultaneous waiters. Additional waits return
`GOAL_WAITER_CAPACITY`. Zero-duration waits read the current state directly.
Timeout, abort, pause and terminal transitions remove subscriptions. A start
request ID stays bound to its goal until the retained record expires.

Every three seconds the bridge renews owned characters independently, with
up to 32 renewals in flight and oldest attempts first. A delayed response
only affects the lease that submitted it. An ownership rejection or a
confirmed job transfer retires that lease. An ambiguous response leaves
reconciliation to the next renewal and the native watchdog.
