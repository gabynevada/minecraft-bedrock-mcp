# Standalone controller for Managed Agents

[Project overview](../README.md) · [Documentation index](README.md)

For first-person play through `/mcp/player`, see [Embodied Agents](embodied-agents.md).

For embedding or CLI experiments, a separate TypeSafe Jev process can choose
short actions through `/mcp/agent`. Minecraft executes and verifies them. In this
standalone mode the key stays in that process; existing tools work without Jev. The controller supports bounded goals to approach a visible entity, harvest
and replant one mature wheat plant within reach, or retreat from visible threats.
It returns when the goal is reached or more planning is needed. It does not
generate builds, plan routes around obstacles, or control movement every tick.

Create the named character using `agent`, then release the planner's controller
with `agent {"action":"release"}` before handing control to this process. Release
affects every character owned by that MCP controller, so use a dedicated connection.
Use the same restricted principal credential to reclaim the character afterward.

Supply `TYPESAFE_API_KEY` and `MCP_AGENT_TOKEN` through your secret environment.
Jev defaults to `jev-1.14.0`. Set `TYPESAFE_MODEL` to override it.
Optionally set `MCP_CONTROLLER_URL` (default `http://localhost:8060/mcp/agent`).
Pass an explicit goal:

```sh
bun run controller Farmer '{"type":"farm","position":{"x":26,"y":-60,"z":20}}'
bun run controller Scout '{"type":"follow","entity_id":"<visible-id>","distance":3}'
bun run controller Scout '{"type":"retreat","entity_types":["husk","zombie"],"distance":6}'
```

The optional TypeScript API is `ReactiveController` in `src/controller/controller.ts`,
with `McpCharacterTransport` and `JevDecisionProvider`. Each transport owns its own
MCP connection and one character. Call `connect()`, `run(goal, options)`, then
`close()` in a finally block. `run` returns a structured outcome (`completed`,
`needs_plan`, `cancelled`, or `limit`), reason, action/decision counts and token usage.
It defaults to 64 actions / 60 seconds; options can set an AbortSignal and bounded
limits. SIGINT/SIGTERM stop the CLI. API errors, low confidence, stale state,
unknown results and repeated action failures return control to the planner.

Geometry, crop eligibility and planting completion remain deterministic. Missing
maturity never authorizes harvesting. Jev selects only generated eligible actions;
confidence alone cannot bypass preconditions. State is reobserved after every
action. Follow/retreat goal distances use character positions, rather than the
observation's eye-to-entity distance. Short movement steps reject fluid, hazardous, partial or unknown floors;
stair/obstacle navigation should be delegated back to the planner.

`agent` gameplay actions accept an optional `guard` from fast observation:
`{generation,agent_id,tick,max_age_ticks,blocks?,safe_move?}`. Maximum age is 40
ticks; optional block type/state conditions are checked natively immediately
before execution and must refer to nearby unobstructed blocks. Guarded actions reject busy queues. `safe_move:true` permits
only forward/backward input and checks terrain before and during movement.
Matching request-ID retries still return their original receipt. The controller
also discards observations older than 1.5 seconds across observation and decision
latency, and never automatically retries an unknown mutation outcome.

Run `bun tests/bds/reactive-controller.ts` on the disposable local test stack for
pitch, visibility, guards and full-loop checks. With `TYPESAFE_API_KEY` it makes
paid live Jev calls; otherwise it uses deterministic choices. The original
[evaluation report](jev-evaluation.md) describes the motivation and baseline.

`look`, `observe`, and isometric `scan` images share schematic entity models:
players/humanoids, creepers, spiders, common farm animals, wolves/cats, chickens,
and slime/magma cubes. Facing, native height (including babies), sheep wool color,
and supported equipped armor/held items affect the image. First-person responses
include observed appearance metadata alongside visible IDs. Top-down maps retain
compact category markers; admin maps may mark covered entities with pins.
Player bodies are neutral mannequins, not verified skins. Unknown entities use a
generic box; unsupported variants, resource-pack textures, leather dyes, poses,
and animations are not reproduced. Armor and held-item shapes are approximate.
No inventories or item lore are collected by the appearance pipeline.

Run `bun tests/bds/entity-images.ts` against the configured local test stack for
live image/appearance and restricted-observation checks. PNG/JSON evidence goes
to `/tmp/mcp-entity-images`.

`agent inventory` reads the character's slots and visible equipment, including
counts, names, lore, damage and enchantments. It does not grant items. Dedicated
crafting, container transfer, item dropping, and armor management remain outside
the current gameplay surface.

Owner identities are persisted with characters in the world save, independently
of temporary controller leases. `list`, `status`, inventory, observation and
all actions are limited to the authenticated owner's characters. A name or
`agent_id` is a selector, never authorization. Subagents sharing a credential can
create and control separate characters; separate credentials provide isolation.
The default quota is four existing characters per owner (configurable 1–64),
within the global 64-record limit. Keep owner keys stable when rotating tokens.

Restricted callers cannot set spawn, leave, remove, run commands, use remote
cameras, inspect arbitrary blocks, or invoke cross-tool batches/sequences. The
restricted `agent batch` validates every step and cannot change its target or
nest batches. The bridge and pack both enforce gameplay action restrictions;
the pack also enforces persistent ownership and quotas before returning data or
running native actions.

**Releasing control does not despawn a restricted character.** Call
`agent {"action":"release"}` for immediate release of this controller's players.
Server-owned goals have their own controller; cancel them through `agent_goal`. Actions stop and control
is released, but the character remains physically in the world, subject to normal
damage and death, preserving its live inventory and location. After an unclean
connection loss, the application controller may retain its lease until idle cleanup
(default 60 seconds plus up to 5 seconds for a sweep); `CONTROL_IN_USE` is retryable after release. `join` reclaims
a live owned character without moving it. Native `respawn` is allowed only after
death. The restricted caller cannot use suspension/rejoining as teleportation.

After a world/pack restart, ownership still exists, but an absent character returns
`AGENT_RECOVERY_REQUIRED` on `join`. An administrator must recover it with `agent
join` at a safe spawn and release that admin controller before gameplay resumes.
Admin `leave`/`remove` remain available for deliberate shutdown or cleanup. Full
inventory/location recovery across world restarts is not implemented; supported
visible equipment can be saved by an admin `leave` before shutdown as described
above. Restricted characters are exempt from automatic 60-second suspension.

The pack API on port 8059 is a **trusted internal interface**, not an authenticated
agent endpoint. Regular Compose keeps it unpublished on its container network.
VMware uses host networking and explicitly sets `PACK_BIND_HOST=127.0.0.1`; BDS
reaches it through its loopback `bridge` host entry. Standalone deployments must
choose a private bind address or firewall boundary too. `PACK_BIND_HOST` defaults
to `0.0.0.0` for container-to-container connectivity. A gameplay worker must not also have access
to admin credentials, Docker/host administration, or that internal network if the
restriction is intended as an enforced boundary.

Run `bun test tests/agent-access.test.ts tests/agent-controller.test.ts` for
permission checks. For real Minecraft, configure the disposable stack with test
credentials `team` / `access-team-token` (quota 2, spawn 24.5,-60,20.5) and
`other` / `access-other-token` (quota 2, spawn 28.5,-60,20.5), enable manual mode,
and run `bun tests/bds/agent-access.ts`. It sets up and removes a small fixture,
checks gameplay and blocked bypasses, and saves JSON/images under
`/tmp/mcp-agent-access`. These are test-only credentials, never production secrets. Set
`MCP_ACCESS_RESTART_TEST=1` to also restart the local bridge and BDS, preserve the
world save, and verify owner isolation and admin recovery after restart. This
leaves the disposable BDS container configured to preserve its world on restart.
