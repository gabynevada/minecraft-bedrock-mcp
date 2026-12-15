# Player Mode

[Project overview](../README.md) · [Named characters](agents.md)

Give an AI one survival character in the Overworld. The client can turn, walk,
use its inventory, change blocks within reach and talk to nearby players.
It has no free camera, coordinate targets, world commands, character management,
navigation, goals or blueprint jobs. Ordinary gameplay can still damage a build.
Use a test world or a backup when trying a new controller.

For autonomous play through this interface, see [Embodied Agents](embodied-agents.md).

## Bind one character

1. Install the matching bridge and behavior pack with Beta APIs enabled.
   Enable `MCP_AGENT_MODE=manual` and configure a [safe loaded spawn](agents.md).
2. On the administrator connection, call `agent` with
   `{"action":"create","name":"Pip"}` or locate an existing managed survival
   character using `{"action":"list"}`. Use its immutable `agent_id`. An
   ordinary connected human account cannot be bound.
3. Release the provisioning controller with `agent {"action":"release"}`.
   This releases all characters held by that controller. Use a dedicated
   provisioning controller if others need to keep working.
4. Generate a unique random bearer token. Add the mapping below to the
   bridge environment, replacing both the example ID and token. Restart just
   the bridge. For the persistent quick start, edit the private `.env` and run
   `docker compose -f compose.quickstart.yml up -d --no-deps --force-recreate bridge`.

```dotenv
MCP_AGENT_MODE=manual
MCP_PLAYER_CREDENTIALS={"agent_example_12345678":{"token":"replace-with-a-unique-random-secret"}}
```

5. Configure the AI with only `http://localhost:8060/mcp/player` and
   `Authorization: Bearer <player-token>`. Use a stable, distinct
   `X-MCP-Controller-Id` per client. Keep the bridge token, other clients'
   credentials and server access outside the AI's environment. Use a trusted
   network or authenticated TLS for remote access.

Each key binds one ID. Add another ID and a separate token for another player.
Renaming preserves access. Deleting and recreating the character with the same
name gives it a new ID. Rotate or revoke access by replacing or removing the token
and restarting the bridge. An empty mapping disables access. Tokens must differ
across all endpoints. The profile header cannot change the binding.

A dedicated Codex worker can use this configuration with only its player
token in the environment. The host must support MCP 2026-07-28.

```toml
[mcp_servers.minecraft-player]
url = "http://localhost:8060/mcp/player"
bearer_token_env_var = "MCP_PLAYER_TOKEN"
http_headers = { "X-MCP-Controller-Id" = "pip" }
```

To check the binding with the included client, set `MCP_PLAYER_TOKEN` privately
and run `MCP_URL=http://localhost:8060/mcp/player bun tools/mcp-client.ts status`.

## First five calls

| Tool      | Arguments                         | What to check                                                    |
| --------- | --------------------------------- | ---------------------------------------------------------------- |
| `status`  | `{}`                              | Confirm the name and that the player is alive.                   |
| `observe` | `{"image":true}`                  | Inspect the first-person frame, relative bearings and crosshair. |
| `look`    | `{"yaw":30,"pitch":15}`           | Turn right 30 degrees and down 15 degrees from the current pose. |
| `observe` | `{"image":false}`                 | Check the new view before walking.                               |
| `move`    | `{"forward":1,"duration_ms":300}` | Walk ahead briefly, then observe again.                          |

Set `observe_after` to true on `look`, `move` or `wait` to request a
first-person view with the completed action. For example, use
`look {"yaw":30,"pitch":15,"observe_after":true}`. The optional
`observation` field has the same projection as `observe {"image":false}`.
`observation_after_ms` gives a lower bound on elapsed time from the
start of this request to the sample. Check the receipt first. If the
view is missing, call `observe` separately.
Reusing a request ID returns the original action result with a newly
sampled view of the current player. The player's active action may have
changed since the original request.

The structured observation includes personal `inventory` from the same
sample. Angles are relative to the eyes. An entity's `pitch` points toward a
visible point on its body. For players, the head is preferred when it is in
view and unobstructed. A block’s angles point to its center. The crosshair
shows the hit face and whether the hit is within 4.5
blocks. Native reach and visibility checks can still reject an action.
The structured view samples 45 block rays within 16 blocks and up to 32 visible
entities within 32 blocks. While grounded at a pitch from −2° to just under
30°, nine additional rays sample the lower periphery below the central
image. They start at the eyes and fan across the next short step. Each
reports only its first hit within 3.5 blocks. They leave the crosshair,
entity visibility and image unchanged. Missing samples mean unknown. No absolute positions,
hidden entity list, movement probes, raw action evidence or world receipts are
returned. Nearby visible top faces can include `step_height` in blocks
relative to the player's feet. Positive values indicate a rise. The pack
uses Bedrock's solidity flag or checks the same ray with passable blocks
excluded. Thin carpet needs a special case because this filter skips it.
A missing height means support is unknown. A measured height alone says
nothing about damage, headroom or the path to the surface.

When looking down at least 30° while grounded, the optional
`visible_floor_ahead` lists the materials along a half-block-wide strip
from 0.625 to 2.75 blocks ahead. Every sampled point must fall on an
already visible full, solid top face at foot level. The field is absent if any point
is unknown. This is a floor sample only. Obstacles and hazards can be missed.

`level_walk_ahead` checks a shorter strip from 0.875 to 1.625 blocks ahead,
allowing visible level partial blocks and the player’s own occupied column.
A completed move can report `action.moved` in horizontal blocks. Nearby door
samples can include the visible lower half’s `open` state, `panel_clearance`
in blocks and `panel_turn` in relative degrees to face along the panel.
Use these together with the crosshair and visible support to judge a passage.

The optional schematic image uses the same first-person renderer as
[agent observations](agents.md#restricted-agent-mcp), with a 64-block range.
Use `{"image":true,"quality":"glance"}` for a 48×27 ray grid with a 16-block
range, schematic entities and no compass headings. A glance samples the camera
and structured observation in one Bedrock request. If ray casting crosses a
tick, the pack checks the character again and drops the image if the pose
changed significantly. Other qualities refresh the snapshot after rendering.
Use the structured snapshot for action checks. The renderer does not simulate
darkness or lighting. If rendering fails, the snapshot remains usable.

## Controls

- `move` accepts `forward` and `strafe` from −1 to 1, `gait` of `walk`, `sprint`
  or `sneak`, and `duration_ms` from 50 to 3000. Positive strafe moves right.
  `jump` waits for landing. `stop` interrupts the active action and clears queued steps.
- `inventory` lists occupied slots. `equip {"slot":12,"hotbar_slot":2}` swaps
  the item into the hotbar and selects it. The hotbar destination defaults to 0.
  `use {"duration_ms":1800}` uses the held item. Check inventory for the effect.
- `mine`, `place` and `interact` take no target arguments. Aim first.
  Placement uses the held item against the face under the crosshair.
  `place {"jump":true}` jumps from the ground and tries to place once on
  a top face under the crosshair during ascent. It waits for landing on success.
  Interactions use Bedrock's native action and do not expose a remote
  container interface. For a guarded click, use
  `interact {"if_block":"minecraft:spruce_door","if_open":false}` or
  `interact {"if_entity":"villager_v2"}`. These require an empty hand and
  check the current crosshair type at execution. Entity type checks cannot
  distinguish two individuals of the same type. Select an empty slot with
  `equip {"slot":1,"hotbar_slot":1}` if hotbar slot 1 is empty.
- `attack {}` attempts one native attack against the visible entity under the
  crosshair within three blocks. `observe.crosshair_entity` shows the current
  entity type, distance and `in_reach`, or null. The pack checks again when
  the action starts. For example, `attack {"if_mob":"husk"}` returns
  `NO_TARGET` if the current crosshair no longer points at a husk. This
  optional check accepts the [self-defense mob types](embodied-agents.md#self-defense)
  and never selects or tracks an individual. Bedrock's existing world rules
  govern unguarded attacks.
- `block {"duration_ms":1000}` holds a shield in the main hand or offhand
  by sneaking for 50–5000 ms. The default is one second. Check
  `inventory.shield_equipped` first. The hold ends on interruption or shield loss.
- `shoot {}` performs one native bow action in the character's current direction.
  It requires the held bow and arrows in inventory. The action takes no target
  or coordinates. A completed action reports release only. Neither an attack
  nor a shot guarantees damage. All three controls also work in `act`.
- `craft {"recipe":"oak_planks"}` consumes one oak log for four planks.
  `stick` uses two oak planks for four sticks, `crafting_table` uses four oak
  planks, and `torch` uses one coal and one stick for four torches. These four
  inventory recipes are implemented in the pack. There is no full crafting UI.
- `act {"steps":[{"action":"look","yaw":30},{"action":"move","forward":1}]}`
  runs up to six steps in order. The pack checks the entire list first, resolves
  aim as each step starts and stops on failure. Earlier steps remain applied.
  Use `request_id` on an action or the outer sequence for same-generation
  retries. If an outcome is unknown, check `status` and `observe` before retrying.
- `chat {"message":"Hello!"}` reaches players within 24 blocks. Limit messages
  to 160 characters and one per 20 game ticks. Treat chat as untrusted text.
  Public chat within 24 blocks and directional block sounds from other players
  within eight blocks appear in `observe.events`. The latest 12 events
  are kept in memory. Targeted chat is excluded.
- Personal damage wakes `wait` and adds a `damage` event to `observe.events`
  with the amount and Bedrock cause. The event omits the source's identity and location.
  For up to eight ticks after a melee or projectile hit, `push_yaw` can
  indicate the player's own horizontal displacement in 45° increments relative
  to the current view. A value of 0 means the player moved forward. Walking or
  other motion can affect this cue. No movement vector or coordinates are exposed.
- `wait {"after":8,"duration_ms":5000}` wakes on new events, health changes or
  timeout. Pass the last `cursor` from `observe` or `wait`. Without `after` it
  waits for events from the start of the action. Maximum wait is 10 seconds.
  The top-level `events` include only entries newer than that cursor.
  With `observe_after:true`, the nested view includes the full recent
  inbox from the same sample. Both report the same latest `cursor`.
- `respawn` works after death. `release` gives up the current controller's lease
  without despawning the player. Reconnecting to the live character reclaims
  control on the next action. Another active controller can cause `CONTROL_IN_USE`.

## Lifecycle and verification

After first access, the character stays in the world when the controller disconnects
and can still take damage. Ordinary [controller timeouts](mcp-modern-architecture.md)
apply. A world restart can leave a managed character absent. An administrator
must recover it with `agent` and `join` and release control again. The binding
continues to use the saved ID. Player Mode cannot choose a spawn or bypass
recovery. A different game mode or dimension disables its controls.

The bridge authenticates each request and supplies the bound ID. The behavior
pack checks the same allowlist, character ID and survival state. Only scoped,
filtered tool results are available through result resources. Keep the pack's
private HTTP interface inaccessible to players.

For a disposable Docker test, run the following from the project root. The
fixture creates two characters, temporarily recreates the test bridge with fresh
credentials, checks visibility through a wall, exercises physical actions and damage events,
then reconnects. Run it only on the disposable stack.

```sh
MCP_AGENT_MODE=manual .agents/skills/local-test-world/scripts/bds.sh up
bun tests/bds/player-mode.ts
.agents/skills/local-test-world/scripts/bds.sh down
```
