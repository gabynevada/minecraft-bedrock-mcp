# Managed Agents

[Project overview](../README.md) · [Documentation index](README.md)

Managed Agents are named characters that you can direct with the `agent` tool
or assign [goals](agent-goals.md). To let an autonomous controller play
through one character’s eyes, use [`embodied_agent`](embodied-agents.md)
on the administrator endpoint. A standalone worker can also use
[Player Mode](player-mode.md).

The pack uses the experimental `@minecraft/server-gametest` module, tested on
BDS 1.26.70.3 with Beta APIs enabled. Deploy all compiled files in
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

One bridge serves three MCP connections to the same world:

| Endpoint                        | Credential                            | Tools                                                                   |
| ------------------------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| `/mcp`                          | `MCP_BRIDGE_TOKEN`                    | All 23 administrative tools                                             |
| `/mcp/agent`                    | A token from `MCP_AGENT_CREDENTIALS`  | `agent`, `agent_goal`, `observe`, and gameplay-only `jobs`              |
| [`/mcp/player`](player-mode.md) | A token from `MCP_PLAYER_CREDENTIALS` | First-person observations and controls for one bound survival character |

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

Observation uses the character's head position and facing. Turn the character
to change the view. Both image settings return the same native snapshot fields:
45 sampled block rays within 16 blocks (including block states), up to 32 visible
entities within 32 blocks (positions, distance and relative bearing), own inventory,
character state, generation/tick, and conservative forward/backward movement checks.
Samples use an 80° by 50° view; missing blocks or entities are **unknown**, not air
or proof that an area is safe. Block and entity data are visibility filtered; local
movement checks disclose only whether a short step is safe, including behind you.
`image:false` uses one fast native request. `image:true` (the default) adds a
schematic raycast image with an 80° horizontal FOV and 64-block range, then
captures a fresh native snapshot for action guards. `render.view` contains the
image's camera/crosshair/entity summary; `render.started_at`, `completed_at`
(Unix milliseconds) and `elapsed_ms` describe its capture window. Image batches
and the later snapshot are **not atomic**. Use top-level `generation` and `tick`
for guarded actions, not the image. An unavailable optional image is reported as
`render.status:"unavailable"` while preserving a successful native snapshot.

Image entity visibility uses
native visibility samples on entity bounds plus per-pixel model/block depth tests;
fully occluded entities are omitted, while exposed body parts remain visible.
Entity checks are conservative: glass or passable blocks can hide an entity
even where the block image shows through them. Views currently support only the
Overworld and do not simulate lighting/darkness. This is bounded geometric
perception, not a pixel-identical Minecraft client view.

See [character goals](agent-goals.md) and the [standalone controller](controller.md).
