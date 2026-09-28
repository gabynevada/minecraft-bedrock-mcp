# Retaliatory player protection and batched Jev decisions

Status: implemented and validated locally and with live Jev decisions, 2026-09-28.
Combined live-world-to-Jev validation passed after explicit user authorization. This document
preserves the design and acceptance targets. [Evaluation](protect-goal-evaluation.md)
and README distinguish verified capabilities from the remaining limits.

## Implementation decisions

- Extend `agent_goal` with `protect`; retain the existing named character,
  ownership, pause/resume, cancellation, lifetime, and budget contracts.
- Record observed positive damage in the behavior pack. Native guards authorize
  individual defensive actions independently of Jev's answer.
- Jev receives one shared observation and independent conditional questions.
  Code resolves the chosen branch, records uncertainty, and checks freshness. Mandatory
  recovery/response priorities are enforced in code after evaluation exposed
  unreliable model choices between recovery and idle watching.
- Choose complete action/item bundles from actual inventory. Native adapters
  verify equipment, consume supported food/healing potions, and charge/release bows.
- Bounded native `engage`, `recover`, and `escort` loops combine equipment,
  tracking, safe movement, and action verification under one idempotent receipt.
  Jev exclusively chooses complete branches. Recoverable provider faults and
  invalid answers trigger fresh-observation retries (250 ms, then 500 ms).
  Three consecutive failures stop with `needs_plan`; no rules fallback exists.
  Preference ambiguity does not block an otherwise valid bounded choice. An
  explicit Jev `reassess` choice requests fresh observations within a bounded
  retry window. The controlling agent receives terminal escalation through
  `agent_goal wait` or owner-scoped status polling.
  Protect defaults to `decision:jev` and rejects `auto` and `rules`.
- The bridge polls between behaviors; native feedback runs every game tick.
  Movement uses conservative dry-ground steps/sidesteps. Idle native tracking
  follows witnessed player motion each tick, briefly predicts from observed
  velocity, then scans horizontally and vertically without moving or attacking.
  Active actions retain exclusive camera control. Ownership, lease and assignment
  expiry stop tracking; hidden live coordinates never become aim targets.
  Event-driven wakeups, general local pathfinding, immediate interruption on new
  aggression, and a low-health withdrawal planner remain future work. Unsupported
  situations stop explicitly. The detailed sections below describe design targets,
  including these deferred refinements; they are not all implementation claims.

## Objective and initial scope

Create or join a named managed character, then start a bounded `protect` goal
for a particular player. The protector escorts, watches, reacts to attributable
attacks, and returns to escorting after an engagement. Reaching the player or
defeating one attacker does not complete the goal.

Default policy is retaliation, independent of mob type. A nearby zombie, wolf,
or player is not attack-eligible merely because it is nearby. Jev never grants
permission to attack. The planned scope includes dry-ground escort and defense
with inventory-aware weapon and consumable selection: melee weapons, bows with
ammunition, and supported potions/food. Prove melee first, then complete the
ranged and consumable acceptance gates before claiming the full scope delivered.
It does not promise prevention of the first hit, rescue from environmental damage, swimming,
cross-dimension pursuit, or survival against every encounter.

Keep the existing named-agent lifecycle, exclusive character control, principal
isolation, pause/manual takeover, idempotency, and bounded goal duration. No new
MCP tool or user-supplied decision-tree language is needed.

## Proposed public contract

Use existing `agent` create/join, then extend `agent_goal`:

```json
{
  "action": "start",
  "request_id": "protect-player-001",
  "agent": "Guardian",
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
    "max_model_calls": 300
  }
}
```

These are proposed fields/defaults. Accept exactly one of `player` or
`player_entity_id`. Name resolution uses actual Player identity, not name tags,
and requires an unambiguous player visible to the protector at acquisition.
Bind the resulting entity ID and world generation. Never silently retarget a
same-name replacement. Target death, disconnect, dimension change, or identity
change ends the run with an explicit reason; a new binding needs a new goal.

Validate follow distance 2..8 blocks, chase distance at least follow distance
and at most 16 blocks, aggression TTL 1..30 seconds, and lost-contact timeout
1..10 seconds. Chase distance is measured from the protected player's current
visible position, not from the engagement start. No offensive pursuit while
the protected player is lost from view.

Default player retaliation is disabled; when explicitly enabled, a player still
requires the same observed aggression evidence. Never target the protected
player, the protector, or a known friendly protector on the same assignment.
Do not introduce proactive combat in this first version.

Keep current 5-minute maximum duration and cumulative budgets across pauses.
Expiry reports `limit`, never successful protection. Use existing goal updates
for behavior; changing the protected identity or combat policy requires a new
goal initially. Reject incompatible generic `threat_response:retreat` settings
for `protect`, rather than allowing mob proximity to override its retaliation
policy. The protector's own low-health fallback is explicit in its workflow.

## Bedrock evidence and visibility

Add a pack-owned combat event collector with bounded per-registration buffers,
sequence numbers, world generation, monotonic event age, and expiry. Register a
protection assignment under its native controller owner and managed character.
Unregister on pause, cancellation, completion, owner loss, lease expiry, and
shutdown. Resume installs a fresh registration without replaying paused attacks.

Use `world.afterEvents.entityHurt` as the initial authoritative evidence source.
Record victim ID, attacker ID when known, cause, projectile ID when present,
damage, tick, and event ID. Copy scalar values in callbacks; do not retain Entity
objects across ticks. Correlate projectile hits with their source where the
running BDS proves that mapping reliable. Deduplicate related hit/hurt events.

Only attributable positive damage establishes aggression in the initial
implementation. Probe melee hit events and blocked projectile/shield cases;
add zero-damage attack evidence only if real BDS tests establish a reliable
signal. Report unsupported cases rather than claiming all attack attempts are
detected. Do not infer intent or which party provoked a fight.

The global Bedrock event subscription is not a global sensor for restricted
agents. Capture event-time observation eligibility: same dimension, bounded
range, and visible victim; attacker identity requires observed attribution,
such as a visible attacker or a witnessed projectile/source relationship.
Use existing visibility checks, with bounded work per event. Damage to a visible
victim without observable attribution is an unknown-source alert, not an attack
authorization. Never expose hidden attacker coordinates. An attributable past
event does not provide current tracking through walls.

Environmental damage, unknown-source damage, and damage to unrelated entities
cannot authorize retaliation. Events before registration cannot authorize it.
Repeated attacks on the protected player refresh the aggression expiry; the
protector's own attacks do not. Clear evidence on world/identity changes.
Buffer overflow produces an explicit incomplete-evidence marker and conservative
behavior, never fabricated aggression. Scope every read to the caller's assigned
character; cap registrations, retained events, and processing work.

## Native execution boundary

Add a defensive attack guard referencing the active protection registration,
victim, attacker, and evidence ID. A caller cannot authorize an attack by
inventing an event ID: the pack validates its own registration and ledger.

Recheck immediately before physical attack, including after aiming or waiting:

- Native owner, registration, world generation, and goal lease still match.
- Evidence exists, is attributable, unexpired, and matches the protected victim.
- Target remains eligible under player/friendly exclusions.
- The attacker is currently visible. The protected player was observed within
  two seconds and remains in native line of sight; chase leash still holds.
  Turning to aim does not immediately erase that recent observation.
- Actual attack target matches the requested attacker, is alive, in reach, and
  unobstructed; a player or other entity crossing the aim cancels the strike.
- Goal pause/cancel, low-health fallback, or revocation has not intervened.

Preserve request-ID receipt replay. Correlate attack outcomes with damage events
when possible; distinguish an attempted swing from verified damage. A disappearing
target or null health read is not proof of a kill. A lost receipt becomes
`RESULT_UNKNOWN`, not a reason to blindly repeat the attack.

Existing direct attack tools keep their existing semantics. These checks enforce
the protector goal's policy, not a new global server PvP rule.

## Controller and movement

Replace farm-specific shared progress with typed per-goal workflow state. Add
states `escort`, `watch`, `engage`, `regroup`, `search`, and `impaired`:

| Trigger                                                     | Transition                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| Player outside escort distance, safe route exists           | Escort toward player                                         |
| Player nearby, no eligible attacker                         | Watch; periodically scan without moving into the player      |
| Fresh eligible aggression                                   | Engage, subject to native guard                              |
| Attacker dead, evidence expired, or leash exceeded          | Regroup, then escort/watch                                   |
| Player not visible                                          | Stop offensive pursuit; bounded search at last seen location |
| Search timeout                                              | `needs_plan: TARGET_LOST`                                    |
| Protector health at/below 6 HP or no safe combat progress   | Withdraw toward player when safe; report impaired coverage   |
| Player/protector dies, target disconnects, or world changes | Stop with explicit reason; no silent respawn/rebind          |

Damage to the protector alone does not authorize offense in this version.
Low health changes behavior; it does not relax retaliation rules. If no safe
fallback exists, stop and request planning instead of claiming the player is safe.

Add an explicit idle/wait result to the control loop. Watching consumes elapsed
time and observations, but not action or model-call budget. Start with a 500 ms
watch interval and 200 ms active interval, non-overlapping and measured from
completion. These are polling targets, not guarantees of reaction time. New
scoped combat events may wake the loop early using the existing bridge event
transport, with coalescing and sequence-based recovery through observations.

Use short, interruptible movement segments with reobservation. Add bounded local
dry-ground routing around simple obstacles; never interpret unsampled terrain as
clear or silently use administrative teleportation. Blocked routes return an
honest impaired/needs-plan state. Event arrival invalidates pending model results
for the old decision context and requests cancellation of ongoing movement through
the existing single native action owner, awaiting its receipt before another action.

The current attack handler waits at least 10 ticks before attempting a strike.
Measure acquisition, aim, attack, and damage separately; replace fixed waiting
with verified aim readiness if native tests demonstrate safe improvement. Keep
one physical action in flight and retain bounded attack frequency.

## One Jev batch per decision context

Generalize the provider from `choose(state, options)` to a typed multi-question
evaluation. Questions cannot read other answers in the same request. Build
independent branch questions with explicit assumptions and fixed option IDs.

For one observation, shortlist at most three eligible attackers deterministically.
Prepare up to seven questions: activity, attacker priority, one action-and-item
choice for each shortlisted attacker, escort/regroup action, and self-recovery
item choice. Exclude branches that
code already rules out or resolves. Code-known facts (distance, reach, health,
permission, expiry, and safe movement) are never model judgments.

One response contains the branch answers; code reads activity, then the chosen
target and its corresponding action. Validate every required answer on that
selected path. An unavailable or invalid answer triggers a bounded
fresh-observation retry, then `needs_plan` after three consecutive failures.
Confidence measures preference concentration, not combat authorization. Execute
a valid Jev choice among bounded eligible bundles even if preferences are close;
record both confidence and probabilities. Each conditional question offers
`reassess` for missing context or ineffective options. Selecting it reobserves
and asks Jev again after 150/300 ms, without a substitute action. Three selections
or 2500 ms from the first reassessment end with `REASSESSMENT_EXHAUSTED`.
Late choices are not executed. Status retains cumulative reassessments and the
active window; feedback preserves the last native behavior and observed health
and damage changes across decisions. A valid choice clears the retry episode.
Every terminal protection failure carries an escalation report; `agent_goal wait`
returns it to a monitoring controlling agent after cleanup releases control.
Wait is bounded at ten seconds and does not lock goal mutation or cancel the goal
when its request is cancelled. Disconnected clients are not automatically woken.
Unselected branches cannot veto the selected action. The provider validates that
the returned choice is a maximum-probability option (ties allowed).
Malformed envelopes fail validation. Do not multiply confidence values and
present the result as a calibrated probability of success.

All non-idle protection choices, including single-option decisions, go to Jev.
Native eligibility and safety checks remain mandatory. Missing credentials fail
before control acquisition. Status records decision errors and impaired coverage
during retries; model budgets still apply. Unrelated follow/farm/retreat goals
retain their existing decision modes.

Tag each batch with observation tick, generation, registration, and workflow
revision. Reject stale or superseded results, even if their confidence is high.
Do not reuse an old action choice after movement or combat changes the state.
Retain workflow intent between observations, not stale attack permissions.

Count HTTP model calls separately from evaluated questions and physical actions.
Count failed model attempts too. Bound questions per call (8 initially), request
size, observation rate, per-goal/global concurrency, and retained state. Surface
input tokens and model latency. Preserve cumulative limits on resume; no model
calls during uneventful idle watch. When an applicable budget is exhausted, report
`limit` and release control rather than quietly continuing protection.

## Inventory-aware action and item selection

Jev selects which of the character's actual items to use when meaningful choices
exist. Do not hard-code sword preference or assign a weapon independently of the
chosen action. Represent each eligible choice as a concrete action-and-item
bundle, for example melee with a particular sword, shoot a particular bow with
compatible ammunition, drink a particular healing potion, eat available food,
or reposition without using an item. Slot references and target IDs are supplied
by code; the model cannot invent an item, slot, ammunition, or effect.

The same request can rank item bundles for each shortlisted attacker and choose
a recovery item speculatively. Instructions explicitly state the assumed branch
and target. This avoids independently selecting a sword and a ranged action that
cannot be combined. Keep a small bounded candidate set without discarding all
but one viable item before Jev can judge the tradeoff. Jev selects the bundle,
including single-option cases. Code never substitutes a deterministic choice.

Extend self-observation beyond slot/type/count to normalized, supported item
properties: durability, relevant enchantments, potion kind/effect/duration,
ammunition compatibility, active-use state, relevant cooldowns, and the agent's
own health, hunger, and active effects. Read native metadata where available;
probe gaps and describe unsupported facts as unknown. Custom item names/lore are
untrusted labels, not authoritative mechanics or instructions. Do not infer a
potion's effect solely from a generic `minecraft:potion` type or display name.

Give Jev the supported tradeoffs: distance to the target, available ammunition,
weapon condition, current effects, known use time, consumption cost, and recent
failures. Hard eligibility remains in code: no bow option without valid ammo,
no assumed benefit from unknown potion contents, no attack option without
aggression authorization. Beneficial self-use is a separate permitted branch
and does not require aggression. Low health should offer valid recovery choices
before falling back to withdrawal. Drinking a potion affects the protector;
do not describe it as healing the protected player.

Implement typed item-use sequences under the same exclusive action owner:

1. Validate inventory revision and item fingerprint, then equip/move the chosen
   item to a usable hotbar slot using native inventory semantics.
2. Confirm the expected item is actually equipped. Revalidate world, target,
   aggression, inventory, and selected action before commitment. Equipping alone
   need not trigger another model call if the decision's relevant facts remain
   valid; it never bypasses freshness or safety checks.
3. Execute the item-specific sequence: aim and strike, aim/charge/release a bow,
   or hold use until supported potion/food consumption completes.
4. Verify the appropriate outcome using receipts, inventory changes, projectile
   events, and observable health/effect changes. Distinguish release from hit,
   consumption from intended benefit, and attempt from verified result.

All sequence steps consume the appropriate physical action/time budgets and can
be interrupted. Inventory changes, depleted ammunition, broken weapons, or failed
equip invalidate the selected bundle; reobserve instead of using whatever item
now occupies the slot. New aggression can preempt recovery when interruption is
supported, but must never produce concurrent item use and attack actions.

Native probes must establish bow charge/release and cancellation behavior. Some
ways of stopping use may release a projectile: cancellation cannot be declared
safe until the actual behavior is known. Once a projectile is launched it cannot
be recalled; verify authorization and a safe firing corridor at release, report
later impact honestly, and do not guarantee zero collateral hits in a moving
world. The native defensive guard must cover offensive item release, not just
the existing melee `attack` operation.

Start with supported melee weapons, ordinary bows/ammunition, drinkable healing
potions, and food. Add other weapons, shields, potion variants, and utility items
through a capability registry with dedicated native adapters and tests. An
unknown item does not become supported merely because generic `use` accepts it.
Splash/lingering potions and other area effects need separate collateral and
beneficial-target checks before becoming eligible. Never conjure inventory or
use administrative item grants from the restricted goal loop.

Expose selected item, intended use, equip/use phase, ammunition/consumable use,
and verified effect in status. The current generic `use` receipt only asserts an
attempt; replacing that ambiguity for supported items is part of this work.

## Status and lifecycle

Extend goal status with bound player identity, phase, last seen tick/position,
coverage (`watching`, `responding`, `lost_contact`, `impaired`, `ended`), selected
attacker, aggression evidence/expiry, last verified action, observed damage to the
protected player, question count, and timing counters. Mark telemetry as observed,
not global ground truth. Include machine-readable reasons for inaction.

Return status through existing polling, and expose bounded event history where
useful. No unsolicited player chat or external messages. Client disconnects do
not end a running goal; bridge restarts do. The pack lease/watchdog revokes native
protection registrations if the bridge is lost. Pause and cancel wait for native
work to stop and revoke defensive authorization before reporting success.

## Implementation order and acceptance gates

1. Native feasibility probe: real damage events, projectile attribution, blocked
   attacks, actual aim readiness, target lifecycle, item metadata, bow charge and
   release/cancellation, potion consumption, and effect readback. Record measured support.
2. Combat ledger, scoped observation, registration lease, and native defensive
   guard. Complete isolation, expiry, visibility, deduplication, and race tests.
3. Deterministic protector: identity binding, idle watch, escort, bounded local
   routing, engagement, regroup/search, and impaired states. Prove it works with
   no model configured before integrating model selection.
4. Typed item adapters and inventory guards: melee equip, bow/ammunition, and
   drinkable healing potion/food sequences with verified results and cancellation.
5. Multi-question provider and tree resolution, including action-and-item choices;
   migrate existing single-question
   callers in the same change without legacy aliases. Add freshness, budgets,
   selected-path validation, and telemetry.
6. Wire `protect` into both MCP profiles, strict schemas, documentation, discovery
   tests, and live acceptance fixtures. Preserve current goal lifecycle semantics.
7. Compare deterministic, sequential-question, and batched-question controllers
   using the same state/question fixtures, then repeat representative live runs.

Tests must cover:

| Scenario                                                               | Required result                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Passive mob or unprovoked hostile mob nearby                           | No attack                                                        |
| Neutral mob subsequently damages protected player                      | Same evidence-based retaliation as any eligible attacker         |
| Entity attacks someone else or victim takes fall/fire damage           | No mistaken retaliation                                          |
| Attributed melee and ranged damage                                     | Correct attacker selected; no nearest-entity guessing            |
| Hidden shooter or unavailable source                                   | Unknown-source alert, no hidden identity/position leak           |
| Player attacker, retaliation disabled/enabled                          | Default blocks it; opt-in still requires evidence                |
| Two attackers and an innocent entity crossing aim                      | Prioritize eligible targets; never strike the intervening entity |
| Evidence expiry or cancel while aiming                                 | No later strike from revoked authorization                       |
| Moving protected player and simple obstacle                            | Maintain/recover escort or explicitly report impaired coverage   |
| Lost visibility, disconnect, death, dimension change, name replacement | No omniscient pursuit or silent identity substitution            |
| Low protector health or unreachable ranged attacker                    | Bounded fallback; no infinite retries                            |
| Replayed events, model timeout, stale response, lost action receipt    | No duplicated/unjustified physical action                        |
| Pause/manual takeover/resume, client reconnect, bridge restart         | Existing ownership and bounded-lifetime guarantees preserved     |
| Two principals and multiple protectors                                 | No cross-principal telemetry leak or protector retaliation loop  |
| Idle watch and budget exhaustion                                       | No busy loop/model spending; explicit limit and release          |

Additional inventory acceptance cases:

- Sword and bow both available: context-appropriate permitted action-and-item
  bundle; no incompatible weapon/action pairing.
- Bow with no ammo, depleted ammo, or obstructed firing corridor: no shot attempt.
- Low health with a known healing potion: equip, consume, verify the actual
  effect, and resume protection when appropriate.
- Unknown potion, harmful potion, or already-active effect: no invented benefit
  or arbitrary potion consumption; apply each supported item's real mechanics.
- Item outside the hotbar, changed slot contents, or weapon breaks after planning:
  verified equip or explicit invalidation, never unintended item use.
- Threat arrives during recovery; cancel/pause during bow charge: serialized,
  verified interruption behavior with no unauthorized release.
- Ranged attack impact after goal cancellation: distinguish an already-launched
  projectile from a new action; record the limitation in evidence and docs.
- Beneficial versus offensive area items: excluded until their dedicated adapter
  and collateral tests pass.

Use the local-test-world skill; provision a survival-mode target and protector
with controlled equipment, difficulty, and fixtures. Use actual native attacks
for combat acceptance; synthetic damage is only a supplemental event test. Run
each key live encounter at least 10 times with fixed setup and compare an
unprotected baseline. Measure victim damage/deaths, event-to-response p50/p95,
escort distance, unintended attacks, recovery, model calls/questions/tokens,
and end-to-end duration. Isolate model batching latency from different action
trajectories. Require zero unauthorized strikes and pass all lifecycle/isolation
checks. Require reduced protected-player damage versus the unprotected baseline
in the controlled supported encounters; report exact results and remaining limits.
Do not assert a speed or protection percentage before the measurements exist.

Run pack build, relevant Bun tests, full type/lint/format/build checks, existing
goal/access live regressions, and verify installed pack checksums. Commit rebuilt
pack scripts with sources. Remove fixtures and restore difficulty afterward.

## Research and code basis

- [Jev speculative fan-out](https://docs.typesafe.ai/patterns/fan-out)
- [Independent questions and real dependencies](https://docs.typesafe.ai/primitives)
- [Bedrock hurt events](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server/entityhurtafterevent?view=minecraft-bedrock-stable)
- [Optional damage attribution](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server/entitydamagesource?view=minecraft-bedrock-stable)
- Installed `@minecraft/server` 2.11.0 beta declarations confirm hurt, melee-hit,
  and projectile-hit events. Live behavior remains an acceptance gate.
- Existing implementation: `src/controller/{goals,controller,policy,behavior,jev}.ts`,
  `src/tools/core/agent-goal.ts`, both agent protocol files,
  `behavior-pack/src/{agent-controller,agent-observation,main}.ts`.

## Combat visibility recovery and Jev budget revision

Goals now default to 300 model requests, configurable from 0 to 10,000; explicit
limits still include failed attempts and persist across pause/resume. The paired
live encounter uses 600 requests. Duration, action, concurrency and transport
limits remain independently enforced.

Noncritical recovery no longer excludes escort/watch after combat. Jev chooses
between those activities. Critical recovery and retaliation eligibility are
unchanged. Engagement carries a cached observed aim position; the native behavior
can aim for up to 20 ticks to reacquire contact, without moving or attacking until
full defense validation passes. Visibility failures have specific reasons. The
bridge reobserves and asks Jev again for at most 12 failed attempts or five seconds,
then escalates with `COMBAT_VISIBILITY_EXHAUSTED`. No unknown receipt is replayed,
no hidden live position is used for aiming, and no attack guard is bypassed.

Before executing a Jev choice, recompute current eligibility and match the chosen
intent, target entity, item slot/fingerprint and weapon style. Branch numbering
may change; never resolve an old branch index against a new observation. Reject
stale choices (including escort/watch after health becomes critical), count them
in `stale_decisions`, and ask Jev again. Refresh aim only from the matched entity
in the fresh visible set. Recovery prompts distinguish successful consumption
from continuing incoming damage and make timely healing an explicit priority.

The combat retry window bounds additional engagements only. A newly chosen,
currently eligible recovery or escort action can still execute after that
window expires; it is not another combat retry. Verified useful action progress
clears the old window. Reassessment, provider failures, goal lifetime and action
budgets retain their independent bounds.

## Witnessed self-defense and defensive movement

The native hurt subscription records positive damage to either the bound ward
or this guardian. Ward damage requires witnessing the ward; self damage is known
to the guardian, but identifying an attacker still requires witnessing that
attacker at event time and a supported direct/projectile/explosion damage cause.
Keep the true victim ID, existing TTL and registration/owner scope. Do not renew
ward contact from self damage. Attack validation accepts evidence for either
victim, preserving all other exclusion, contact, leash, health and geometry gates.

Add a Jev escape branch with backward/left/right options from observed safe ground
and a prospective step inside the ward's leash. Offer plain escape and up to two
real recovery-item variants per direction. At critical health only recovery and
escape remain eligible. Escape does not grant attack authority. Native execution
checks ground, current ward contact and the leash before each step, stops after
20 ticks, and consumes an optional selected item only after verified ground steps
and displacement. Consumption remains bounded to 65 further ticks. A blocked
route, revoked assignment or absent movement yields a failed receipt, not an
invented escape. Fresh decision validation also compares escape direction.

Keep separate `observed_self_damage`, `escapes` and `recoveries` telemetry. Validate
with native boundary tests, focused live Jev self-defense/critical-escape fixtures,
and the unchanged two-husk encounter with the 600-call budget.

## Transient airborne recovery

Report native `isOnGround` as `on_ground` in fast observations. When critical
health has neither recovery items nor a safe escape option and the guardian is
explicitly airborne, briefly reobserve instead of immediately escalating low
health. Bound the episode to 1.5 seconds or 12 waits, with 100 ms between reads;
preserve the deadline across lost contact. Issue no action or Jev request while
waiting. On landing, recompute eligibility and let Jev choose. Do not infer
airborne state from position, relax floor checks or choose a fallback action.
Cancellation, expiry and registration checks remain active. Persistent airborne
failure yields `LANDING_RECOVERY_EXHAUSTED`; grounded or unknown-state blocked
routes still yield `PROTECTOR_HEALTH_LOW` immediately. Expose the wait count and
active deadline for live verification.

## Defensive melee milestone (2026-09-28)

Goal: let Jev choose an inventory item and a short sidestep/counterattack
maneuver in one decision, then execute it at native tick speed. This is evasive
movement against an already confirmed attacker, not prediction of an attack
animation, shield blocking, projectile interception, or model training.

1. Add `defensive_movement` (default false, opt-in after live evaluation) to protect goals. False keeps the
   existing direct engagement choices for controlled comparisons; both modes
   remain Jev-only. Offer left/right melee variants alongside direct melee and
   bow, with a bounded question size. Preserve the selected maneuver when
   revalidating a stale observation.
2. Equip once, track a witnessed attacker, strafe during the melee cooldown at
   close range, then aim and counterattack. Every movement checks grounded
   state, dry solid floor, current ward contact and prospective chase leash.
   Every strike retains existing ownership, health, evidence, PvP, reach,
   first-hit and LOS checks. A blocked chosen direction stops the bundle and
   returns control to Jev; no automatic switch to another combat strategy.
3. Report maneuver, commanded grounded steps, interrupted/blocked movement,
   and observed health loss. Steps are not successful dodges. Supply the last
   eight measured combat outcomes to subsequent Jev decisions within this goal;
   do not claim causal attribution or persist a learned policy between goals.
4. Unit-test stale decisions, no aggression, low health, off switch, bounded
   options, native strike/movement guards, airborne states, blocked routes,
   cancellation and receipt retries. Rebuild committed pack output.
5. Run real-Jev acceptance in Docker: lateral movement plus a guarded strike
   in one receipt. Then alternate one-husk baseline and defensive encounters,
   recording both characters' damage, survival over the complete 45-second
   window, enemy elimination, maneuver receipts, model calls and latency.
   A small sample verifies operation; it cannot establish a reliable advantage.

Later milestones require separate evidence: projectile trajectory observations
and avoidance; verified native shield support; and persistent, versioned
outcome-based adaptation with minimum samples, exploration bounds and rollback.

The live evaluation changed the rollout decision: keep sidestepping opt-in.
Movement plus counterattack works, but the first comparisons did not establish
lower incoming damage or faster enemy elimination. The safety correction to
Bedrock's strafe-to-world mapping is independent and applies in both modes.
Before enabling maneuvers by default, improve ward contact during circling and
counterattack timing, then rerun controlled comparisons. Do not persist a
learned preference for an unproven maneuver based on these small samples.

## Conditional incoming-threat responses (implemented, September 2026)

This replaces the experimental unconditional between-swing strafe above.
Keep `defensive_movement` opt-in while measuring whether it reduces damage.

1. Build a bounded first-person threat frame each game tick while a response
   is armed, and on protection observations. Consider at most 48 nearby sources
   plus the latest 16 confirmed attackers, require current visibility, and
   retain at most eight predictions. Mark coverage incomplete. A visible ward
   may have its own predictions; never treat moving the guardian as moving the
   ward.
2. Project visible projectiles against the actor's moving body over 12 ticks
   with linear relative motion. For confirmed melee aggressors only, require
   facing and proximity/closing and estimate entry into three-block reach over
   16 ticks. Include source, actor, evidence, urgency, contact estimate and a
   two-tick expiry. Melee estimates are not swing timing; projectile estimates
   omit gravity, drag and possible interception by other entities. Hidden AI
   target metadata and damage cancellation are not used.
3. Let Jev pre-arm a checked left/right/backward response during a passive
   watch, or choose it together with a melee item and engagement. Passive watch
   remains stationary until a fresh high-urgency guardian threat appears.
   A visible projectile needs no prior damage to permit movement, but never
   grants attack authority. Retaliation still requires witnessed damage and
   every existing native combat guard.
4. Evaluate the chosen condition natively each tick. Limit movement to four
   ticks per burst and one burst per second. Check grounded state, dry solid
   floor, active registration, ward contact and prospective leash. Combat
   movement uses the same recent two-second ward contact plus current LOS
   already used by strikes, so briefly aiming at an attacker does not impose
   a stricter camera-cone condition on the movement itself. Passive guarding
   retains current ward visibility. Blocked movement returns control to Jev.
   New observed damage interrupts passive watching so its full 3.5-second
   timeout does not delay a combat or recovery decision.
5. Record the triggering estimate and commanded movement alongside health
   outcomes. A trigger or movement command is not a measured dodge. Keep
   feedback bounded to the active goal. Validate forecast math, authorization
   separation, expiry, cancellation, blocked/airborne movement and real Bedrock
   execution with real Jev before claiming operational success.

## Offensive choices and position recovery (implemented)

Visible observations now include optional health/max health, velocity and
facing. Readbacks occur only after visibility checks; unsupported values stay
unknown. Jev's confirmed-attacker state adds distance to the ward, known
remaining health, and bounded recent damage events. It receives the ward's
visible health and the guardian's current separation/eligibility. Facing and
motion are not hidden AI target intent. Existing recent combat feedback
supplies observed strikes, target damage and interrupted actions.

Jev can select a permitted attack or regroup in the same question tree.
Descriptions explicitly allow finishing a weakened attacker before returning;
no rule forces regroup while an attack remains eligible. Regroup is a bounded
non-attacking approach. Every native step must reduce separation; it may start
outside the chase leash to restore proximity, without changing combat's leash,
critical-health, visibility or aggression requirements. No safe grounded step
means no movement; airborne inability to regroup uses the existing bounded
landing wait. The tree remains at most eight questions and 32 choices each.

Both passive defensive choices and melee maneuver variants prefilter the
observed next step against the leash. Native guards still recheck after aiming.
A fresh high-urgency visible melee approach to the guardian prevents offering
a bow charge. If that pressure appears while charging, native code cancels
without releasing, reports `bow_interrupted_by_melee`, and returns to Jev.
It does not automatically choose a sword or change tactics. Goal telemetry
counts regroups and bow interruptions.

Validation includes optional/hidden enemy readbacks, choosing offense instead
of regroup and vice versa, revalidating stale movement, reducing an exceeded
leash, blocked/cancelled regrouping, bounded question count and cancellation of
an already-started bow charge. Real Bedrock acceptance must confirm physical
regrouping and visible health/motion, then compare matched two-husk encounters
with defensive movement enabled and disabled. Combat outcomes, not harness
exit codes, determine whether protection succeeded.

## Critical health as a tactical signal

The earlier 6-HP withdrawal rule is superseded. Jev receives critical health as
an urgent risk signal and retains confirmed-attacker branches alongside recovery,
escape, regroup and conditional defense. Low health does not independently
invalidate a selected attack or interrupt an ongoing engagement. The decision
compares both actors' health, visible enemy health, recent damage, incoming
threats and available items; finishing an attacker can be safer than withdrawal.
Idle watch remains excluded at critical health. A lack of all permitted combat,
recovery and movement options still reports impaired coverage (with the existing
bounded landing retry when airborne).

Native execution continues to enforce a living guardian, witnessed and unexpired
aggression, excluded targets, visibility, inventory, reach, pursuit distance and
cancellation. Leash violations now report `DEFENSE_LEASH_EXCEEDED`, independently
of guardian health; death reports `DEFENSE_PROTECTOR_DEAD` in the defense guard.
