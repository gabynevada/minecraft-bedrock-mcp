# Minecraft Bedrock MCP Server

A TypeScript-based MCP server for controlling Minecraft Bedrock Edition and Education Edition.

## Features

- **Core Tools**: Player, Blocks, World, Camera, System control
- **Advanced Building**: 10 types of 3D shape tools (cube, sphere, helix, torus, bezier curves, etc.)
- **Wiki Integration**: Search Minecraft Wiki for accurate information
- **Sequence System**: Automatic chaining of multiple operations
- **Natural Language**: Control Minecraft with natural language

## Quick Start

### 1. Installation

```bash
git clone https://github.com/Mming-Lab/minecraft-bedrock-education-mcp.git
cd minecraft-bedrock-education-mcp
bun install
bun run build
```

### 2. Minecraft Connection

This server uses a **behavior pack** as its Minecraft transport — there is no
`/connect` step. Install the included behavior pack into your world (cheats
enabled) and run the bridge so the pack can reach it. The pack polls the bridge
over HTTP.

Run it locally with `docker compose up -d` (MCP at `http://localhost:8060/mcp`),
or, for console LAN discovery, on the bridged VMware Fusion VM described below,
which exposes:

- Minecraft Bedrock: `<VM_IP>:19132`
- MCP Streamable HTTP: `http://<VM_IP>:8060/mcp`

### 3. AI Assistant Setup

This bridge requires **MCP 2026-07-28**. Upgrade your MCP host before deploying;
initialization-based clients are rejected with a supported-version diagnostic.
Use the repo `.mcp.json` from a host supporting this revision and project config.
The included modern client works with `MCP_BRIDGE_TOKEN=... bun tools/mcp-client.ts`.
See [transport architecture and migration](docs/mcp-modern-architecture.md).
The client environment must include `MCP_BRIDGE_TOKEN` matching `.env`. It
connects to `http://localhost:8060/mcp` by default; set `MCP_URL` (e.g.
`http://<VM_IP>:8060/mcp`) in the client environment to use a remote bridge.
For Codex, copy `.codex/config.example.toml` to `.codex/config.toml` and edit
the `url`. A remote bridge must allow the client's Host header via
`MCP_ALLOWED_HOSTS`, e.g. `192.168.1.*,minecraft-bedrock.localdomain`.
Set a distinct stable `X-MCP-Controller-Id` header per worker; omitting it shares
that credential's default controller. This is independent of persistent player names.

For manual MCP client configuration:

```json
{
  "mcpServers": {
    "minecraft-bedrock": {
      "type": "http",
      "url": "http://localhost:8060/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_BRIDGE_TOKEN}"
      }
    }
  }
}
```

**Claude Desktop**: `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
For other MCP clients, refer to their respective documentation for Streamable
HTTP MCP server configuration.

## Agent-controlled players

The pack uses the experimental `@minecraft/server-gametest` module, tested on
BDS 1.26.52.3 with Beta APIs enabled. Deploy all compiled files in
`behavior-pack/scripts`, the updated manifest and permissions. Ensure BDS script
module permissions allow GameTest alongside server/server-net. A server that
cannot load this manifest dependency cannot start the pack; setting `MCP_AGENT_MODE=off` does not remove the dependency. These players are server-controlled
entities, not Xbox-authenticated accounts.

Named players are explicitly created. Enable the tool and configure a safe,
loaded default spawn (solid ground with two air blocks above):

```sh
export MCP_AGENT_MODE=manual
export MCP_AGENT_SPAWN='{"x":24,"y":-60,"z":20}'
```

The default mode is `off`. Optional `MCP_AGENT_PROFILES` entries keyed by the
client's `X-MCP-Agent-Id` header can set connection-specific mode, default spawn,
dimension, and gamemode. The header does not select a player or authenticate a
separate user. For the full `/mcp` endpoint, the shared admin bearer token remains the trust boundary. The restricted connection described below uses separate owner credentials.

On the full administrative connection, each AI subagent can create its own player:

```json
{"action":"create","name":"Builder","spawn":{"x":24,"y":-60,"z":20},"request_id":"create-builder-1"}
{"action":"create","name":"Farmer","spawn":{"x":24,"y":-60,"z":24}}
{"action":"navigate","agent":"Builder","position":{"x":54,"y":-60,"z":20},"timeout_ms":30000,"wait_ms":31000}
{"action":"rename","agent":"Builder","name":"Architect"}
{"action":"list"}
{"action":"leave","agent":"Architect"}
{"action":"join","agent":"Architect"}
```

Creation returns an immutable `agent_id`. Target every subsequent action with
exactly one of `agent` (current control name) or `agent_id`. Names are unique,
case-insensitive, and accept 1–32 letters, digits, underscores, or hyphens.
Rename updates the registry and visible name tag without replacing the live
entity. Bedrock's immutable spawn name is returned as `player_name`; player and
look tools resolve it for you:

```json
{ "action": "get_inventory", "agent": "Architect" }
```

The example above is a `player` call. Use `look {"agent":"Architect","quality":"low"}`
for a rendered head-position view. Agent views currently support the overworld.
The old implicit `target:"self"` allocation is replaced by explicit selectors.
Human players can still be targeted with `player_name`.

`leave` suspends a player and saves its appearance and supported visible
equipment. `join` resumes the same logical identity at its configured spawn;
an optional `spawn` changes that location. `remove` disconnects the player and
deletes its saved record/equipment. Records are stored in the world save and
survive bridge and world restarts. Replacing/resetting the world removes them.
No player is automatically spawned by discovering or calling MCP.

Skin settings are exposed through `appearance`:

```json
{
  "action": "appearance",
  "agent": "Architect",
  "appearance": {
    "arm_size": "Slim",
    "skin_color": { "red": 0.6, "green": 0.35, "blue": 0.2 }
  }
}
```

Appearance changes require native readback to match. **On the tested BDS
1.26.52.3 build, changed arm size/color were not reflected by `getPlayerSkin`, so
these overrides return `APPEARANCE_UNSUPPORTED` and keep the prior profile.**
`list` and `status` expose capabilities; `appearance` and `applied_appearance`
separate saved settings from native readback. Persona outfit presets and custom
PNG skins are not available. A rendering client is still needed to verify visual
skin fidelity; block-renderer images do not prove skin appearance.

Visible equipment persistence covers armor, offhand, and the selected mainhand
stack, including supported durability, enchantments, names, lore, item locks,
adventure restrictions, and dynamic properties. Colored leather, banners/shields,
charged crossbows, books, containers, and other unsupported item metadata return
`UNSUPPORTED_EQUIPMENT` before suspension; the live player is retained. Other
inventory slots, health, experience, and last location are not persisted.
Use `leave` before a planned BDS shutdown to save equipment. An unexpected restart
of an active player reports that gear was not saved; an interrupted item transfer
reports `EQUIPMENT_RECOVERY_REQUIRED` and will not replay uncertain equipment.
Death follows world drop/keep-inventory rules and never restores a stale snapshot.

Each player has a queue of up to 16 waiting actions. Different players run
concurrently; same-player actions run serially. `stop` cancels active and queued
work immediately. A separate application controller can observe but cannot mutate a player
through `agent` while another controller holds its control lease. Administrative
`player`/command operations retain shared bridge privileges and bypass this
gameplay queue. Subagents sharing a controller share
that permission. Explicit release or controller idle cleanup cancels work; after 60 seconds without control,
the pack attempts to save and suspend the player. A bridge outage expires control
in 15 seconds, followed by the same grace period. Unsupported equipment keeps the
player present with a reported suspension error.

`batch` runs up to 64 ordered gameplay steps in the pack and returns per-step
results, stopping on the first failure:

```json
{
  "action": "batch",
  "agent": "Architect",
  "steps": [
    { "action": "turn", "yaw": 90 },
    { "action": "move", "forward": 1, "duration_ms": 300 }
  ],
  "wait_ms": 5000
}
```

Steps inherit their target and derive retry IDs from the batch; do not put agent
selectors, lifecycle actions, nested batches, or request IDs in steps. `queued`
and `running` are pending states, not completion. Query `status` with `action_id`
or set `wait_ms` (0–31000). Navigation/mining use `timeout_ms` (100–30000,
default 10000). Long routes use bounded short waypoints and replanning. Move/use
require `duration_ms` (50–5000); strafe defaults to zero. Placement defaults to
selected hotbar slot and takes the SUPPORT block plus face. Interaction accepts
an optional face and searches for a visible point on small block hitboxes.

Reuse `request_id` only for an identical retry. The latest 128 actions are retained
in memory; up to 16 completed lifecycle/appearance receipts are saved with each
record. The world allows 64 existing player records and 4096 total creation/removal records; removed records retain retry protection. Gameplay is never replayed automatically across a restart. `RESULT_UNKNOWN`
requires checking status before retrying. The world registry namespace
`mcp_agents:` is reserved from generic persistent-data writes/deletes.

Deploy using the local-test-world skill and run `bun tests/bds/agent-player.ts`.
It saves evidence under `/tmp/mcp-named-agents`. Run `agent-ramp.ts` for slab-ramp navigation. `agent-lifecycle.ts` restarts the
local bridge/BDS, explicitly preserving the world save to test persistence;
`agent-dimensions.ts` checks dimension boundaries with the optional network bot.
Stop the bot and remove test agents before no-player regression suites.

## Restricted agent MCP

One bridge serves two MCP connections to the same world:

| Endpoint     | Credential                           | Tools                                                      |
| ------------ | ------------------------------------ | ---------------------------------------------------------- |
| `/mcp`       | `MCP_BRIDGE_TOKEN`                   | All 22 administrative tools                                |
| `/mcp/agent` | A token from `MCP_AGENT_CREDENTIALS` | `agent`, `agent_goal`, `observe`, and gameplay-only `jobs` |

Enable named players and configure one stable owner identity per team:

```sh
export MCP_AGENT_MODE=manual
export MCP_AGENT_SPAWN='{"x":24,"y":-60,"z":20}'
export MCP_AGENT_CREDENTIALS='{"builders":{"token":"replace-with-a-separate-secret","max_agents":4}}'
```

Use a safe, loaded spawn in your world. Each credential may also specify `spawn`
with `x`, `y`, `z`. Restricted creation always uses survival in the Overworld;
`X-MCP-Agent-Id` cannot select a privileged profile. The token must be nonempty
and distinct from the admin token and every other owner token. Without configured
agent credentials, the restricted endpoint rejects all authentication attempts.

Configure the gameplay client with URL `http://localhost:8060/mcp/agent` and
`Authorization: Bearer <builders-token>`. Give gameplay workers only this
connection and credential. Keep the admin connection for setup and recovery.
The endpoints reject each other's credentials. Every request authenticates
independently; controller IDs are scoped to the authenticated owner and endpoint.

A gameplay worker can call:

```json
{"action":"create","name":"Builder"}
{"action":"inventory","agent":"Builder"}
{"action":"navigate","agent":"Builder","position":{"x":28,"y":-60,"z":20},"wait_ms":5000}
{"action":"batch","agent":"Builder","steps":[{"action":"turn","yaw":90},{"action":"move","forward":1,"duration_ms":300}],"wait_ms":5000}
```

Those are `agent` calls. To see through the character, call `observe`:

```json
{ "agent": "Builder", "quality": "low", "image": true }
```

Observation uses the character's head position and facing, fixed 80° horizontal
FOV and 64-block range. Turn the character to change the view. It returns the
crosshair block, visible entity IDs for targeting, and a schematic raycast image.
`image:false` uses a separate fast native snapshot, with no image rendering:
45 sampled block rays within 16 blocks (including block states), up to 32 visible
entities within 32 blocks (positions, distance and relative bearing), own inventory,
character state, generation/tick, and conservative forward/backward movement checks.
Samples use an 80° by 50° view; missing blocks or entities are **unknown**, not air
or proof that an area is safe. Block and entity data are visibility filtered; local
movement checks disclose only whether a short step is safe, including behind you.
Image observations retain the detailed rendering path. Entity visibility uses
native visibility samples on entity bounds plus per-pixel model/block depth tests;
fully occluded entities are omitted, while exposed body parts remain visible.
Entity checks are conservative: glass or passable blocks can hide an entity
even where the block image shows through them. Views currently support only the
Overworld and do not simulate lighting/darkness. This is bounded geometric
perception, not a pixel-identical Minecraft client view.

### MCP character goals

Use `agent_goal` on either endpoint to delegate a bounded goal to an existing
named character. The bridge owns the loop, so no CLI, separate MCP connection,
or manual `release` is needed. The native handoff checks ownership and refuses
active/queued actions. Only the selected character changes controllers; its
identity, appearance, inventory and position stay intact.

```json
{
  "action": "start",
  "agent": "Farmer",
  "request_id": "harvest-001",
  "goal": { "type": "farm", "position": { "x": 26, "y": -60, "z": 20 } },
  "behavior": { "allow_block_breaking": true, "threat_response": "retreat" },
  "limits": { "duration_ms": 60000, "max_actions": 100, "max_model_calls": 300 }
}
```

Start returns a `goal_id`; acceptance does not mean completion. Repeating the
same request ID and arguments returns the same goal for the ten-minute retention
window. Changed arguments return `REQUEST_ID_CONFLICT`. Goals are scoped to the
credential's role and principal, so reconnecting with the same credential can
inspect and cancel its goals. Names and IDs do not grant access.

- `list` lists that principal's retained goals; `status` takes `goal_id`.
- `pause` takes `goal_id`, waits for in-flight work and releases the native lease.
  Direct `agent` calls can then acquire control. While running, direct actions and
  agent jobs return `CONTROL_IN_USE`. Administrative commands remain administrative.
- `update` takes `goal_id` and a replacement `behavior`, only while paused.
  Omitted behavior fields revert to defaults. It cannot reset budgets or replace
  the primary goal; cancel and start a new goal for that.
- `resume` takes `goal_id`, reclaims control and reobserves the same world and
  character. Verified crop progress and cumulative limits survive pauses.
- `cancel` takes `goal_id` and stops the goal. Terminal states are `completed`,
  `needs_plan`, `cancelled`, and `limit`; terminal goals cannot resume.

Goals support **follow** (approach a visible entity to `distance`, default 3),
**farm** (harvest and replant one mature wheat block in reach), and **retreat**
(back away from visible `entity_types` until `distance`, default 6). Follow ends
when in range; it is not a continuous escort. These policies do not route around
obstacles, swim, or build structures.

**protect** continuously escorts a visible player and retaliates only against
recent, attributable damage to that player or to the guardian itself. Create/join a character first, then:

```json
{
  "action": "start",
  "agent": "Guardian",
  "request_id": "protect-001",
  "goal": {
    "type": "protect",
    "player": "ExactPlayerName",
    "follow_distance": 3,
    "max_chase_distance": 10,
    "aggression_ttl_ms": 10000,
    "lost_contact_timeout_ms": 5000,
    "allow_player_retaliation": false
  },
  "decision": "jev",
  "limits": {
    "duration_ms": 300000,
    "max_actions": 1000,
    "max_model_calls": 600
  }
}
```

Calm escort movement runs continuously in the behavior pack under a renewable
four-second intent, with no Jev call for each movement correction. The guardian
catches up on dry ground, retains useful routes and follows witnessed positions
around corners. Other actions, combat, pause/cancel and expiry stop that intent.
Status exposes `protection.navigation` (and native `self.navigation`) with route
failures, progress, contact loss and teleport evidence; an intent receipt means
it was accepted, not that the character reached its destination.

Set `persistent:true` to rejoin, respawn and optionally restock from a `resupply`
chest. Persistent guardians default to
`navigation:{"recovery":"walk_then_teleport"}`: they walk first. Teleporting
requires at least six game seconds without useful progress and distinct route
recovery attempts, or separation beyond 64 blocks for three game seconds.
Dimension changes are a separate settled recovery case. Recovery waits for the
player's chunks after joining, requires a safe landing and has a 15-game-second
cooldown. Losing sight alone never teleports. Use
`navigation:{"recovery":"never"}` to disable automatic teleports. Non-persistent
protection defaults to `never`; teleport recovery requires persistence. Swimming,
ladders and parkour are not part of dry-ground escort navigation.

Provide exactly one of `player` (actual player name, not a name tag) or
`player_entity_id`. Non-persistent acquisition requires visibility; persistent
protection should use the player name so it can resolve a new entity after
relogging. The goal binds the entity identity; pause/resume retains that binding
and clears old aggression evidence.
Mob type alone does not authorize an attack. Unknown attackers and environmental
damage never authorize retaliation; attacking players additionally requires
`allow_player_retaliation:true`. The pack enforces evidence expiry, ownership,
reach, line of sight, a chase leash, and friendly-target exclusions immediately
before attacking or releasing an arrow. A recent observation of the protected
player remains usable for up to two seconds while aiming, with a fresh native
line-of-sight and leash check; it does not expose hidden coordinates.

Protect goals can opt into experimental conditional defensive movement with
`defensive_movement:true` (default false). Jev chooses a pre-armed left/right
sidestep or backstep, either while watching or bundled with a melee item and
counterattack. The guardian waits for a fresh, high-urgency threat to itself,
then checks the condition each game tick and moves for at most four ticks,
with at least one second between bursts. It does not wait for a new model call
at the moment the threat appears. Floor, grounded state, ward contact, leash
and attack authorization remain native checks; a blocked route returns control
to Jev. New observed damage interrupts passive watching for a fresh decision.

Protection observations and goal status include `incoming` threat estimates,
passed to Jev as `incoming_threats`. These use visible projectile paths and
confirmed melee aggressors' facing, range and closing speed. Each identifies
the source, threatened actor, urgency, observed/expiry ticks, estimated contact
time and evidence. Melee contact time estimates entry into reach, not a swing
timer. Coverage is incomplete: hidden sources, unknown intent and motion
outside the short prediction window are not reported. Projectiles use a short
linear estimate, not a full gravity/drag simulation. No forecast grants
permission to retaliate; passive guarding can move without attacking.

Initial live comparisons did not establish a defensive benefit, so direct
engagement remains the default. Receipts report `threat_triggers`, `last_threat`,
commanded `defensive_steps`, blocked routes and observed health loss; these do
not prove a successful dodge. Goal status supplies the last eight
`recent_combat` outcomes to later decisions. This context is bounded to the
goal and does not train Jev or persist a learned combat policy.

Jev receives each visible confirmed attacker's remaining health (when available),
velocity, facing, distance to both characters, and recent damage evidence.
These are current observations, not hidden targeting intent. It can choose to
finish an attacker instead of returning immediately. A `regroup` bundle is also
available when separation needs correction: native steps must reduce distance
and may re-enter an exceeded chase leash. This never permits attacking outside
that leash. Defensive choices are filtered against the observed leash before
selection. Imminent visible melee pressure interrupts a bow charge without
releasing an arrow, then Jev selects the next bundle. Goal status counts
`regroups` and `bow_interruptions`.

Protect selects compatible action-and-item bundles from actual inventory. It
supports standard swords/axes, ordinary bows with ordinary arrows, drinkable
healing/strong-healing potions, and a bounded set of ordinary foods. Native item
metadata identifies potion contents; custom labels cannot change mechanics.
The internal `engage`, `guard`, `regroup`, `recover`, `escort`, and `escape` behaviors combine equipping, tracking,
movement, and use in one bounded native receipt. Engagement runs for at most
3.5 seconds, recovery for 3.25 seconds, and escort for one second. Self-recovery
can finish without sight of the ward, provided its assignment remains active.
Tracking uses observed positions; lost sight permits only brief aiming at the
last seen point. Movement waits through airborne knockback within its time bound. Every strike or
release rechecks authorization, geometry, and inventory locally. A grouped behavior
counts as one goal action; its receipt counts individual strikes separately. Selected items
are equipped and fingerprint-checked before use. Consumption,
health/hunger changes, and bow release are reported separately from attempted
use. A released arrow's eventual hit is not guaranteed and cannot be recalled.
Unsupported items, splash/lingering potions, crossbows, and shields have no
automatic adapter. Direct `agent use` accepts `item_use:"consume"` or
`item_use:"bow"` (with `entity_id` and `duration_ms` at least 1200) to request
these verified adapters.

Protection uses Jev exclusively: `decision` defaults to `jev`, and explicit
`auto` or `rules` is rejected. A configured `TYPESAFE_API_KEY` is required before
a goal acquires control. Native code still enforces aggression, safety, and
item eligibility; Jev chooses among the permitted targets and item/action bundles.
Each batch includes recent action outcomes and the last decision error so Jev
can reassess failed approaches. A bow choice may include a guarded sidestep to
clear an obstructed firing lane; native checks still gate every release. All relevant branch questions share one request.
Only the selected branch executes. Jev's confidence describes how concentrated
its preference is across options; it does not authorize an attack. A valid Jev
choice among eligible bounded bundles executes even when sword/bow or target
preferences are close. Native aggression, item, visibility and movement checks
still apply throughout. Jev can choose `reassess` when fresh observations are
needed. Protection remains active with impaired coverage while it reobserves
and asks Jev again after 150 ms, then 300 ms. Three reassessments, or 2500 ms
from the first request, produce `needs_plan/REASSESSMENT_EXHAUSTED`. Late choices
are discarded, and ordinary goal/model budgets and cancellation still apply.
No unchosen combat or recovery action executes during reassessment.

When no attacker is currently eligible and health is noncritical, recovery is
optional: Jev can choose escort/watch or another recovery item. Absence of a
visible attacker is not evidence that combat has ended; Jev receives recent
health changes and instructions to weigh timely healing against continued offense.
Critical health (6 HP or less) is an urgent decision signal, not an attack ban:
Jev can finish a confirmed attacker, heal, evade or regroup using both actors'
health, visible enemy health, incoming threats and available items. A chosen
engagement can aim at its last observed target position for up to one second while reacquiring visibility, without
walking or attacking. Every movement, strike and bow release still requires
the native defense checks. Hidden live positions never supply its aim.
Known visibility/aim failures trigger fresh observations and Jev decisions
instead of consuming the generic three-failure budget. Further combat attempts are bounded
to 12 failed attempts or a five-second retry window, then
`COMBAT_VISIBILITY_EXHAUSTED`. That window does not reject a newly chosen
healing or escort action;
unknown action receipts still stop immediately without replay. Status exposes
`visibility_failures`, `combat_reacquisitions`, and the active `combat_recovery`
window. Native reasons distinguish a hidden attacker, an occluded protected
player, and a protected player who has not been seen recently.
Before execution, a fresh observation must still permit the selected intent,
target and item. Changed health, inventory or threat eligibility discards the
stale choice and asks Jev again, counted in `stale_decisions`. Attacker branch
reordering never changes the chosen entity; aim uses its fresh observed position.

Protection also records witnessed attacks on the guardian itself. These events
have their own expiry and victim identity; self-damage is reported separately as
`observed_self_damage`. An unseen attacker or environmental damage does not
identify a retaliation target. Player retaliation remains opt-in, and the ward,
the guardian itself and other registered guardians of the same ward are excluded.
Self-defense keeps the existing reach, line-of-sight, ward-contact, leash and
living-protector checks. Low health alone does not invalidate an attack.

Jev can select `escape` or an escape-then-recover bundle during a confirmed threat
or at critical health. It chooses backward, left or right from checked ground
options and, if useful, an actual healing/food item. The native action moves for
at most 20 ticks within the ward's leash, then optionally consumes the selected
item for at most 65 ticks. It never attacks. Unsafe ground, lost ward visibility,
revocation or an exceeded leash stop movement. Airborne knockback alone does not
count as escape progress. Status reports completed `escapes` separately from
verified item `recoveries`. Escape is offered at critical health even with no
healing items, so the controller can ask Jev to create space instead of immediately
stopping for low health when a safe route is available.

Fast observations include `on_ground`. If critical health leaves no permitted
combat, recovery or movement option while the guardian is airborne, the controller enters
`waiting_for_landing` and reobserves every 100 ms for at most 1.5 seconds or 12
waits. It issues no movement or model request during that wait. Landing restores
normal eligibility checks and Jev selection. Grounded or unknown ground state
does not receive this retry; persistent airborne failure reports
`LANDING_RECOVERY_EXHAUSTED`. Status includes cumulative `landing_waits` and the
active `landing_recovery` deadline. Goal cancellation, lifetime and ownership
checks continue to apply.

Jev receives the last completed/failed native behavior even after search turns,
current health/inventory, recent observed damage, and observed health/damage
changes since its previous decision. Status includes cumulative `reassessments`,
the current `reassessment` window, and `last_behavior`.

**hunt** searches for, pursues and fights one to eight named players with real
weapons until it kills them or reaches its limit. Create/join a character,
equip it, then:

```json
{
  "action": "start",
  "agent": "Hunter",
  "request_id": "hunt-001",
  "goal": {
    "type": "hunt",
    "players": ["ExactPlayerName"],
    "head_start_ms": 15000,
    "until": "all_killed",
    "arena": { "center": { "x": 0, "y": 64, "z": 0 }, "radius": 48 }
  },
  "limits": { "duration_ms": 300000, "max_actions": 1000 }
}
```

- The hunter waits out `head_start_ms` (default 10 s) with its eyes on the
  ground. With `announce` (default true), quarries see a chat message, a title,
  and a countdown.
- It sees only what is in view, plus quarries it can hear within 8 blocks and
  not behind a wall. Hidden positions are never aimed at or walked to.
- Rules, with no model call, sprint after a quarry in view and search when none
  is: first where a quarry was last seen, then sweeps of the arena (or of the
  area where the hunt began).
- Jev chooses melee, bow, healing or escape bundles from real inventory when a
  quarry is within 6 blocks, several are in view, a pursuit was blocked, or a
  non-quarry attacker hits the hunter.
- Native guards recheck every strike and pursuit step each tick. Only a named,
  living quarry in view, inside the optional `arena` cylinder, past the head
  start and past its `respawn_grace_ms` (default 30 s after any respawn) can be
  struck. A quarry that hits the hunter gives up its grace.
- Other players are never struck unless `allow_retaliation` is
  `mobs_and_players`. The default `mobs` only fights mobs that hit the hunter;
  `none` never retaliates.
- A kill counts only when the hunter's own hit or arrow kills the quarry. Falls,
  lava and other mobs do not count.
- `until: all_killed` (default) or `first_kill` completes the goal; `limit`
  keeps hunting respawned quarries until the goal limit.
- Losing a quarry is a normal search phase. `give_up_after_ms` escalates
  `QUARRY_LOST`; six failed searches in a row escalate `SEARCH_EXHAUSTED`.
- Status `hunt` reports each quarry's state (`hunting`, `grace`, `respawning`,
  `killed`, `offline`, `other_dimension`, `out_of_bounds`), kills, searches,
  pursuits, decisions, and any escalation.

Hunt requires Jev, like protect, and does not yet persist across restarts. An
`agent`-role principal may hunt only its own characters; real players need an
admin credential. Movement is dry ground only, so a quarry can escape by
swimming, building up, or closing a door.

Monitor a started goal with `agent_goal {action:"wait",goal_id,wait_ms:10000}`.
It returns on completion, pause, or timeout; repeat while the goal is running.
Cancelling the wait does not cancel the goal. Every protect `needs_plan` receipt
includes `protection.escalation` with a reason, timestamp, and instruction to
inspect/replan; when observed, health, inventory, visibility and damage context
are included. `decision` and `last_behavior` explain the last choice and outcome.
The receipt remains available through owner-scoped `status`/`list` for ten minutes.
The controlling agent must monitor and start a revised goal when appropriate;
this does not automatically call a planner or wake a disconnected client.

There is no deterministic action fallback. Unavailable or malformed decisions trigger
fresh observations and another Jev request, with 250 ms then 500 ms backoff.
After three consecutive failures the goal returns `needs_plan` with the reason.
Every attempted request counts against the model budget. Status reports
`decision_source:"jev"`, `decision` (selected activity/action, original confidence
and probability distributions), `decision_error`, and cumulative `decision_failures`;
waiting for Jev is reported as impaired coverage. Idle watching and bounded
contact search remain local mechanics and do not choose combat or recovery items.
While a protection-owned character is idle, native tracking refreshes its gaze
and visible player motion every game tick. Lost contact triggers a brief bounded
prediction from observed motion, then horizontal and elevated/depressed scans.
Hidden current coordinates never become aim targets; tracking does not move,
attack, or select items. Active actions own the camera until their receipt finishes.
`protection.tracking` reports the last witnessed position/tick, tracking/search
state and reacquisition count. The bridge observes the native search instead
of issuing stale last-position and incremental-turn requests.
The provider caps batches at eight questions, 32 options per question, 48,000
serialized characters and four concurrent requests. Status also includes the
protection phase, bound player, observed aggression/damage, selected item, native
receipt, and model-question counts.

Protect uses short dry-ground steps and sidesteps around simple obstructions;
it has no general pathfinder, swimming, or cross-dimension pursuit. Lost contact
triggers a bounded search at the last observed position. Persistent obstruction,
low health without any permitted response, unavailable targets, or exhausted budgets
stop with an explicit reason. Arriving or defeating one attacker does not complete
protection. It cannot prevent the first hit, detect every blocked attack, guarantee
survival, or treat unobserved damage as globally known. Polling and native action
execution determine initial response latency; the bounded native behaviors then
track and act every tick. Receipts count native strikes, locally observed target
health loss, released shots, and verified consumption separately; observed damage
is not proof that this guardian caused it.

See the [protection design](docs/protect-goal-plan.md) and
[evaluation results](docs/protect-goal-evaluation.md) for the decision tree,
live acceptance evidence, and remaining limits.

Behavior settings compose with the primary goal: `allow_block_breaking` defaults
false (farming requires true); `threat_response` is `ignore` or `retreat`;
`threat_types` defaults to zombie/husk/skeleton/creeper and `threat_distance` to 6.
Threat retreat temporarily interrupts follow/farm. Protect requires `threat_response:"ignore"` because its own retaliation policy handles combat. It resumes only after
observing sufficient separation; a disappeared threat is not proof of safety.
`avoid_water` currently accepts only true: conservative native movement guards
reject fluids, hazards, unknown ground, and unsupported partial floors.

For follow, farm, and retreat, `decision` defaults to `auto`: rules choose a single eligible physical action;
Jev is used only for ambiguous choices when configured. The current bounded
policies generally produce one eligible action. `rules` never calls a model;
`jev` explicitly requests model selection. To enable Jev in the bridge, supply
`TYPESAFE_API_KEY` through its secret environment, optionally `TYPESAFE_MODEL`.
Credentials never enter tool arguments or the behavior pack. Those non-protection goals can work without
an API key. Protection always requires Jev. Failed model calls count against `max_model_calls`.

Defaults are 60 seconds, 100 actions, and 300 model calls; maxima are five minutes,
1,000 actions, and 10,000 model calls. Time includes pauses. The server retains up
to 64 active goals and 1,024 records/start receipts, with ten-minute terminal
retention. Progress includes phase, action/decision counts, model calls, and input
tokens. Cancellation and expiry stop execution; cleanup may take a native round
trip. If transport is lost, bounded actions and the native lease watchdog provide
the final stop. Unknown mutation outcomes require replanning, not replay.

Goals survive client disconnect/release within their original duration. They do
**not** survive a bridge restart; unknown goal IDs must be reconciled with character
status before starting new work. World generation changes require replanning.
They never automatically restart. The current MCP 2026-07-28 SDK removes the old
Tasks wire fields, so lifecycle operations are exposed by `agent_goal` itself.
Run `bun tests/bds/agent-goals.ts` for the MCP lifecycle and physical acceptance
suite on the local test stack (no paid model calls). Run `bun tests/bds/protect-goal.ts` for protection and inventory acceptance; `bun tests/bds/protect-wave.ts` measures a hostile encounter. Both protection suites now require real Jev credentials in the bridge and spend API credits. The opt-in `tests/bds/protect-jev-eval.ts` compares real Jev batches with sequential questions using `TYPESAFE_API_KEY`; it spends API credits.

### Optional standalone Jev character controller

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
[evaluation report](docs/jev-evaluation.md) describes the motivation and baseline.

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

## Agent development setup

Shared repository instructions live in [AGENTS.md](AGENTS.md). Project skills
live in [`.agents/skills/`](.agents/skills/), which Codex discovers automatically.
Claude Code uses the same files through the relative `.claude/skills` symlink.
Edit skills at their canonical `.agents/skills/` paths. Archived evaluation runs
and skill snapshots live in `.agents/skill-evals/`, outside skill discovery.

Start your harness from this repository. If you use the local `codex-work`
wrapper, a read-only discovery smoke test is:

```bash
codex-work exec --ephemeral --sandbox read-only \
  'Without using tools, list the project skills available in your startup context and summarize the repository instructions from AGENTS.md.'
```

## Available Tools

The full `/mcp` endpoint registers 22 tools; `/mcp/agent` registers `agent`, `agent_goal`, `observe`, and gameplay-only `jobs`. There is no legacy alias mode.

### Core Tools

- `agent` - Named simulated players: create, list, join, rename, appearance, status, inventory inspection, navigation, movement, turn, jump, equip, mine, place, interact, use, attack, stop, respawn and gameplay batch; admin-only leave/remove and spawn overrides
- `agent_goal` - Bounded follow, farm, retreat, protect and hunt goals, with ownership, progress and cancellation
- `player` - Player management (location, items, abilities)
- `blocks` - Typed block placement and fills, with explicit permutation states and placement modes
- `world` - Time, weather, online players, connection information and chat
- `camera` - In-game viewpoints and fades for explicitly selected players (`player_name`, `players`, or `all_players:true`)
- `system` - Scoreboard and UI display
- `minecraft_wiki` - Wiki search
- `sequence` - Multi-tool chaining execution
- `scan` - Three focused actions: `survey` maps terrain and proposes unvalidated sites; `inspect` renders an exact volume or historical snapshot; `validate_site` freshly checks clearance, support, and neighbor exclusions. Candidate IDs label heuristic surface groups, not verified buildings. See [terrain inspection](#terrain-inspection).
- `look` - First-person view: what a player standing somewhere would see (from a player's eyes or any point; sees through glass, marks visible mobs)
- `effects` - Apply/query/remove status effects on a player
- `entities` - Query/filter/remove/tag entities; `op:"spawn"` arranges mobs in a ring, grid or scatter pattern
- `block_query` - `get` reads one block, `find` locates a block type, and `read` returns an exact bounded volume with full permutation states and explicit coverage.
- `biome` - Locate the nearest biome by name (from the world seed, so unexplored chunks work), read the biome at a point, or list biome ids. Read-only; it never moves players
- `sounds` - Play a sound to a player or at a world location
- `persistent_data` - Read/write key-value data that persists in the world save

### Construction and commands

- `build_shape` - Cube, line, sphere, cylinder, ellipsoid, torus, helix, Bezier curve, paraboloid and hyperboloid. Use `action:"describe"` with a `shape` to retrieve its parameter schema, then pass those parameters in `params` to build. Existing geometry, optimization and chunk-loading behavior is retained.
- `schematic` - Place multi-material structures from regions or compressed voxels, including block states. `action:"capture"` exports a bounded volume; pass its `data.result` back with a new `origin` to copy it.
- `execute_command` - Execute a single raw command, preserving failures and success counts.
- `batch` - Execute multiple raw commands with native scheduling, loading assistance, and failure summaries.
- `jobs` - Stream large ordered operation sets with progress, bounded buffers, cancellation, and reconnectable receipts.

### Terrain inspection

Use one survey to identify the reference and choose a candidate lot, then validate
that lot immediately before building. Inspect only when an extent or obstruction
is unresolved. All bounds are inclusive integers; the current API supports
`minecraft:overworld` only.

```json
{"tool":"scan","arguments":{"action":"survey","bounds":{"min":{"x":-16,"z":-16},"max":{"x":24,"z":24}},"footprint":{"width":9,"depth":9,"height":7}}}
{"tool":"scan","arguments":{"action":"inspect","snapshot_id":"<survey snapshot_id>","candidate_id":"candidate-1","render":{"views":["iso","top"]}}}
{"tool":"scan","arguments":{"action":"validate_site","bounds":{"min":{"x":12,"y":64,"z":0},"max":{"x":20,"y":70,"z":8}},"exclude":[{"min":{"x":0,"y":64,"z":0},"max":{"x":8,"y":72,"z":8}}],"setback":3}}
```

The coordinates above are examples: use the observed ground height and the
neighbor's confirmed bounds. Survey can also use `target:{x,z}` or
`target:{player_name}` with `radius` (default 16). There is no implicit player
fallback. Supply `reference`, `side`, and `setback` to constrain survey proposals.
Candidate IDs label connected surface groups; paths, touching roofs and natural
building materials can make grouping ambiguous. Candidates are not guaranteed
whole-building bounds. Proposed sites remain unvalidated.

`validate_site` checks every cell in the build envelope, an optional `clearance`
margin around its sides and top, and full-block support immediately beneath its
footprint. The floor belongs inside the envelope and must currently be air.
Exclusions use horizontal spacing: `setback:3` requires three empty columns
between inclusive rectangles (including diagonal separation). Results are
`clear`, `blocked`, or `unknown`; incomplete required-cell coverage never
establishes clearance. `readCoverage` separately describes the enclosing read
box, including unused cells beneath the surrounding clearance margin.
Conservative support recognition can reject unfamiliar blocks. A clear result
is an observation, not a reservation or a guarantee against subsequent edits.

`inspect` accepts exact 3D `bounds`, or a `snapshot_id` for another view without
another world read. Set `render.views` (up to four), `render.cut_y`, and
`render.format` (`image`, `text`, or `plans`). Survey supports `image` or `text`
and terrain views. Snapshots are historical, scoped to their caller, limited to
16 entries / 131,072 cells, and expire after 30 seconds. Candidate inspection
reads a fresh inferred volume; site validation always reads fresh. Responses
include capture intervals and coverage. Unread voxels are magenta in images
and `!` in text plans.

Surveys read at most 4,096 columns; volume reads and site checks read at most
32,768 cells, at full resolution. Loaded areas need no temporary ticking area
or loading delay; incomplete reads retry only missing samples. Use
`block_query op:"read"` for exact cells/states and `schematic action:"capture"`
for copying. Large exact exports may omit `cells` or `regions`, with truncation
flags; the compressed voxel representation remains complete, using `skip` for
unknown or filtered cells and explicit air for known empty cells.

### Migrating callers

The old scan actions and flat coordinate arguments have been removed:

| Previous call                | Replacement                                        |
| ---------------------------- | -------------------------------------------------- |
| `scan heightmap`             | `scan survey` with 2D bounds                       |
| `scan structure`             | `scan inspect` with 3D bounds and `render` options |
| `scan probe` / `scan column` | `block_query read` with 3D bounds                  |
| `scan probe` for copying     | `schematic capture` with 3D bounds                 |

Legacy `coarse`, `analysis`, `ascii`, `detail`, and `image` arguments are rejected.
Use `render.format` and bounded full-resolution sections. Schematic placement
still accepts the existing payload without an `action`, or `action:"place"`.

The separate `build_*` tools, `spawn`, `send_message`, and `world` action `run_command` have been removed. Update callers as follows:

```json
{"tool":"build_shape","arguments":{"shape":"sphere","params":{"centerX":0,"centerY":70,"centerZ":0,"radius":4,"material":"stone"}}}
{"tool":"entities","arguments":{"op":"spawn","entityType":"cow","count":3,"x":0,"y":64,"z":0,"pattern":"ring","radius":4}}
{"tool":"world","arguments":{"action":"send_message","message":"Hello!"}}
{"tool":"execute_command","arguments":{"command":"time set day"}}
```

For targeted chat, use `player` action `send_message` or `world` action
`send_message` with `target`. New sequences should use `{tool,arguments}`;
legacy `{tool,type,...parameters}` calls remain supported. See the input and
result contracts below before migrating automation.

### Input and execution contracts

Use `tools/list` as the input reference. `agent`, `jobs`, `agent_goal`, `observe`,
`persistent_data`, `blocks`, and `camera` publish their strict execution schemas,
including action-specific required fields and selector alternatives. Unknown or
mixed-action fields are rejected. `sequence` validates every child against that
tool's registered schema before executing the first step; this validates input,
not whether the world will still satisfy the operation when it runs.

Agent actions and goals require exactly one character selector where applicable;
batch/job steps have typed physical-action bodies and cannot inject another
character or request ID. Gameplay discovery omits privileged lifecycle actions,
spawn overrides and command jobs. Goal starts expose their model, behavior and
limit constraints; detailed policy help is available at
`minecraft://help/agent-goal` on both endpoints.

`persistent_data` accepts strings, finite numbers, booleans and JSON values.
Player scope requires `player`; world scope rejects it. `get`, `set` and `delete`
require `key`; only `set` accepts `value`. Objects/arrays are serialized to JSON,
and values above 32 KiB are rejected before a sequence starts.

Block edits take a plain `block_id` and a separate typed `states` map. Inline
state syntax in `block_id` is rejected. `set_block` supports `replace`, `keep`
and `destroy`; `fill_area` additionally supports `hollow` and `outline`.
`keep` preserves non-air blocks, `destroy` drops replaced blocks, `hollow` clears
the interior, and `outline` preserves it. Coordinates are integers, Y is
−64..319, and fills cover at most 32,768 inclusive cells in either corner order.
For example:

```json
{
  "action": "set_block",
  "x": 0,
  "y": 64,
  "z": 0,
  "block_id": "oak_log",
  "states": { "pillar_axis": "x" },
  "mode": "keep"
}
```

Camera calls require exactly one of `player_name`, `players` or
`all_players:true`. The last option snapshots the currently online players;
there is no implicit broadcast. A new operation supersedes earlier timers only
for its selected players. Animated calls and camera sequences clear their view
by default; `auto_clear:false` retains it. `reset` clears the view; restoring
movement or camera-input permissions requires the corresponding `set_mode`.

```json
{
  "action": "smooth_move",
  "player_name": "ExactPlayerName",
  "x": 0,
  "y": 70,
  "z": 0,
  "look_at_x": 0,
  "look_at_y": 64,
  "look_at_z": 4,
  "duration": 2
}
```

Cross-tool sequences accept 1–100 calls and standalone waits:

```json
{
  "steps": [
    {
      "tool": "blocks",
      "arguments": {
        "action": "set_block",
        "x": 0,
        "y": 64,
        "z": 0,
        "block_id": "stone"
      }
    },
    { "type": "wait", "wait_time": 0.5 },
    {
      "tool": "block_query",
      "arguments": { "op": "get", "x": 0, "y": 64, "z": 0 }
    }
  ]
}
```

In legacy calls, `type` supplies the tool's `action`/`op`; tools without one use
`type:"execute"`. Keep `wait_time`, `on_error` and `retry_count` outside
`arguments`. Waits are 0–60 seconds; retry counts are 1–10 additional attempts.
Failures stop by default. `on_error:"continue"` keeps going but the overall result
still fails. Cancellation stops subsequent calls, waits and retries, and preserves
completed results. Nested cross-tool and tool-local sequences are rejected;
`agent.batch` remains available.

**Never replay an unknown mutation outcome.** `outcome:"unknown"` or
`retryable:false` prevents sequence retries even when `on_error:"retry"` is set.
Inspect status or read the world to reconcile what happened. Cancellation cannot
undo an already executed mutation. An absent retry flag does not establish that
repeating a mutation is safe; preserve documented agent/job retry identifiers.

### Results and resources

Tool execution returns one JSON envelope as both `structuredContent` and the
first text content block. Parse the text as JSON when structured output is
unavailable. The common fields are `success`, optional `message`, `data`, `error`,
`code`, `outcome`, `retryable`, and `delivery`; MCP `isError` reflects `success`.
Images are separate content blocks. SDK input errors occur before tool execution
and may use the SDK's validation-error format.

The inline JSON threshold is 32 KiB per envelope; the same JSON is carried in both
text and structured output, so this is not a 32 KiB limit on the whole response.
At most four images totaling 2 MiB of base64 text are included inline. Larger
results return `delivery` metadata and, when retained, a resource link. Read its
index, concatenate the JSON page `chunk` strings by following `next`, then parse
the assembled JSON. Images have separate indexed URIs.

Retention is best effort: at most 16 results and 32 MiB across the bridge, for up
to five minutes. The shared FIFO can evict an older result earlier, including
when another principal produces large results. Result resources enforce the
original authenticated role and principal; a controller ID is not an access
boundary. Oversized results that cannot be retained report `delivery` as
unavailable. Fetch promptly and never rerun a mutation to retrieve its details.

| Resource                                      | Access                | Use                                                                                                 |
| --------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------- |
| `minecraft://help/agent-goal`                 | Both roles            | Goal policies and constraints                                                                       |
| `minecraft://results/{id}/{part}`             | Owning role/principal | Exact JSON pages and images from a returned result link                                             |
| `minecraft://blocks/{block}`                  | Admin                 | Runtime block defaults and valid state values                                                       |
| `minecraft://block-catalog/{prefix}/{offset}` | Admin                 | Search block IDs by substring, 64 per page; `_` means all IDs, start at `0` and follow `nextOffset` |
| `minecraft://diagnostics/tools`               | Admin                 | Per-operation calls, failures, response bytes and recent latency                                    |

Diagnostics retain no arguments, identities or result payloads. Counts cover
handlers that ran; SDK input rejections are excluded. For implementation details,
see [tool and resource architecture](docs/architecture.md).

Unsupported player ping, Xbox ID, UUID and device ID are reported as `null`, as are unmeasured world latency and player capacity. `uniqueId` remains the scripting entity ID.

## Usage Examples

### Basic Usage

Just talk naturally to the AI assistant:

```
Tell me my current coordinates
→ Gets player position

Place a diamond block in front of me
→ Places block

Build a glass dome with radius 10
→ Sphere building (hollow)

Create a spiral staircase with stone bricks
→ Helix building

How many villagers are nearby?
→ Entity search
```

### Complex Building

```
I want to build a castle
→ AI automatically combines multiple tools to build

Create a smooth bridge using bezier curves
→ Natural curved bridge with bezier tool

Make it night and start raining
→ World control (time & weather)
```

### Automatic Error Correction

```
User: "Place a daimond_block"
System: ❌ Unknown block: minecraft:daimond_block
        💡 Use the minecraft_wiki tool to search for valid block IDs

AI: Let me search the wiki for the correct ID...
    → Automatically searches for and corrects to "diamond_block"
```

## Development

This project is **pure ESM** (`"type": "module"`) and runs on the **Bun** runtime.

```bash
bun run dev      # run TypeScript source directly (no build step)
bun run build    # type-check + emit ESM to dist/ via tsc
bun start        # run the compiled dist/server-pack.js
bun test         # run the test suite
```

### Real-Bedrock test profiles

Use the [local-test-world skill](.agents/skills/local-test-world/SKILL.md) for
native validation on a disposable world. Rebuild the pack after source edits.
The [suite manifest](tests/bds/suite-manifest.ts) declares `core`, `agents`,
`recovery` and `goals` profiles with their prerequisites:

- `core`: basic checks, standard scene, scan, tool catalog, block contracts and resources.
- `agents`: named players, restricted access and camera targeting; requires the bridge's `MCP_AGENT_MODE=manual` and the test credentials described above.
- `recovery`: modern transport and jobs restart checks; also requires host Docker access.
- `goals`: goal scenarios; consult the fixture's model configuration before selecting it.

Against an already running disposable stack:

```sh
BDS_TEST_PROFILES=core bun tests/bds/run-suites.ts
# With manual agent mode and test credentials configured on the bridge:
BDS_TEST_PROFILES=core,agents bun tests/bds/run-suites.ts
```

`bun run test:bds:full` builds the disposable Compose stack, runs `core`, and
tears it down. Its network-player checks are optional by default; use
`BDS_REQUIRE_BOT=1 bun run test:bds:full` to fail if the bot cannot join. An
optional bot skip is not evidence that player checks passed. The suite runner
writes selected/not-selected outcomes to `BDS_SUITE_REPORT` (default
`/tmp/mcp-bds-suite-results.json` in the runner's environment); profile results
must be reported separately, and a core pass does not imply recovery or goal
coverage.

## VMware Fusion Bedrock Host

For console LAN discovery, run BDS inside a bridged Linux VM instead of
macOS/OrbStack NAT. The VM deployment uses `docker-compose.vmware.yml` with host
networking so BDS owns the VM's LAN `19132/udp` directly.

1. Create an Ubuntu VM in VMware Fusion.
2. Set the VM network adapter to **Bridged**, not NAT/shared.
3. Enable SSH in the VM. The scripts use your ssh agent/config; set `SSH_KEY`
   to use a specific private key.
4. From this Mac, deploy and start the stack:

```bash
tools/vmware-deploy.sh user@VM_IP
```

To create the bridged Ubuntu VM automatically first:

```bash
tools/vmware-create-vm.sh
tools/vmware-deploy.sh ubuntu@VM_IP
```

The script stops the local BDS container, copies the repo and world data, writes
the VM `.env`, installs Docker if needed, installs amd64 emulation on ARM Linux
VMs if needed, and starts:

```bash
docker compose -f docker-compose.vmware.yml up -d --build
```

After deployment, direct-connect Minecraft clients to `VM_IP:19132`. Consoles
should discover `Escorial` under Play -> Friends -> LAN Games when the VM is on
the same LAN.

For routine code/config updates after the VM exists:

```bash
tools/vmware-update.sh user@VM_IP   # or set VM_TARGET in .env
```

Use this when behavior-pack files changed so BDS reloads the pack:

```bash
RESTART_BDS=1 tools/vmware-update.sh user@VM_IP
```

Use the heavier `tools/vmware-deploy.sh` only for first-time setup or when
intentionally re-syncing world data from the Mac to the VM.

### Module conventions

`tsconfig.json` uses `"module"`/`"moduleResolution": "nodenext"`. Under ESM,
relative imports **must include an explicit extension**. Always use the `.js`
extension even though the source files are `.ts` — TypeScript and Bun both
resolve `./foo.js` to `./foo.ts`:

```ts
import { Thing } from "./thing.js"; // resolves thing.ts
import { util } from "../utils/geometry/index.js"; // directory → /index.js
```

CommonJS is **not supported**: no `require`, `module.exports`, `__dirname`, or
`__filename`. Use `import.meta.url` (and `fileURLToPath`) where a module path is
needed.

## Technical Specifications

- **Token Optimization**: Automatic data compression (98% reduction)
- **Error Auto-correction**: AI detects and fixes mistakes automatically
- **Multilingual**: Japanese/English support

## Requirements

- **Bun** 1.3.0 or higher
- **Minecraft Bedrock Edition** or **Education Edition**
- World with **cheats enabled**
- **MCP client** (e.g., Claude Desktop)

## License

GPL-3.0

## Acknowledgments

- [Model Context Protocol](https://modelcontextprotocol.io) - AI integration protocol specification
- [Anthropic](https://www.anthropic.com) - Claude AI and MCP TypeScript SDK

## Related Links

- [Official MCP Specification](https://modelcontextprotocol.io)
- [Minecraft Wiki](https://minecraft.wiki)

Run `bun tests/bds/mcp-modern.ts` against the disposable stack for modern SDK, idle recovery, control handoff, cancellation, and bridge-restart acceptance checks.

### Streaming large jobs from code

Use `MinecraftClient.jobs` when a script generates thousands of operations. The
`jobs` tool exposes `capabilities`, `create`, `append`, `seal`, `status`, `results`,
and `cancel`. Jobs live in the behavior pack independently of MCP requests and
controller connections. Acceptance is distinct from completion.

```ts
import { MinecraftClient } from "./src/client/minecraft-client.js";
import type { JobOperation } from "./src/client/jobs.js";

const client = new MinecraftClient({
  url: process.env.MCP_URL!, // /mcp or /mcp/agent
  token: process.env.MCP_BRIDGE_TOKEN!,
});
await client.connect();
try {
  // Create/join Builder through the agent tool first. The job acquires its
  // idle character exclusively; ordinary actions resume after the job ends.
  const job = await client.jobs.create({ kind: "agent", agent: "Builder" });
  console.log(job.key); // Save job_id + generation for reconnect/resume.
  function* steps(): Generator<JobOperation> {
    for (let i = 0; i < 10000; i++)
      yield {
        type: "agent",
        input: { action: "move", forward: 1, duration_ms: 50 },
      };
  }
  await job.write(steps(), { batchSize: 64, maxBufferedBatches: 4 });
  await job.seal();
  console.log(await job.wait()); // Inspect state, failed, skipped, failures.
} finally {
  await client.close();
}
```

Administrative jobs use `kind:"commands"`. Operations can be
`{type:"command",command:"..."}`, `{type:"set",position:{x,y,z},block:"stone"}`,
or `{type:"fill",from:{x,y,z},to:{x,y,z},block:"stone"}`. Typed block writes accept
`states`; fills are limited to 4,096 blocks per operation. The optional
`coalesceSets()` client generator compresses consecutive identical X-adjacent
sets into fills. Use it only where intermediate block updates do not matter.
Restricted credentials can submit only physical gameplay operations; jobs do not
bypass reach, inventory, movement, mining time, or character ownership.

The client accepts synchronous or asynchronous operation generators, uses one
ordered upload stream, and waits for buffer capacity. It retries identical
uploads after transport failures. Do not invoke multiple writers on one job.
Independent jobs may progress concurrently; character jobs claim one character
for their lifetime. Close/disconnect does **not** cancel a job: use `job.cancel()`.
An unsealed job with no requests for two minutes is cancelled automatically.

Limits: 100,000 operations/job, 1,024 operations/append, 4,096 buffered operations
and 1 MiB conservative encoded size/job, eight active jobs globally, 64 retained
jobs. A round-robin scheduler executes at most 64 operations or three milliseconds
per tick. The bridge also bounds pending transport work to 512 tasks / 8 MiB,
with a 2 MiB maximum task. One expensive Minecraft command cannot be preempted; use small typed
fills for predictable workloads. Polling, character lease heartbeats, and other
jobs continue between ticks. Native gameplay advances at its normal tick rate.

`results` returns a rolling 128-operation window with an `after` cursor and
`truncated` flag. Summaries retain exact tallies and the first 50 failures. Append
receipts retain 128 sequence/hash pairs; older append numbers are rejected,
never replayed. Terminal jobs remain queryable for ten minutes. Creation IDs
combine the `server_time` from `capabilities` with a UUID, preventing an expired
job ID from being reused. The TypeScript helper manages these details.

Jobs and receipts survive **bridge restarts**, but are not persisted across a
world/script restart. Save both fields of `job.key` and use
`client.jobs.resume(key)` after reconnecting. Continue the same operation plan
from `job.summary.accepted` (counted after any compression); do not upload already accepted operations as new
sequence numbers. A generation mismatch or missing job means the outcome is unknown; inspect the world rather than starting the
mutations again. No exactly-once guarantee is claimed across world crashes.

Native jobs incrementally load bounded regions for typed edits and absolute
`setblock`, `fill`, `clone`, and `summon` commands. A single operation may span at
most 64 chunks. Relative coordinates, nested `execute`, and structure commands
need caller-managed chunk loading. Areas acquired by a job are released when it
ends. Existing `batch` and internal command-building batches use the same native
scheduler while retaining their public limits and loading guards.

Job steps use bounded job receipts instead of consuming the ordinary character
request-ID history. The existing 64-step `agent batch` also shares its parent
receipt rather than consuming one history entry per child step. Ordinary standalone actions retain their existing retry
history bounds; use jobs for sustained streams.

Run `bun tests/bds/jobs.ts` against the local test stack for 1k/10k/50k command
benchmarks, non-idempotent retry and bridge-restart checks, cancellation, remote
block readback, restricted access, and 4,200 physical character steps. Results
are written to `/tmp/jobs-live-results.json`.
