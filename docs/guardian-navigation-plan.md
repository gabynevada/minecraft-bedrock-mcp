# Guardian navigation improvement plan

Plan based on `main` at `2bab73f`, pulled on 2026-10-03. The source findings below
describe that baseline. Implementation and real-game results are recorded in
[the evaluation](guardian-navigation-evaluation.md).

The goal is a guardian that keeps up with a moving player through ordinary
terrain. The agreed recovery policy is **walk first; teleport only after a
confirmed navigation failure or sustained extreme separation**.

## What the current implementation tells us

These are code findings and likely contributors, not measured attribution of
the reported failures.

| Finding                                                                                                                                                                                         | Evidence                                                                                                                                                          | Consequence to measure                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Calm escort already uses rules without a model call.                                                                                                                                            | `src/controller/protect-controller.ts`: routine branch; `src/controller/protect-policy.ts`                                                                        | Jev latency is not required for ordinary following. Start with locomotion and bridge timing.                                                       |
| Escort ends after 20 ticks of direct movement or 40 ticks when routing. Completing a behavior stops movement. The controller then waits 200 ms and observes again.                              | `behavior-pack/src/agent-behavior.ts`: escort and `complete`; `src/controller/protect-controller.ts`                                                              | Repeated pauses can let a continuously moving player pull ahead. Nominal windows are 1–2 seconds at 20 TPS; actual timing needs measurement.       |
| Routing replaces the native plan after 10 ticks, or sooner when the goal shifts at least 1.5 horizontal blocks. Its next destination is a straight, interpolated 10-block leg.                  | `behavior-pack/src/agent-behavior.ts`: `navigate`, `planRoute`, `routeLeg`                                                                                        | Replanning can discard useful routes; the intermediate destination can lie inside an obstacle or above unsuitable ground.                          |
| Close escort tries forward, right, then left. The direct-step check requires air at the current foot/head heights and solid floor below.                                                        | `behavior-pack/src/agent-behavior.ts`: `approach`; `behavior-pack/src/agent-observation.ts`: `safeMove`                                                           | Stairs, slabs and elevation changes fall outside that simple check. Sideways movement can prevent the route fallback without solving the blockage. |
| Native escort/search arrival checks use horizontal distance; bridge policy uses 3D distance.                                                                                                    | `behavior-pack/src/agent-behavior.ts`; `src/controller/protect-policy.ts`: `distance`                                                                             | An agent below the player can report arrival and repeatedly be asked to follow again.                                                              |
| Escort does not enable the sprint behavior used by hunt pursuit.                                                                                                                                | `behavior-pack/src/agent-behavior.ts`: escort versus pursue                                                                                                       | Catching a walking player after pauses, or following a sprinting player, needs explicit speed testing.                                             |
| Generic behavior progress accepts net horizontal displacement over 0.1 blocks.                                                                                                                  | `src/controller/tactical.ts`: `behaviorProgressed`                                                                                                                | Side-to-side movement can mask a lack of useful progress.                                                                                          |
| Lost contact escalates; persistent protection retries registration with `rejoin: true`. Registration may teleport beside an unseen online player without requiring navigation-failure evidence. | `src/controller/protect-controller.ts`; `src/controller/protect-goal.ts`; `src/controller/persistent.ts`; `behavior-pack/src/agent-protection.ts`                 | Going behind a wall can eventually become a teleport even though a walkable route exists.                                                          |
| Existing coverage does not establish sustained escort performance.                                                                                                                              | `docs/jev-evaluation.md` follows a stationary guide; `tests/agent-controller.test.ts` mocks native navigation; `tests/bds/protect-goal.ts` concentrates on combat | Add a moving-player benchmark before declaring improvement.                                                                                        |

## Design direction

Keep Jev responsible for tactical choices. Put movement feedback, route progress,
target updates and ordinary catch-up in the behavior pack, where they can run on
game ticks without a bridge round trip for each correction.

Create `behavior-pack/src/agent-navigation.ts` as a shared navigation component.
Integrate protect first. Once it passes real-world checks, reuse it for hunt,
resupply and the low-level `agent navigate` action. Preserve the existing
one-shot semantics of the separate `follow` goal unless that contract is
deliberately changed later.

The component should retain route and progress state across compatible escort
updates. A single movement owner arbitrates escort, combat and explicit actions.
The bridge supplies a bounded escort intent with a renewable expiry; the native
loop keeps that intent moving while it remains authorized. Expiry, pause,
cancel, ownership loss, death and world changes stop it. Combat interruptions
stop escort before a new tactical action begins. Waiting for a combat decision
must not accidentally continue an old escort intent.

This needs an explicit intent/receipt contract, not merely longer behavior
timeouts: currently `Tactics.act` expects a terminal receipt after a 5-second
wait and the native behavior has a 120-tick outer limit. Separate intent
acceptance/renewal from movement completion, preserve idempotency and action
budgets, and test cancellation and unknown-result handling together. Do not
leave two systems independently issuing movement commands.

Microsoft documents native
[`navigateToEntity`, `navigateToLocation` and `navigateToLocations`](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/simulatedplayer?view=minecraft-bedrock-experimental).
Entity navigation follows a moving entity; location navigation can stop when
stuck and requires the player to be grounded when started. New movement orders
replace an existing order. Benchmark these primitives against the pack's pinned
GameTest types and the installed BDS build before selecting a strategy. Native
entity following is a candidate, not a proven fix: enforce our follow distance
and stop it on loss of permitted perception so it cannot track hidden players.

## Iterations and acceptance gates

1. **Establish a reproducible baseline and useful diagnostics.**

   Add `tests/bds/guardian-navigation.ts` and deterministic scene/ward-motion
   fixtures. The ward must walk continuously using a fixed, timed movement
   script independent of the navigator under test. Teleports are allowed for
   fixture setup and explicit recovery scenarios only. Record actual ward
   movement so a stalled test driver cannot produce a false pass.

   Sample positions and navigation state about five times per second. Record
   separation, useful progress, idle time while outside follow range, route
   replacements, partial/empty plans, obstacle reasons, contact loss, action
   transitions, model calls, bridge latency and every teleport. Keep bounded
   event history and aggregate counters. Record git revision, BDS version,
   pack checksum, course, starting equipment and effective tick timing.

   Gate: repeatable reports for the current implementation, including failures.
   Use the same courses and ward pace for every subsequent comparison. Run
   calm native trials without paid inference, then goal integration with a
   test-only deterministic provider; real Jev combat runs remain a separate
   opt-in check. Do not add a production decision fallback to enable tests.

2. **Make moving-target escort continuous and vertically correct.**

   Introduce the bounded native intent and single movement owner. Retain valid
   routes; replan on material target/path changes, an exhausted route, or
   measured stagnation, with a rate limit. Test native entity following against
   updating location targets. Choose a stable reachable following point and
   use separate start/stop distances to prevent oscillation at the boundary.

   Arrival must account for height and reachable standing space, including a
   player on the floor above. Add controlled catch-up sprinting with slowdown
   near the player; verify its actual effect with native navigation and normal
   hunger. Do not assume speed multipliers above the documented range work.

   Gate: ordinary walking, stops, turns and elevation checks pass; transport
   latency no longer creates routine movement gaps. Pause/cancel and combat
   preemption stop the previous movement owner promptly. Agent/model/action
   limits and expired leases remain enforced.

3. **Make obstacle handling produce useful progress.**

   Prefer valid native routes over repeatedly pressing into an obstacle or
   repeatedly issuing the same straight-line intermediate point. Choose
   standable endpoints from bounded local information and the native path.
   Support stairs, slabs and ordinary one-block ascents/descents with explicit
   clearance/support checks. Recheck the upcoming route segment for hazards
   and assignment constraints; endpoint checks alone are insufficient.

   Remember a bounded trail of witnessed player positions to follow turns and
   doorways. Preserve its age and dimension, and invalidate it after a detected
   teleport. Do not fill unseen gaps with hidden live coordinates. When the
   trail ends, use a bounded local search and report lost contact distinctly
   from a failed route.

   Measure progress along the selected route/waypoints, with displacement and
   repeated-position history to detect loops. Allow a detour to temporarily
   increase straight-line separation. Pause the stagnation timer for an
   intentional stop, combat, consumption or airborne knockback; do not reset
   it merely because a new action or identical path was submitted.

   Gate: corners, doorways, staircases and a U-shaped obstacle complete without
   teleporting. Multiple elevations cannot produce false arrival. A genuinely
   blocked route produces a specific failure with evidence. Start with dry
   ground; swimming, ladders, boats and parkour require later capability work.

4. **Make teleporting an explicit, accountable recovery.**

   Move teleport authorization out of ordinary protection registration. A
   navigation failure should enter recovery without erasing the assignment's
   attacker evidence, trail and failure history through a fresh session.

   Recovery sequence: wait for transient conditions to settle, replan, try a
   materially different local route, search the witnessed trail if contact was
   lost, then evaluate fallback. Reissuing the same route is not a new attempt.
   Contact loss alone must not qualify as confirmed navigation failure.

   Provisional tuning values, to be adjusted from the benchmark:

   - Confirmed failure: at least two distinct local route/standing-space checks and
     six seconds without useful locomotion progress while movement is needed.
   - Extreme separation: more than 64 blocks for three seconds, after the
     player/terrain has settled. This is not an ordinary catch-up threshold.
   - After teleport: a 15-second cooldown; rejoin is pending if no safe landing
     space exists. Never teleport repeatedly into an unresolved failure.

   Use the existing privileged rejoin lookup only for the authorized recovery
   decision and safe landing selection, never as a hidden navigation target.
   Verify support, headroom and hazardous blocks at the destination. Treat
   offline, dead, changed-dimension and recently joined players as explicit
   states. A settled dimension change is a separate unreachable-route recovery
   case, not an infinite-distance shortcut around the checks.

   Propose one initial public setting:
   `navigation.recovery: "walk_then_teleport" | "never"`. Persistent protect
   defaults to `walk_then_teleport`; non-persistent protect keeps `never`, with
   automatic teleport recovery requiring persistence. Keep tuning constants
   internal until evidence justifies more public knobs. Update the schema,
   tool description, README and both protocol copies together. Document the
   deliberate change from persistent protection's current wolf-style return.

   Gate: no fallback on a briefly occluded player or an ordinary walkable route;
   exactly one explained recovery in a forced failure/extreme-separation trial;
   none in `never` mode. Registration/retry, respawn and session restart cannot
   bypass the selected policy. Every teleport records its reason and evidence.

5. **Reuse the proven component and expand regression coverage.**

   Migrate hunt pursuit/search, chest resupply and low-level navigation one at a
   time, retaining their different perception, arena, combat and completion
   rules. Do not give hunters the guardian's teleport privilege. Test several
   guardians following one player and separate players; stagger expensive
   planning and terrain checks to avoid tick spikes and agents pushing each
   other into repeated recovery.

   Gate: existing gameplay/lifecycle tests still pass, and the guardian
   benchmark keeps its gains. If native routing still fails reproducible
   obstacle courses, use those failures to scope a bounded local planner;
   defer a full custom world pathfinder until that evidence exists.

## Benchmark courses and release target

| Course                                                                | Required behavior                                                                      |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 60-second steady walk, then stops and sharp turns                     | Maintain formation without repeated bridge-induced stops.                              |
| Sustained sprint and stop                                             | Match pace where supported and close the gap after stopping; report real speed limits. |
| Tree/wall detour and U-shaped obstacle                                | Take a route that can initially increase straight-line separation.                     |
| Doorway and two turns behind a wall                                   | Follow witnessed history and reacquire without immediate teleport.                     |
| Slabs, stairs, one-block slopes, player on an upper floor             | Reach the correct elevation; never claim arrival directly underneath.                  |
| Unreachable enclosure, unsafe gap, water/lava boundary                | Report the reason and use only the configured recovery policy.                         |
| Player teleport, dimension change, logout/rejoin and respawn          | Recover deliberately after settling; distinguish these from walking failure.           |
| Combat during escort, pause/cancel, delayed bridge and expired intent | One movement owner; no stale escort resumes without authorization.                     |
| Several guardians and a fixed-seed natural-terrain walk               | Keep useful progress without unbounded planner work or crowding loops.                 |

Initial release target: at least ten repeat runs per ordinary dry-ground course,
zero teleports and zero navigation-caused falls/hazard entries. On unobstructed
walking at the default three-block follow distance, spend at least 95% of the
post-startup samples within six blocks of the ward. Report p50/p95 separation,
longest unexplained stall, contact-reacquisition time, route calls per minute,
and teleport count/reason for every course. Obstacle detours need completion
and time limits derived from course length, not the flat-ground distance gate.
Freeze those limits after the baseline and before evaluating fixes.

## Validation workflow

Use the project's [local-test-world skill](../.agents/skills/local-test-world/SKILL.md)
for real movement validation. Use an isolated disposable stack, explicit managed
characters and a loaded test area. Redeploy changed pack/bridge code and verify
the installed pack checksum before comparing results. Save JSON traces outside
the repo and a concise checked-in evaluation report; live viewing/recording is
useful evidence alongside numeric results.

Unit tests cover the navigation state machine, progress classification, recovery
authorization, ownership and protocol parity. Native mocks cannot establish
whether Minecraft actually walks up the stairs. After implementation, run the
relevant unit and BDS suites plus the required build/type/lint/format checks;
rebuild and commit `behavior-pack/scripts/` with pack-source changes.

The current implementation focuses on guardians: continuous escort, witnessed
trail navigation, and explicit recovery. Iteration 5 remains a separate rollout
after the guardian component is proven on the broader obstacle suite. Hunt,
resupply, and raw navigation retain their existing contracts in this change.
