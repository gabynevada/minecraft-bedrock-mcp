# Embodied Agents

An Embodied Agent plays autonomously through [Player Mode](player-mode.md).
Each local controller has one survival character and can act only through
that character's first-person controls.

The controller sends the character's view, personal inventory, recent
experience, plan and permitted choices to TypeSafe. Jev selects a skill
or requests help. The controller validates the choice, issues a Player Mode
action and checks its receipt. The behavior pack enforces reach, visibility
and survival mode.

Use matching versions of the controller, bridge and behavior pack. The
controller expects personal inventory in every structured observation and
requests a fresh first-person view with each `look`, `move` and `wait`.
It checks identity, lifecycle and active controls before using that view.
`inline_observations` counts views consumed from completed actions.

The 1.5-second freshness window includes the time to request and return
the sample. The controller discounts only the time the bridge measured
before the request that produced it. A wait can wake early, so the
requested wait duration cannot establish the age of the view.
Missing, malformed or expired views trigger a separate read. Attacks
still get a separate observation to check the scene after the hit.

## Start from the administrator MCP

Set `MCP_AGENT_MODE=manual` and configure a [safe, loaded spawn](agents.md)
in the Overworld. Keep the selected profile in survival mode. Supply
`TYPESAFE_API_KEY` privately to the bridge for Jev decisions. Apply the
configuration once. The bridge can then create and run multiple players
without generating bearer tokens or restarting between characters.

On `/mcp`, call `embodied_agent` with a short plan. Each model request
can cost credits. This example permits up to four requests.

```json
{
  "action": "create",
  "name": "Pip",
  "intent": "Stay with Kai and Sam. Look for them if we get separated.",
  "players": ["Kai", "Sam"],
  "max_actions": 4,
  "max_model_calls": 4,
  "request_id": "pip-first-trip"
}
```

Save the returned `agent_id`. A successful launch returns immediately.
Use `{"action":"status","agent_id":"agent_example_12345678"}` with your
actual ID to check the outcome. Only administrator clients can manage runs.
Each hosted worker uses the Player Mode tools for exactly one character.
The bridge shares Jev request capacity across controllers.

| Action      | Behavior                                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create`    | Provision a named character and start a bounded plan.                                                                                                                                            |
| `start`     | Start a plan on an existing live character by `agent_id`. It must be idle and available to this administrator.                                                                                   |
| `list`      | Show the latest run per supervised character in this bridge process, including finished runs.                                                                                                    |
| `status`    | Show the current plan, run ID, state and progress. A running controller reports the latest sampled health when available. A finished run includes its final `result` with usage and stop reason. |
| `observe`   | Read a fresh first-person `view` and `inventory` without taking control. Nearby chat is untrusted.                                                                                               |
| `pause`     | Cancel a pending decision, drain dispatched actions and hold the lease. The character stays vulnerable and the time limit keeps running.                                                         |
| `resume`    | Recheck the scene and continue the same run with its remaining budgets.                                                                                                                          |
| `intent`    | Replace the current plan with a new `intent`. Supply the roster, permissions and budgets again.                                                                                                  |
| `objective` | End the current run and launch a fresh plan with a required `objective`. Set permissions and budgets again.                                                                                      |
| `stop`      | End the run and release its lease. The character stays in the world.                                                                                                                             |
| `remove`    | Stop the worker, delete the character and its equipment, and clear hosted memory. Check `memory_removed` for file cleanup.                                                                       |

All actions except `create` and `list` take `agent_id`. Pass plan fields at
the top level for `create`, `start`, `intent` and `objective`. Use a unique `request_id`
for each of these operations. Identical retries return the original response
for ten minutes within the same bridge process. Check `status` for fresh
progress. If a handoff fails after creation, use the returned ID to inspect
the character and retry with `start`. A zero model budget works without a
key and ends at the first decision requiring Jev.

Runs survive the initiating MCP client disconnecting. A world disconnect
ends active runs. A bridge restart clears run status and retry history.
Use `agent` with `{"action":"list"}` to recover IDs and `join` for an absent
character before calling `embodied_agent` with `start`. No paid runs restart
automatically. Hosted memory files use `hosted-<sha256 of agent_id>.json`
under `JEV_MEMORY_DIR` or `~/.bedrock-mcp/players`. The persistent Compose configurations mount
`.local/players` for persistence. Keep this directory private and separate
per world. If a pending receipt blocks a run, reconcile the action before
archiving the file as described under [recovery](#limits-and-recovery).

## Choose a task or an ongoing role

The default `mode` is `"task"`. Use it for a request such as “Find Kai and
announce when you see them.” Choose `"role"` for an ongoing assignment.
A role requires a free-form `intent` and accepts no fixed objective.
Finding Kai, reaching the group or opening a door can change Pip’s next
goal. Only a task can finish on a sighting or a milestone.

```json
{
  "action": "start",
  "agent_id": "agent_example_12345678",
  "mode": "role",
  "intent": "Be Kai’s adventure companion. Use your judgment to help along the way.",
  "players": ["Kai"],
  "permissions": { "doors": true },
  "vision": "auto",
  "duration_ms": 300000,
  "max_model_calls": 48
}
```

Use the same plan fields on `create` or the standalone CLI. Repeat
`"mode": "role"` when replacing an intent. Each role ends on stop, a
limit, or a failure that needs intervention. Roles never restart themselves.

Jev selects a strategy. During steady travel or watch, Pip normally reviews
it after ten seconds. A one-off skill generally leads to a five-second watch.
New requests, injuries, lost contact or a blocked route can change the next
step sooner. A role keeps observing while Jev decides, even with self-defense
disabled. It discards answers that no longer fit the scene.

- Pip can follow, hold nearby, sweep for a lost companion and resume
  following within one decision. A failed approach can prompt a side
  inspection, a short detour on visible support and a turn back. Permitted
  doors can be opened on the way. Every step uses current Player Mode evidence.
- Pip can select and eat available food when hungry. With chat enabled, Pip
  can answer requests and warn visible companions about nearby dangerous
  terrain. Warnings have a one-minute cooldown. Pip cannot read another
  player’s health or inventory.
- If Jev requests help, Pip watches and checks again after five seconds,
  then ten. After three consecutive requests for help, Pip waits for a
  relevant change before consulting Jev again. This uses the same budgets.
  Death, disconnection and unknown action results still stop the run.

Check `current_goal`, `recent_goals` and `milestones` for progress. The
`role` section of status and the result includes the strategy, review reason,
local actions and recoveries. `contacts` shows visible names, distances and
distance changes since the previous sample. `lost_contact` lists recently
missing names. These and the current strategy are local to the run.
Historical sightings of doors, stairs, hazards and resources describe past
views and cannot authorize movement.

## Give the agent an intent

Pass up to 300 characters in `intent` and omit `objective` for adaptive play.
Jev picks a short-term goal and its next permitted step in one decision.
For example, Pip can switch from following to searching, defend against a
nearby mob, then resume looking for the group. The controller rechecks the
scene and the selected players before acting. Each run shares one set of
time, action and request limits across all goals.

To change Pip's assignment, use the ID returned by `create`. This starts a
new run on the same character and keeps its local history.

```json
{
  "action": "intent",
  "agent_id": "agent_example_12345678",
  "intent": "Find Kai, announce when you see them, then finish.",
  "players": ["Kai"],
  "permissions": { "chat": true },
  "max_model_calls": 12,
  "request_id": "pip-find-kai"
}
```

- **Following.** Supply `players` with one to eight unique display names to
  identify companions. Matching ignores case. Without a roster, Pip can
  recognize names mentioned in the intent once witnessed. If no names match,
  Pip can adopt a visible group of at least two players when it chooses to
  follow. Use an explicit roster to avoid following bystanders. Pip looks
  toward the visible members and takes short steps when there is clear
  footing and every visible member is more than four blocks away. Pip walks
  on a visible level strip and can sprint to catch up on a longer clear
  stretch. Shorter or uneven footing can still require sneaking.
  On level ground Pip looks ahead. When close, Pip looks toward the
  companions’ visible faces. After five quiet seconds a companion in role
  mode can glance 16° to one side, then turn back using the latest sighting.
  These glances keep the group in view and pause around hazards or mobs.
  A doorway or uncertain landing can prompt a downward look. Pip checks
  the new view before stepping and looks up again on clear level ground.
  The controller checks visible support relative to Pip’s feet, allowing
  rises up to 0.6 blocks and drops up to one block. Larger descents within
  this range require looking down at the landing. Nearby hazards still
  block movement, even when their tops support a player.
- **Searching.** Pip can check a recent direction, scan up to six sectors,
  inspect footing and explore farther. Only a visible player with an
  unambiguous matching name can be confirmed. Chat, named mobs and old
  sightings cannot establish a find. A one-time search for one named player
  can end with `PLAYER_FOUND` and `found_player`. Pip has no hidden player
  positions or long-range pathfinding. Searching never authorizes PvP.
- **Permissions.** Mining, construction and chat require `permissions.mining`,
  `permissions.building` and `permissions.chat`, respectively. Chat enables
  nearby callouts, replies and announcements using fixed phrases.
  `permissions.combat` enables local mob self-defense and defaults to true
  for adaptive play. Set it to false to disable defense. Use either
  `permissions` or the individual flags described below in a plan.
- **Progress.** Check `current_goal`, `last_skill`, `recent_goals` (up to
  eight changes) and `milestones` in a running status or the final `result`.
  Ongoing tasks normally run until stopped or limited. After verified oak
  pickup, crafting, eating, shelter construction, opening a passage or a
  native interaction receipt, Jev can decide that a
  one-time intent is satisfied and return `INTENT_SATISFIED`. This is a
  model judgment about the recorded milestones. Use a fixed objective when
  you need its specific completion check.

## First-person vision and interactions

For example, to let a companion follow through a closed door, call
`embodied_agent` with the character’s ID and this plan.

```json
{
  "action": "intent",
  "agent_id": "agent_example_12345678",
  "intent": "Follow Kai inside. Open the door if it blocks the way and wait nearby.",
  "players": ["Kai"],
  "vision": "auto",
  "permissions": { "doors": true },
  "max_actions": 24,
  "max_model_calls": 12
}
```

`vision` defaults to `"off"`. With `"auto"`, the controller can send Jev a
short-range schematic PNG alongside structured observations at doorways,
during recovery, for interactions or when a route needs inspection. The
image can include visible players and labels. TypeSafe’s experimental image
support may add cost and latency. The controller keeps images out of its
journal. With a model budget, the first observation can include a picture
in the same Bedrock request. The controller discards it if the scene does
not need one. Later captures require a reason and a four-second cooldown.
No images carry over between decisions. Threats take priority and fresh
structured observations still guard actions. A missing picture or a capture
that exceeds 600 ms falls back to text. If Jev rejects an image request, the controller
disables pictures for that run and retries within the remaining call budget.
See `vision_attempts`, `vision_requests` and `vision_disabled` in status.

Interactions require an intent and explicit permission. `permissions.doors`
allows opening reachable non-iron doors and fence gates with an empty hand.
`permissions.interact` also allows buttons, levers, selected containers,
crafting tables and some passive entities. Set `doors: false` to exclude
doors even with broader interaction enabled. The controller can select
an empty hotbar slot first. Bedrock checks the crosshair at execution and
verifies a door changed state. A native interaction receipt alone gives
no assurance of item transfer, trade or other UI effects.

In task mode one follow decision can cover up to four more looks or steps within three
seconds. Every step requires a fresh view of the same companions and the
route. A pause, nearby door, threat, change of companions or failed move
ends the continuation. Jev sees up to five recent turns and moves with
measured horizontal displacement when available. After a stall it can
inspect either side and try a short detour on checked ground. Status reports
`follow_continuations` and `blocked_moves`.

## Start a standalone controller

1. Install the matching bridge and pack. Follow [Player Mode](player-mode.md)
   to provision a managed character, bind its immutable ID to a unique player
   token and release the provisioning controller.
2. Give the worker only `MCP_PLAYER_TOKEN` and `TYPESAFE_API_KEY` through
   its private environment. The endpoint defaults to
   `http://localhost:8060/mcp/player`. Set `MCP_PLAYER_URL` to the player
   endpoint on your bridge for remote play. Use authenticated TLS or a
   trusted network. `TYPESAFE_MODEL` defaults to `jev-1.14.0`.
3. Start with a short exploration run. A real run spends model credits and
   can move the character or consume food. Ctrl+C stops new decisions. An
   action already in flight may finish before the controller releases control.

```sh
bun run agent:embodied '{"objective":"explore","max_actions":8,"max_model_calls":8}'
```

The previous `bun run player:jev` command uses the same controller, credentials
and memory files. TypeScript callers can import `EmbodiedAgentController` from
[`src/controller/embodied/controller.ts`](../src/controller/embodied/controller.ts).
The previous `PlayerController` import still works.

For a building trial, start centered on a flat grass block facing a cardinal
direction with space on all sides and overhead. Supply two oak logs or eight
planks in a single stack. Use a disposable world. The worker can change
existing structures when mining or construction is enabled.

```sh
bun run agent:embodied '{"objective":"shelter","allow_building":true,"duration_ms":120000,"max_model_calls":12}'
```

## Fixed objectives and preferences

If you omit both `intent` and `objective`, the controller runs `survive`.
Choose one of these objectives to restrict the plan to its existing behavior.
An optional `intent` then gives Jev context within that objective.

| Objective | Behavior and completion                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `explore` | Scan, inspect ground, take short steps and listen until a limit.                                                                             |
| `gather`  | Obtain an oak log. Enable `allow_mining` to mine visible oak logs. A broken block alone does not prove pickup.                               |
| `craft`   | Obtain the requested `recipe`. The default is `oak_planks`. Alternatives are `stick`, `crafting_table` and `torch`. Supply coal for torches. |
| `shelter` | Requires `allow_building`. Craft planks if needed and build a one-cell shelter with three walls, one roof block and an open entrance.        |
| `survive` | Default. Defend against nearby mobs, monitor hunger, eat available food, explore and optionally build one shelter.                           |

The planner recomputes priorities from the selected objective, hunger,
materials and progress. It can only choose among implemented skills.
For a shelter it reports the current plank count, the shortfall and how
many more logs must be crafted. With four planks and one log, it can make
the remaining four planks. It only offers construction with a stack of
at least eight, and offers to equip that stack first if necessary.
Crafting objectives stop offering intermediate recipes once the inventory
has enough materials for the next step.
`allow_mining`, `allow_building` and `cooperate` all default to false.
Construction uses a fixed series of relative turns and placements. After Jev
commits to the shelter, those steps use fresh observations without additional
model calls. Budget at least 16 actions for placement and aiming alone.
A failed support check stops construction and leaves existing work in place.
Uneven terrain, off-center starts and interruptions can prevent completion.
A shelter receipt records verified placement steps. It cannot establish that
the site remains intact after the player looks away.

```sh
bun run agent:embodied '{"intent":"Scout for oak and stay near the group","permissions":{"chat":true},"personality":{"curiosity":0.8,"sociability":0.9,"caution":0.8,"persistence":0.6,"conservation":0.7}}'
```

Traits range from 0 to 1 and default to 0.5. All five guide Jev. Caution
also shortens steps, sociability shortens the chat cooldown and persistence
sets the retry limit. Cooperation uses nearby chat. A player
can request oak scouting, report an oak log it currently sees and turn toward
a visible scout who reported a sighting. Other players can also say those
phrases. Chat cannot authorize tools or supply arbitrary outgoing text.
With cooperation enabled, nearby chat is sent to TypeSafe and stored locally.
With it disabled, the controller excludes chat and earlier conversations
from model input.

The worker cannot issue world commands, target coordinates, invoke managed
goals or select a different character. It has no automatic respawn,
long-distance routing or general free-form planning. Use [Managed Agents](agent-goals.md)
to delegate goals such as protecting a named player.

## Self-defense

`self_defense` defaults to true for adaptive play and `survive`, and false for the other fixed objectives.
Set it explicitly to override that choice. Install the matching bridge and
behavior pack before enabling it.

```sh
bun run agent:embodied '{"objective":"explore","self_defense":true,"max_actions":32}'
```

With self-defense enabled, the controller checks for danger before routine
work, during camera capture or a pending decision and before acting on the answer.
The first extra safety read starts after 75 ms for a model decision or
300 ms for a camera request, which also returns a safety observation.
Further polls start 150 ms after the previous read completes. Bridge latency adds to that interval.
Only one safety poll runs at a time. If a decision arrives during a read, the controller
finishes the read and uses it to recheck the command and crosshair. If the
read finished first, it requests a new observation before acting.

An urgent observation supersedes the pending decision. The controller
signals cancellation, ignores late answers and responds locally, one action
per fresh observation. It waits for receipts from actions already sent.
Jev gets a fresh choice once the immediate response ends. Defensive actions
use time and action budgets. A model request already dispatched still counts
against the call budget and may incur charges.

- A new hit from an entity or projectile can start a bounded search.
  The agent can look against its own recent displacement when it feels a
  push. This hint can be wrong when walking or taking several hits.
  Without a hint it checks behind and to the sides in up to five turns.
  A steep starting view adds a forward check at 28° below horizontal.
  A fresh push toward a mob more than three blocks away can prompt a
  check behind the agent if there's no immediate attack in reach.
  Damage and movement alone never authorize an attack.
- Within 4.5 blocks, the agent can face a visible husk, zombie, zombie
  villager, drowned, skeleton, stray or bogged. It can select an available
  sword and briefly raise an equipped shield while the mob is out of reach.
  It may react before the mob hits. Only a mob in reach under the crosshair
  can trigger an attack. The pack checks the mob type again on execution.
  Players, neutral mobs and passive animals are excluded.
  After a completed attack the controller spaces the next attempt at least
  600 ms from the previous dispatch. If another attack would start too soon,
  it waits out the interval and checks the view again. It also rechecks
  before turning upward to follow a nearly centered mob during recovery.
  Knockback can briefly push a mob beyond 4.5 blocks. After a completed
  defensive attack, the controller can keep looking at a visible mob of
  the same type up to six blocks away. These looks share the three-turn
  tracking limit. Losing sight, falling to 6 HP or less, or a failed
  action ends the follow-up. Only the mob type carries over. Every turn
  uses the current view, and attack range stays unchanged.
- With `proactive_reposition` enabled, the controller can hold its aim
  for one extra observation after a defensive strike. This replaces a
  tracking turn when a mob of the same type is under the crosshair just
  outside reach (up to 3.5 blocks), the nearest threat is aligned within
  8° horizontally and 12° vertically, and no damage search is pending.
  A closer threat takes priority. The new view must independently
  authorize the next action. The 600 ms interval still applies.
- With `proactive_reposition` enabled, losing sight after a defensive
  strike can trigger one look straight ahead at 15° below horizontal.
  This requires more than 6 HP, a pitch more than 25° from level and
  room in the three-turn tracking limit. Visible threats and damage
  searches take priority. The controller forgets the previous mob type
  and checks the new view before acting. `camera_recoveries` counts
  completed turns. `threats_reacquired` counts those whose first new
  view shows a recognized threat within 4.5 blocks or in reach under
  the crosshair. It may be a different mob.
- At 6 HP or below, the agent can try one immediate counterattack before
  turning away. This requires a sword already in hand, a valid mob under
  the crosshair, no nearby visible creeper and no remaining attack delay.
  A failed attempt also uses the opportunity. It resets after health rises
  above 6 HP. A nearby creeper always takes priority over attacking.
  At low health, listening waits for up to 200 ms instead of one second
  because a mob entering view alone does not wake the listener. This can
  use the decision budget sooner.
  To retreat, the agent turns away from the middle of the visible group
  or directly away from a nearby creeper. It checks footing before each of
  up to two moves. A 350 ms sprint requires a visible level strip of
  solid ground with no known hazards or slippery surfaces. With only a short step visible, it sneaks instead.
  If movement levels the camera, it can check the same route once more
  before switching directions. If knocked airborne while looking at a
  clear floor, it takes one more observation to check for a landing.
  It never starts a move in midair. If blocked, it checks up to two
  diagonal exits. It looks back to reassess the threat.
  A failed turn or a persistent threat with no usable exit leads to
  `RETREAT_BLOCKED`. If the threat persists after two retreats, the
  default is to stop with `RETREAT_STALLED`. The experimental recovery
  option below allows one last action in a limited situation. Sampled
  ground can miss hazards.
- If defense interrupts construction, the controller stops with
  `SHELTER_INTERRUPTED` after responding. Check the partial build before
  starting over because the original facing or position may have changed.

`perception_polls` counts reads started during decisions. `reused_observations`
counts those that also served as the final recheck. `preemptions` counts
decisions superseded by urgent observations, including answers that arrived
during a read. `defense_actions` counts defensive actions sent, including turns
and equipment changes. `attack_attempts` counts attack requests,
`attack_failures` counts known failed receipts, and `attack_rechecks` counts
waits followed by a new assessment. `reach_rechecks` counts extra reads
while holding aim. Two subsets of failed receipts identify the cause.
`attack_no_target` means the pack could no longer verify a matching mob
under the crosshair in reach. `attack_rejected` means Bedrock declined
the action after that check passed. A failed receipt without a specific
reason contributes only to the total. A completed attack receipt does not
establish damage or a kill. `landing_rechecks` counts extra observations
requested during airborne retreats. `follow_up_looks` counts turns
dispatched beyond the ordinary defense radius after an attack.

### Experimental early repositioning

`proactive_reposition` defaults to false and requires self-defense. Use this
option to test whether a short sprint creates space before health drops.

```sh
bun run agent:embodied '{"objective":"survive","proactive_reposition":true}'
```

At 14 HP or more, the agent can check one exit when at least two visible
hostile mobs are 3–4.5 blocks away and span at least 20°. After a completed
defensive attack, it can also check an exit for a narrower group if the
nearest mob is at least 3.5 blocks away and a mob of the previously hit
type is still in view. It turns opposite the middle of the group.
A fresh forward push with a mob within three blocks
ahead can also prompt a side check. The push is only a clue. No attacker
position is supplied. A nearby creeper or a valid immediate attack takes
priority. Starting a check requires three remaining actions and at least
2.5 seconds left in the plan.

The agent takes a new observation before moving. It needs a clear route,
visible level footing and a grounded player. It can sprint once for 350 ms
away from a group or 450 ms to the side after a push and then turn back.
A blocked route leads to a return turn. A newly visible
threat on the route takes priority. Another attempt requires three quiet
observations. This maneuver leaves emergency retreat available. Turning
can give pursuing mobs time to catch up, so survival can vary.

After a hit, a fresh push can also suggest where to look. If the direction
opposite the push is within 30° of a qualifying visible follow-up sighting,
the agent tracks that mob before starting a wider search. A push alone
never authorizes an attack.

`position_checks` counts initial turns dispatched. Its subsets
`lateral_position_checks` and `cluster_position_checks` count side checks
after a shove and checks for narrowly grouped mobs. `reposition_moves` counts
completed movement receipts. Only in-world readback can establish actual
displacement or increased separation.

### Recovery after retreat

With `proactive_reposition` enabled, a grounded agent at 4–6 HP can use
its original counterattack after the first retreat if it had no chance to
use it before turning away. This still requires a fresh, valid target.

After two retreats, the same option allows one last immediate counterattack
while grounded at 4–6 HP. Exactly one recognized
threat must be visible within six blocks. A matching mob must already be
in reach under the crosshair, the sword must be in hand and the attack
delay must have elapsed. The agent does not turn, chase, equip, or wait
for this opportunity. A failed attempt also consumes it. Health must
rise above 6 HP to reset it. If the threat remains close, the agent
stops with `RETREAT_STALLED`.

`retreat_turns` counts initial emergency turns dispatched.
`retreat_counters` counts the extra attempts after two retreats.
`retreat_counter_failures` counts their known failed receipts.

### Looking around an obstacle

With `proactive_reposition` and self-defense enabled for `survive`, Jev
can choose `peek_left` or `peek_right` when a block face is within
1.25 blocks straight ahead. The agent must be grounded, have at least
14 HP and have three actions and three seconds remaining. A nearby wall
also rules out the ordinary forward step.

The agent turns 90° and looks down. A fresh view must show clear,
level footing with no nearby obstacle in the path before the agent
sneaks forward for 450 ms. After a completed movement receipt, it turns
125° back, looking 35° inward from its initial heading to check the
edge. A blocked or failed step leads to a 90° return turn instead.
Defense cancels the rest of the maneuver. Each side can be checked
once until the next successful ordinary advance. The controller receives
no information about what is behind the obstruction.

`peeks` counts completed inspection turns and `side_steps` counts
completed movement receipts. Neither proves that a hidden mob became
visible or that the player reached a particular position.

### Checking blind spots

With the same survival options enabled, Jev can start a `sweep_left`
or `sweep_right` in an open view. The player must be grounded with at
least 14 HP, have three actions and three seconds left, and be looking
within 25° of level. When looking steeply up or down, Jev can choose
`level_view` to check ahead.

When rechecking Jev's `inspect` or `level_view` choice, the controller
can adjust the turn for up to 0.25° of pitch drift. The same choice
must still be available in the fresh view. Other actions keep their
existing checks.

One sweep checks the chosen side, the rear and the opposite side in
successive 90° turns. Each turn has a separate receipt and observation.
A failed turn, a close wall, an aimed entity, a visible entity within six
blocks, loss of footing, health below 14 HP or a defensive response
cancels the remaining turns. After a full sweep the next routine choice
excludes another sweep. The player sees only the sampled views, so gaps
between them can still hide a mob.

`sweeps`, `rear_checks` and `flank_checks` count completed first,
second and third turns respectively.

## Limits and recovery

Both modes default to 60 seconds and 64 model calls. Set `duration_ms`
(100–3600000) and `max_model_calls` (0–1000). Tasks default to 64 actions
and accept `max_actions` from 1 to 1000. Roles default to three actions
per second of requested duration, rounded up, and accept 1 to 10800 actions.
This is a total budget. Increasing the duration never raises the model
call cap. A long run can exhaust its calls before its time is up.
The final JSON reports the stop reason, actions, decision time, stale
decisions, provider attempts, dispatched requests, reported tokens and
verified placements. A model call counts when the HTTP request is sent.
The `input_tokens` total includes usage from completed responses discarded
when a threat appears. If `model_calls_without_usage` is positive, usage is
incomplete. A cancelled request can still incur charges. `decision_ms`
includes time spent waiting for a concurrent observation to finish.
An observation older than 1.5 seconds cannot start a new action.

After a known failure or an unverified result, the agent must try a different
routine skill before retrying. A successful scan cannot erase a failed craft.
The controller stops with `ACTION_UNVERIFIED` after two to four consecutive
failures or that many failures of one skill without a success for that skill.
A failed shelter step stops immediately. After a left-right or right-left
scan pair, the next choice excludes another reversal.

The CLI stores bounded JSON memory under `~/.bedrock-mcp/players` or
`JEV_MEMORY_DIR`. Use a private directory per worker and run one process
per token. Files are keyed by a digest of the endpoint and token. Rotating
the token starts a fresh history. Never reuse a player token across worlds
or characters. Files retain up to 16 recent outcomes, 12 historical
block sightings, 12 distinct player sightings, 8 chat entries and statistics
for 32 skills. Sightings store relative directions and distances at the time
of observation. A restart begins a new plan with fresh observations and
limits. Memory never grants permission to act.

The worker records a pending outcome before dispatch. If a receipt is lost
or the worker exits mid-action, later runs stop with `RESULT_UNKNOWN`.
Inspect the player's status, inventory and view with the same player token.
After reconciling the effect, archive that player's memory file outside the
directory before starting a new run. Partial shelters require manual review.

## Record a test

Run `bun run test:record` with Docker, Bun, npm and FFmpeg with libx264.
This starts the disposable Bedrock world, runs six scenarios with scripted
decisions and tears down the stack it started. It spends no model credits.
If the local test stack is already running, the command uses that stack,
temporarily reconfigures the test bridge and leaves it running. Use this
only in a disposable test environment with no concurrent tests.

The command prints a private directory under `.local/recordings/`. Open
`pov.mp4` there to watch the whole suite. Each scenario also has its own
clip, timestamped `events.jsonl` and `report.json`. The report includes the
controller outcome, captured and dropped frames, token usage and timing.
A status such as `CONTROL_LIMIT` describes why the controller stopped.
The test assertions check whether the behavior was correct.

The POV is a schematic rendering of the character’s actual view. The
recorder requests up to five glances per second, one at a time. Playback
holds the last frame through gaps and adds about one second at the end
for the stop reason. The overlay shows elapsed time, intent, strategy,
skill, movement, health, hunger, decisions, blocked moves and recoveries.
The header shows the camera pitch of the latest captured image in degrees.
Zero is level and positive angles point down. A look action shows the
requested change in yaw and pitch. Decision time includes
provider overhead. Scripted decisions also count as calls in the test
harness. Recording adds world reads and can affect timing, so leave it
off for latency benchmarks.

For real Jev decisions, provide `TYPESAFE_API_KEY` privately to the host
and run `bun run test:record --paid`. This allows up to 20 paid requests.
Two regression cases always use scripted decisions. The recording feed
never enters Jev’s input. The agent’s own optional vision still works
independently. Videos and reports can contain names and the test intent.

### Add a graphical spectator

Use a dedicated Bedrock client and an OBS scene showing only its game
window. The recorder controls only the explicitly named observer's camera.
It captures the OBS Virtual Camera without audio and also produces
`spectator.mp4` with the same overlay. The observer remains in the world,
so keep them out of the test area.

1. Start a fresh local stack with the following commands. This opt-in
   configuration publishes the offline Bedrock port on loopback only.

   ```sh
   export BDS_SPECTATOR=1
   MCP_AGENT_MODE=manual .agents/skills/local-test-world/scripts/bds.sh up
   ```

2. Join `127.0.0.1` on UDP port `19132` from a compatible local graphical
   client. Start OBS Virtual Camera at 30 fps. On Linux also set
   `OBS_VIDEO_DEVICE` to the OBS loopback device, for example `/dev/video10`.
3. In the same shell, run `bun run test:record --spectator="Observer"`
   with the exact connected name. Each shot follows the agent from a fixed
   offset. Walls can obscure the view. The harness resets the camera on
   completion and the shots also expire if updates stop.
4. Run `.agents/skills/local-test-world/scripts/bds.sh down` when finished.

## Evaluation

- On the disposable [local test world](../.agents/skills/local-test-world/SKILL.md)
  with manual agent mode and the default flat-world test spawn, run
  `bun tests/bds/embodied-lifecycle.ts` to check provisioning, retry handling,
  observation, replacement, stop, restart and removal via the admin MCP.
  For a live test supply the test bridge with a private TypeSafe key and
  add `--paid`. This permits at most four Jev requests and checks pause,
  lease exclusion and resume from another MCP client. Remove the disposable
  stack after testing.

- With the same disposable world in manual mode, run
  `bun tests/bds/embodied-intent.ts` to check group following and a named
  search with another player in view. The role trial checks separation,
  reacquisition and continued following. Doorway trials check
  image delivery, freeing a hand, opening the door and walking through with
  the original item intact. This temporarily reconfigures the test
  bridge with a Player Mode credential. Decisions are scripted by default.
  To try live Jev, supply the host process with a private `TYPESAFE_API_KEY`
  and add `--paid` for up to 20 requests across four runs.

- `bun test tests/embodied*.test.ts` exercises the offline loop, including
  cancellation, recovery, resumption, memory and call budgets.
- `EMBODIED_BENCH_TRIALS=5 bun run benchmark:embodied` runs ten offline
  scenarios per trial and emits JSON. Choose 1–10 trials (default 1).
  A nonzero exit signals a regression. Compare appearance-to-dispatch time
  with the number of reads and model calls. The pending cases introduce a
  mob 30 ms into a scripted decision with 100–1600 ms remaining. Other cases
  cover immediate danger, a calm decision, blocked retreats, a side exit and
  a player crossing between mobs. Simulated reads omit network and game
  latency. These timings do not predict survival rates.
- `bun tests/bds/embodied-agent-replay.ts` checks five first-person decision
  fixtures without a server or API calls. Adding `--paid` explicitly sends
  up to ten requests to TypeSafe, pairing the same inputs across Jev 1.13
  and 1.14 in alternating order. It reports choices, expected preferences,
  latency, token usage and resolved model. A match measures one authored
  preference and cannot establish gameplay quality.
- On the disposable [local test world](../.agents/skills/local-test-world/SKILL.md)
  with `MCP_AGENT_MODE=manual`, `bun tests/bds/player-mode.ts` temporarily
  reconfigures the test bridge. It uses scripted decisions, real player
  credentials and independent native block checks. It verifies cooperation,
  mining, crafting, a jump placement and shelter geometry without paid inference.
  For one unseeded husk encounter on normal difficulty, add `--defense`
  for a rear approach or `--preemption` to spawn the mob in front during
  a scripted 1.1-second decision. The latter checks that the controller
  cancels the decision before it finishes. The scripted provider can only
  choose to listen. The fixture checks survival and mob clearance independently.

### Broader native encounters

Use a fresh, disposable flat world with the bridge in manual mode. Keep
`TYPESAFE_API_KEY` out of the bridge environment. Set it privately for
the test process only when using `--paid`.

```sh
bun tests/bds/embodied-encounters.ts --scripted --cases=rear,split
bun tests/bds/embodied-encounters.ts --scripted --cases=pair,split,pincer --repeats=3
bun tests/bds/embodied-encounters.ts --scripted --escape-checks
bun tests/bds/embodied-encounters.ts --scripted --recovery-checks
bun tests/bds/embodied-encounters.ts --scripted --camera-checks --repeats=2
bun tests/bds/embodied-encounters.ts --scripted --impact-checks --repeats=3
bun tests/bds/embodied-encounters.ts --scripted --position-checks --repeats=2
bun tests/bds/embodied-encounters.ts --scripted --cases=pair,split,pincer,wide --proactive --repeats=2
bun tests/bds/embodied-encounters.ts --paid
bun tests/bds/embodied-encounters.ts --paid --proactive --cases=pair,split,pincer --repeats=3
```

The full suite runs ten independent survival players in sequence, with
one or two unseeded husks per scenario. It changes difficulty and game rules,
creates temporary player credentials and restarts the test bridge. Reset the
test world between runs. The scripted provider always listens. Paid mode
uses the configured Jev model for up to 38 requests. Each trial allows
16 seconds, 32 actions and up to four decisions dispatched to the model
(three for `opening` and `pincer`).

Both modes accept `--repeats=N` for up to ten total encounters per
world. Paid runs also enforce the 38-request ceiling. The three repetitions
of `pair,split,pincer` above allow at most 33 requests. Each repetition
uses a separate player and site. The scripted
`--escape-checks` suite starts unarmed at 6 HP and stops after the first
completed move. The fixture checks displacement away from a husk on an
open sprint and sideways around a wall. Score these short checks separately
from survival and clearance trials.

The scripted `--recovery-checks` suite starts a player at 5 HP with a
sword. The fixture moves slowed adult husks into place after each
two-step retreat. The `delayed` case stops on the first completed
counterattack after the first retreat. After the second retreat,
`single` checks for one immediate attempt against a single pursuer and
`group` checks for zero against a group. Those two cases require a
bounded stop with the threat still present. These staged checks
measure the decision and native receipt separately from natural encounters.

The scripted `--camera-checks` suite enables proactive repositioning.
After one successful attack receipt the fixture lets knockback settle,
turns the view down 58° and places a slowed adult husk ahead or to the
side. The first post-hit view must hide the husk. One pitch correction
must restore the forward view without changing heading, reveal only the
husk ahead and use zero model calls. The trace records the fixture's
intervention as `stage_camera`. Score these checks separately from combat
outcomes.

The scripted `--impact-checks` suite measures knockback without controller
actions or model calls. Each player starts facing a slowed adult husk
2.8 blocks ahead at a pitch of 12°. A second slowed husk stays away in
`still` or moves into contact in `side_push` and `rear_push`. The fixture
records four subsequent views. The control must retain aim without
damage or airborne movement. The two push cases require observed damage
and an airborne sample. The `impact_check` record reports whether aim
was lost at any point, whether it was present at the end and the largest
pitch change. Either result for aim is valid in the push cases.

`--proactive` enables early repositioning. Omit it to run the same
encounters with the default behavior. The optional scripted `wide` case
starts with two mobile husks farther apart. The scripted `--position-checks`
suite enables the option automatically and slows two adult husks before placing
them on opposite sides of the player's view. It checks actual movement and
final facing on an open route and in front of a wall. These checks end
after two completed turns and measure the maneuver separately from survival.
Within each scenario and trial, measure elapsed `ms` from the first
`look` dispatch (`act`) to the second completed `look` receipt. Each
`view` records whether it came from `observe` or a `receipt`. The last
turn cancels the check, so its returned view can appear in the trace
without being consumed by the controller.

The fixture starts summoning during the first decision except in `wide`,
`--position-checks`, `--camera-checks`, `--impact-checks` and `--recovery-checks`, which
stage the mobs first.
Check the JSON lines
for actual visibility, damage, receipts and provider responses. Each result
reports player survival and an independent count of remaining tagged mobs.
An incomplete run or any encounter without both survival and clearance
exits nonzero. In `pillar`, a mob can remain entirely hidden and never
approach. Keep that outcome in the totals and check `sawHusk` before
interpreting it. In `opening`, the fixture removes the obstruction after
verifying the spawn. Neither scenario gives the agent the mob's location.
