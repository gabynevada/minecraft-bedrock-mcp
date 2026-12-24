# Managed Agent goals

[Project overview](../README.md) · [Documentation index](README.md)

Use `agent_goal` on `/mcp` or `/mcp/agent` to delegate a bounded goal to an existing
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
damage never authorize retaliation. Confirmed attackers may include players;
set `allow_player_retaliation:false` to never fight players. The pack enforces evidence expiry, ownership,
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
healing/strong-healing potions, regular golden apples, and a bounded set of ordinary foods. Native item
metadata identifies potion contents; custom labels cannot change mechanics.
The internal `engage`, `guard`, `brace`, `regroup`, `recover`, `escort`, and `escape` behaviors combine equipping, tracking,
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
Unsupported items, splash/lingering potions, and crossbows have no automatic adapter. Direct `agent use` accepts `item_use:"consume"` or
`item_use:"bow"` (with `entity_id` and `duration_ms` at least 1200) to request
these verified adapters.

When an offhand shield and a fresh witnessed threat to the character are present,
Jev can choose `brace`: face that threat and hold the native Bedrock shield for
up to twenty ticks, without attacking or pursuing. It ends earlier after at
least five ticks and one block of observed separation gain. Native blocking can
knock a melee attacker back; the executor never applies a scripted impulse or
claims a successful block from a shield raise. Receipts expose hold ticks and
observed separation. Lost equipment, lost sight or cancelled ownership ends the
hold. A shield protects the character, not the ward; Jev can still choose offense,
escape or recovery. Hunt includes the same choice in its space-creation branch.

Shield follow-up is automatic for every protect goal; there is no configuration switch.
A completed shield hold can report at least one block of separation gain.
Ordinary melee shielding also ends its current engagement
when a witnessed melee threat separates by at least one block to beyond three
blocks while the shield remains raised. Its baseline is at most ten ticks old
and is cleared when lowering the shield (including to strike) or losing the
source. The receipt identifies the threat and measurement ticks; it does not
claim the shield caused the separation. Either receipt can expose a 1.5-second
opportunity to Jev using the next fresh observation. The
original threat must still be visible and more than three blocks away. Jev
compares supported healing, permitted clear shots and responses to danger near
the ward using the existing legal options. Even a quick decision reobserves
before dispatch; an expired gap, a returning threat or changed assignment
discards the opportunity. A second close threat also invalidates it; new damage
to the ward or guardian during inference requires a new decision. Any dispatched
action consumes it, so no second
action is queued. This behavior applies to protect goals only.
`protection.shield_followup_opportunities` counts qualifying spacing receipts;
`shield_followups` counts subsequent behavior actions with settled receipts
dispatched while the opportunity was valid. `last_shield_followup` links the
source behavior to the selected action and its actual outcome.
`shield_metrics` records offered/selected/started/completed braces, native melee
shielding, gaps, valid windows, dispatches, results and discard causes in
protect goals. `recent_events` retains the latest 64 observation, decision and action
events with IDs, monotonic bridge timings and native observation/receipt ticks. These counters do
not establish successful blocking or improved survival.

Melee engagement sprints on checked, dry ground when the target is more than four
blocks away and hunger exceeds six. It stops sprinting before a strike, shield
hold, unsafe step or airborne wait. A new witnessed attacker damaging the ward
can end a distant engagement after eight ticks for a fresh Jev decision; a target
already within three blocks can still be finished. Retargeting never grants
attack authority. Idle tracking also preserves periodic glances toward the last
witnessed ward under repeated fresh hits, so facing the striker cannot suppress
all ward reacquisition. Jev receives computed approach distances, distance bands,
radial target motion, bow charge time, lane estimates and recent ward damage.

Golden apples are `regeneration` items, separate from instant `healing` potions.
They can be eaten at full hunger when health is below sixteen, and are omitted
while regeneration is active. Recovery verifies consumption and records native
absorption/regeneration effects separately from health; it does not count the
apple as immediate health restoration. Enchanted golden apples are not included.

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
identify a retaliation target. Player retaliation is on by default, and the ward,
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

There is no deterministic action fallback. Recognized transient provider faults
(timeout, transport, rate limiting, overload or queue/staleness faults) trigger
fresh observations and another Jev request, with 250 ms then 500 ms backoff.
Authentication errors, rejected requests, malformed responses and invalid provider
distributions retain distinct sanitized codes and stop for replanning.
After three consecutive failures the goal returns `needs_plan` with the reason.
`model_attempts` includes local validation and scheduling attempts. Only
dispatched HTTP requests consume `model_calls`, including failed requests.
Local rejection, expiry and supersession before dispatch consume no model calls.
Persistent protection stops for unknown action results, configuration errors
and malformed provider responses. Status reports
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

See the [protection evaluation](protect-goal-evaluation.md) for live acceptance
evidence and limitations, and the [gameplay roadmap](gameplay-roadmap.md) for
outstanding protection, hunt, and navigation work.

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
`TYPESAFE_API_KEY` through its secret environment. Jev defaults to `jev-1.14.0`.
Set `TYPESAFE_MODEL` to override it.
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

Read-only observation failures preserve sanitized causes and retry recognized
transients at most twice after the first attempt, within the goal deadline and a
15-second total read budget. Cancellation interrupts reads. Unknown action
outcomes are never replayed. Recovery and standalone shielding can pass fresh
validation with recently remembered ward contact; combat still requires its full
native target authorization.

Jev requests retain the 48,000-character local cap. Oversized requests factor
repeated criteria into shared clauses without removing observations or candidates;
ordinary requests retain their established prompts. Irreducible oversized state
fails before contacting the provider.
