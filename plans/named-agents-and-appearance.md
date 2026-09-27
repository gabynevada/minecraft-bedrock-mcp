# Named agents and persistent appearance

Status: implemented and tested, 2026-09-27, with the platform limits below.

## Implementation results

- Named creation, stable IDs, explicit player/look targeting, world-backed
  records, rename, suspension/rejoin, removal tombstones, per-player queues,
  and ordered pack batches are implemented.
- Native appearance data is retained. On BDS 1.26.52.3, requested arm-size and
  skin-color changes were not reflected in native readback. Those changes return
  `APPEARANCE_UNSUPPORTED` and keep the previous profile. No outfit presets or
  arbitrary PNG skin uploads are advertised. Rendered skin fidelity remains
  unverified because the harness has no rendering Minecraft client.
- Supported visible equipment survives explicit leave/join and a subsequent
  world-preserving server restart. Unsupported item metadata (including dyed
  leather) prevents suspension and keeps the live player. Use `leave` before
  planned BDS shutdowns; active-player gear is not guaranteed after an unexpected
  shutdown. An uncertain transfer is blocked rather than replayed.
- Navigation uses bounded short waypoints; small block targets use candidate
  hit points; water recovery, optional interaction faces, zero-default strafe,
  and selected-slot placement are implemented.
- Validation: 323 automated tests; 16 live named-player/gameplay groups; one
  slab-ramp regression; five lifecycle groups. All passed. Pack build, both
  typechecks, lint, format checks, and bridge build passed.
- Live evidence: `/tmp/mcp-named-agents`, `/tmp/mcp-named-lifecycle`, and
  `/tmp/mcp-named-ramp.json`. Persistence tests explicitly preload the spawn and
  preserve the world save. The regular test-stack reset intentionally erases it.

The remaining sections retain the design and acceptance criteria. The illustrated
`preset` field below was not shipped because no Persona outfit preset was verified.

## Outcome and scope

Each AI agent or subagent can create a named Minecraft player and explicitly
target that player through a shared MCP connection. The player's identity and
appearance belong to the world, not to an individual connection.

The user selected appearance persistence: skin/outfit and visible equipment.
Full inventory, health, hunger, experience, effects, and last-location persistence
are outside this change. Equipment has gameplay effects, so preserving it needs
item ownership rules even though the reason for preserving it is visual.

## Public contract

Keep one `agent` tool. Replace implicit session-owned allocation with:

```json
{"action":"create","name":"Builder","spawn":{"x":24,"y":-60,"z":20}}
{"action":"navigate","agent":"Builder","position":{"x":30,"y":-60,"z":20}}
{"action":"appearance","agent":"Builder","preset":"builder"}
{"action":"rename","agent":"Builder","name":"Architect"}
{"action":"status","agent":"Architect"}
{"action":"list"}
{"action":"leave","agent":"Architect"}
{"action":"join","agent":"Architect"}
```

The `builder` appearance preset above is illustrative; expose only presets proven
in the capability tests. `create` creates and joins; `join` resumes an existing
record; `leave` disconnects while retaining the record; `remove` deletes the
record and its saved appearance/equipment. Removal must report discarded gear.

- Return an immutable `agent_id`, current control name, actual Minecraft name,
  entity ID when present, lifecycle, appearance revision, and restoration status.
- Accept either `agent` (name) or `agent_id` on targeted actions, never both.
  Resolve names to immutable IDs before queueing. Require explicit targeting.
- Enforce case-insensitive control-name uniqueness. A distinct create request
  for an occupied name fails; a retry of the same request returns its result.
- Rename changes the registry and visible name tag without replacing the entity.
  Minecraft's original spawn name stays internal to command resolution.
- Apply the same selectors to `look` and `player`; reject ambiguous `self` use.
  Existing human-player targeting remains available.
- Advertise appearance capabilities and available presets through list/status.
- No compatibility aliases for the old implicit agent lifecycle. Update schemas,
  README, examples, tests, and active skills together.

## Identity, lifecycle, and scheduling

1. Store versioned records in world-scoped dynamic properties, keyed by immutable
   ID. Derive the name index from those records. Reserve the internal namespace
   from the generic persistent-data tool's writes/deletes.
2. Treat bridge maps as caches. Load the world registry after connection and
   reconcile active simulated-player handles. Reject records from another world.
3. Closing one MCP session cancels its outstanding actions and releases control;
   it does not erase player identity. Retain the entity during a configurable
   idle grace period, then suspend it after saving supported appearance state.
4. Resume explicitly by name or ID. A normal world restart leaves saved players
   suspended until joined. Recreate them at their validated configured spawn;
   an unsafe/unloaded spawn returns an actionable error, not a random fallback.
5. Serialize actions in a bounded queue per player. Different players run
   concurrently. Return queue state and action IDs; stop interrupts immediately.
   Cancel queued work on release, removal, or world-generation change.
6. Use the existing controller-session rule across separate MCP sessions.
   Subagents sharing a session may target different players freely. Names are
   selectors, not authentication; exclusive ownership between subagents sharing
   a connection is not claimed.
7. Scope retry IDs to immutable player IDs, with a separate create ledger.
   Persist lifecycle-operation receipts with registry changes. Do not replay
   gameplay automatically after restart; expose interrupted/unknown outcomes.

## Appearance and equipment

The installed GameTest declarations expose `setSkin(PlayerSkinData)` and
`getPlayerSkin(player)`. The documented fields are skin color, slim/wide arms,
and Persona pieces. This is not a documented arbitrary PNG upload interface.

### First: prove capabilities in the disposable world

- Apply distinct skin colors and arm sizes; read back and compare normalized data.
- Identify usable default Persona outfit pieces and test them with a connected
  Bedrock client. Do not fabricate marketplace piece IDs or assume entitlement.
- Check appearance after rename, death/respawn, disconnect/rejoin, bridge restart,
  and a BDS restart that preserves the world save.
- Probe actual equipped-item persistence, including armor, offhand, selected
  mainhand item, durability, enchantments, names, lore, and dyed equipment.
- Use an actual rendering client for visual evidence. API readback, the network
  test bot, and our block renderer alone do not prove skin appearance on screen.
  If no rendering client is available, report visual verification as outstanding.

### Implement supported appearance profiles

- Persist requested and normalized applied appearance separately, with revision
  and last verification status. Offer tested presets plus supported color/arm
  overrides. A failed change keeps the previous working profile.
- Reapply the saved skin/outfit when creating a replacement entity or respawning.
  Reconnecting to a retained entity does not reset its current appearance.
- Report unsupported fields or unavailable outfit pieces explicitly. Do not
  silently replace a saved outfit with a default and claim restoration succeeded.
- Equipment remains real equipment. Capture current armor, offhand, and selected
  mainhand contents at controlled suspension; changes during play become the next
  saved state. Restore the exact items once, without filling unrelated inventory.
- Select the storage backend only after proving fidelity: prefer native item
  storage if it can preserve all supported metadata; otherwise define a tested
  serialization subset and reject unsupported equipment before destructive
  suspension. Never reduce an item to just its type and count.
- Journal suspension/restoration ownership so duplicate joins and recovery do
  not create extra items. Crash recovery must reconcile uncertainty before
  restoring equipment; report recovery-required instead of guessing.
- Death follows the world's drop/keep-inventory rules. Invalidate stale equipment
  snapshots so respawn cannot recreate items already dropped. Skin/outfit still
  persists. Appearance settings do not grant equipment from nothing.
- Graceful suspension/restart is the initial equipment durability target. Do not
  claim lossless arbitrary-crash recovery until crash-point tests prove it.

## Implementation sequence

1. **Capability spike:** establish skin/outfit rendering and exact equipment
   storage behavior. Record supported fields and unresolved platform limits.
2. **Named-player contract:** update bridge and pack protocol, registry, lifecycle,
   explicit target resolution, and bounded queues. Test multiple players from a
   single MCP session before adding persistence.
3. **Persistent appearance:** implement world-backed profiles, apply/readback,
   suspend/resume equipment handling, recovery reporting, and preset discovery.
4. **Action reliability:** address the original feedback on top of the new
   identity model: bounded navigation replanning and shallow-water recovery;
   valid hit-point aiming with obstruction evidence; default zero strafe,
   consistent slot semantics, optional selected-slot placement, interaction face,
   and validated spawn selection. Preserve reach and occlusion rules.
5. **Batching:** run ordered action batches in the pack with per-step IDs/results,
   cancellation and stop-on-failure, sharing the same player queue. Measure
   bridge round trips and completion time against individual calls.
6. **Release:** update documentation and active skills, rebuild committed pack
   output, run repository checks and the live acceptance matrix. Do not require
   all reliability work to land in the same PR as named identity/appearance.

## Acceptance criteria

- Two subagents sharing one MCP session create differently named players and
  operate concurrently without targeting or appearance leakage.
- Duplicate names, rename collisions, duplicate create retries, queued-action
  renames, ID/name ambiguity, and distinct-session ownership behave deterministically.
- Reconnect beyond the old grace period and restart the bridge/BDS: the same
  logical ID, chosen name, and supported appearance remain available.
- Leave/join restores supported visible equipment exactly once. Repeated joins,
  death drops, interrupted suspension, and partial restore cannot duplicate it.
- Removal is final; reconnecting does not silently recreate the deleted record.
- Visual comparisons show distinguishable, stable appearances before/after the
  lifecycle cases. Readback evidence accompanies screenshots where available.
- Long routes (30/60/100 blocks), slab ramps, a one-block-deep water channel,
  young crops, intervening plants, and simultaneous interactions have dedicated
  live regression cases with bounded failure behavior.
- Persistence tests preserve the same world volume: the normal disposable-world
  reset must not be mistaken for a restart. World replacement starts a new registry.
- Run pack build, both typechecks, lint, format checks, unit tests, bridge build,
  and relevant live suites using the local-test-world skill. Keep raw action
  evidence and report unsupported visual behavior rather than marking it passed.

## API references

- [SimulatedPlayer.setSkin](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/simulatedplayer?view=minecraft-bedrock-experimental)
- [PlayerSkinData](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/playerskindata?view=minecraft-bedrock-experimental)
- [getPlayerSkin](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/minecraft-server-gametest)
- [Persona arm sizes](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/personaarmsize?view=minecraft-bedrock-experimental)
- [Persona piece identifiers](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/playerpersonapiece?view=minecraft-bedrock-experimental)
