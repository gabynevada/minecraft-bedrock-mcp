# Hunt goal: a second autonomous character role

Status: phases 1 (seams) and 2 (hunt MVP) implemented 2026-10-02; phase 2
live validation and phases 3–5 pending. It builds
on the guardian design in [protect-goal-plan.md](protect-goal-plan.md).

## Objective

Add `agent_goal` type `hunt`. A named character searches for one or more named
players, pursues them and fights them with real weapons. It keeps hunting until
it has killed them all or reaches its limit. Hunting is the only mode; there is
no non-lethal variant. Hunting should be the second role built on shared seams,
so a third role (patrol, escort-to-destination, etc.) is mostly policy code.

The protect invariants carry over unchanged:

- Code decides which targets are eligible; Jev never grants permission.
- Native guards authorize every strike, step and release, every tick.
- Each action is a bounded native behavior with an idempotent receipt.
- One goal per character; principals own goals; pause/resume/cancel and limits
  work as they do now.
- Sight is perception-based. Hidden live coordinates never become aim or path
  targets, except through the explicit, reported compass ping below.

## Proposed public contract

```json
{
  "action": "start",
  "request_id": "hunt-001",
  "agent": "Hunter",
  "goal": {
    "type": "hunt",
    "players": ["Honey_Girl02"],
    "tracking": "sight",
    "head_start_ms": 15000,
    "until": "all_killed",
    "arena": { "center": { "x": 0, "y": 100, "z": 0 }, "radius": 64 },
    "announce": true
  },
  "limits": { "duration_ms": 300000 }
}
```

| Field                    | Default      | Meaning                                                                                                                                                                                                                                                |
| ------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `players`                | required     | 1..8 exact, unique names. Real players or managed characters. Never "everyone".                                                                                                                                                                        |
| `tracking`               | `sight`      | `sight`: perception only, plus "hearing" (`noticed`, 8 blocks, not through walls). `compass`: every `compass_interval_ms` (default 10000), the hunter is shown each quarry's position, like a Manhunt compass. The ping is in observations and status. |
| `head_start_ms`          | 10000        | The hunter stays put, facing away, before it may pursue or strike. Native guards enforce this.                                                                                                                                                         |
| `until`                  | `all_killed` | `first_kill`, `all_killed`, or `limit` (keep hunting until the goal limit).                                                                                                                                                                            |
| `respawn_grace_ms`       | 30000        | A quarry that respawns, after any death, can't be attacked for this long. This prevents spawn camping.                                                                                                                                                 |
| `arena`                  | none         | Center and radius. Pursuit, search and strikes never leave it. A quarry outside it is out of bounds and is not chased.                                                                                                                                 |
| `allow_retaliation`      | `mobs`       | `none`, `mobs`, or `mobs_and_players`. Self-defense uses the guardian's evidence rules. Non-quarry players are never struck by default.                                                                                                                |
| `give_up_after_ms`       | none         | Escalate `QUARRY_LOST` after this long without sight or ping. Without it, the hunter searches until its limit.                                                                                                                                         |
| `persistent`, `resupply` | false        | Same as protect: rejoin, respawn and restock instead of escalating.                                                                                                                                                                                    |
| `announce`               | true         | Uses titles and chat. The quarry sees "X is hunting you", the head-start countdown, kills, and the end of the hunt.                                                                                                                                    |

**Kills.** A kill counts only when the quarry dies from the hunter's own hit,
melee or arrow. Deaths from falls, lava or other mobs don't count. The quarry is
`respawning` until it returns, then gets the respawn grace period.

**Decision.** Hunt requires `jev` and `TYPESAFE_API_KEY`, like protect. Jev
makes the combat choices. Calm phases (search, pursuit, healing when out of
combat) follow rules and make no model calls, like protect's calm moments.

**Completion.** Unlike protect, hunt can reach `completed` (`ALL_KILLED` or
`FIRST_KILL`). Losing the quarry is a normal phase, not an escalation, so
`TARGET_LOST` does not apply.

### Access and consent

- Real players can be hunted only by an `admin` principal. An `agent`-role
  principal can hunt only managed characters (duels and testing). The bridge
  checks this at start, and the pack checks it again at registration using the
  managed-character registry.
- Only admins can start a `persistent` hunt of a real player, because it can
  run for up to 24 h. Every other hunt keeps the ordinary 300 s cap.
- Optional, phase 4: a quarry can type `!surrender` in chat to leave the hunt.
  This uses the beta `chatSend` event; the pack already uses beta dependencies.

## Seams to generalize first (implemented, no behavior change)

Guardian-specific code sat in shared places. Phase 1 extracted these seams;
the existing protect, goal and pack tests pass unchanged.

1. **Goal kinds** (`src/controller/goal-kind.ts`). `GoalService` dispatches
   through a per-type registry instead of protect special cases:

   ```ts
   interface GoalKind<G> {
     defaultDecision: DecisionMode;
     decisions: readonly DecisionMode[];
     batch: boolean; // needs DecisionProvider.evaluate
     persistent(goal: G): boolean; // long limits, revive before start
     validate(goal: G, behavior: Behavior): string | undefined;
     run(goal: G, run: GoalRun): Promise<ControlResult>;
     release?: (status: GoalStatus, agents: AgentService) => Promise<unknown>;
     escalated?(status: GoalStatus): void; // finish() hook
   }
   ```

   `reactive-goal.ts` covers follow, farm and retreat; `protect-goal.ts` covers
   protect. `persistent.ts` holds the shared session loop (`runSessions`),
   `revive`, the chest restock (`prepareCombatant`), and `kitted`. Only the
   ward registration and the recovery counters stay guardian-specific. Hunt
   adds `huntGoalSchema` to the start union and one registry entry. The
   decision and long-limit refine messages still name protect; generalize them
   then.

2. **Tactical helper** (`src/controller/tactical.ts`). `Tactics` owns action
   receipts and evidence counters, engagement outcomes measured by goal-supplied
   `combatMeasures`, visibility-recovery windows, the batched Jev decision
   (`decide`: fault retries, the reassessment window, `activity` bookkeeping),
   and escalation snapshots with goal-supplied `escalationContext`.
   `TacticalProgress` holds the shared status fields. `ProtectController` keeps
   its plan, search, calm routine, stale-decision revalidation and loop.
3. **Pack assignment interface.** `agent-protection.ts` is split:
   - `agent-perception.ts`: `witnessed`, `noticed`, `struckBy`, `hostile`, the
     shared `entityHurt`/`playerSpawn` fan-out (`onEntityHurt`, `joinedAt`),
     shield helpers, and `Track` with `refreshTrack` and `searchGaze`.
   - `agent-protection.ts`: guardian authority, plus `protectionAssignment`.
   - `agent-assignment.ts`: the `Assignment` interface (`checkActive`,
     `grantsStrike`, `authorizeStrike`, `checkStep`, `target`, `lastSeen`,
     `glance`, `track`, `threats`, `observedDamage`, `shieldReflex`, …) and
     `assignmentFor`, `authorizeStrike`, `trackAssignment`, `clearAssignment`.

   `agent-behavior.ts` (`startAssignedBehavior`) and the tick loop, delegate and
   release paths in `agent-controller.ts` go through the interface. Phase 2
   adds the hunt registry to `assignmentFor`/`clearAssignment`, makes each
   registration clear the other kind, and subscribes `entityDie` in perception.
   The pack test mock lacks `entityDie`, so extend it then.

4. **Wire protocol.** Both copies are identical: `op: "hunt"` with
   `hunt?: HuntConfig | null`, `ActionGuard.hunt`, `NativeBehavior.kind`
   `"pursue"`, `HuntView`/`HuntQuarryView`/`HuntKill`, and
   `AgentObservation.hunt`. The pack rejects `op: "hunt"` with
   `HUNT_UNSUPPORTED` until phase 2. Native behaviors stay internal-only.

## Native hunt layer (`behavior-pack/src/agent-hunt.ts`)

- **Registration.** Resolve names to online players on every check, not once,
  because entity IDs change on relog. Quarry need not be visible at start, which
  differs from protect. Store the arena, head start, grace period and
  per-quarry state (`hunting | killed | respawning | grace | offline |
other_dimension | out_of_bounds`).
- **Per-tick tracking** (`track(steer)`):
  - Face the nearest witnessed huntable quarry. If none is witnessed, face a
    noticed one.
  - Otherwise follow the guardian's pattern: a short extrapolation, then a
    sweep.
  - Witnessed quarries update `last_seen`, including velocity for heading.
  - In compass mode, record a `ping` at each interval. A ping is the only
    hidden-coordinate read, and it is never an aim point.
  - Limit raycasts by checking non-focused quarries every 4 ticks.
- **Kill credit.** An `entityDie` event for a quarry counts as a kill only when
  its damage source is the hunter, directly or by the hunter's arrow. Each kill
  is recorded with an ID for receipts and announced. Any quarry death sets
  `respawning`; on respawn the quarry enters `grace`. Under `all_killed`, a
  killed quarry becomes `killed` and leaves the hunt.
- **`checkHunt(guard, target)`** runs before every strike, bow release and
  pursuit step. It requires:
  - the assignment is active and owned, and the head start is over;
  - the target is a huntable quarry (not killed, respawning, in grace or out
    of bounds);
  - the target is witnessed and alive, in the same dimension, and inside the
    arena;
  - the target is not the hunter or another managed hunter of the same quarry.

  Self-defense against non-quarry attackers reuses the guardian evidence check
  under `allow_retaliation`.

- **Behaviors** (one bounded window each):
  - `pursue`: close on a witnessed quarry for up to 40 ticks. It uses direct
    checked steps, then `planRoute` legs, and sprints if
    `SimulatedPlayer.isSprinting` is writable in our pinned beta. Otherwise it
    uses a speed multiplier (verify first). It stops on reach (melee range or a
    clear bow lane), a lost quarry, the arena edge, or an interruption by a hit
    or threat.
  - `engage` `melee`/`bow`: the guardian executor, including the shield,
    defensive maneuvers and bow interruption, with `checkHunt` in place of
    `checkDefense`.
  - `search`: walk to a bridge-chosen waypoint, which native code checks is
    inside the arena and on dry ground. It finishes early when any quarry is
    witnessed or noticed.
  - `recover`, `escape`, `resupply`: reused unchanged.

## Bridge policy and controller

- `src/controller/hunt-policy.ts`: `huntGoalSchema`, `huntPlan(goal, view)`,
  `refreshHuntOption`.
  - **Routine (rules, no model call):**
    - No quarry is known: search toward the freshest of last seen, last
      heading, compass ping, or an arena sweep waypoint.
    - A quarry is visible but beyond 6 blocks and the hunter is not under
      attack: pursue the nearest.
    - Calm and at 10 HP or less: heal.
  - **Contact questions (Jev):** asked when a huntable quarry is within 6
    blocks, the hunter is taking damage, or more than one quarry is visible.
    Activities are:
    - `quarry_i`: melee, bow or unarmed bundles from real inventory;
    - `pursue_i`;
    - `recover`;
    - `escape`;
    - `defend_i`: retaliation.

    Instructions tell Jev to kill the quarry while keeping the hunter alive:
    weigh remaining quarry health, its own health, and whether disengaging to
    heal loses the quarry.

  - Non-quarry players never appear as options.

- `src/controller/hunt-controller.ts` runs the loop on the shared tactical
  helper. Losing the quarry means search, not escalation. Escalations are
  `QUARRY_LOST` (only with `give_up_after_ms`), repeated action failure, reassess
  exhaustion, and `RESULT_UNKNOWN`.
- `GoalStatus.hunt` holds the phase, a per-quarry list (name, state, kills, last
  seen, last ping, grace_until), kills, strikes, observed quarry damage,
  pursuit distance, searches, decision source and counts, and `guardian`-style
  recovery counters when persistent.
- Update `agent_goal`: the tool description and the `inputSchema` hunt fields.
  Update the README `agent_goal` section.

## Phases and acceptance gates

0. **Land the in-flight guardian work.** The `feat/guardian-self-defense`
   branch has about 3.9k uncommitted lines. Merge it first, then branch
   `feat/hunt-goal` from `main`.
1. **Seams.** Goal kinds, `runPersistent`, the tactical helper, the pack split,
   and the protocol additions with stubbed hunt types. Gate: all existing tests
   pass unchanged, `bun run pack:build` output is committed, and the protocol
   parity test passes.
2. **MVP (implemented; live validation pending).** Sight tracking, Jev
   combat with rule-based search and pursuit, kill credit, head start, arena,
   respawn grace, retaliation, `give_up_after_ms`, non-persistent. It also
   includes, earlier than planned, up to 8 quarries and `until: limit`.
   - Native: `agent-hunt.ts` (registry, per-tick tracking, `checkHunt`,
     retaliation, kill credit through `entityDie`, announcements) and the
     `pursue` behavior and waypoint `search` in `agent-behavior.ts`.
   - Bridge: `hunt-policy.ts`, `hunt-controller.ts`, `hunt-goal.ts`,
     `AgentService.hunt`, tool schema, README.
   - The access rule is enforced only in the pack, at registration and on every
     resolution. A forbidden quarry fails the goal (`needs_plan`
     `HUNT_TARGET_FORBIDDEN`) instead of failing `start`.
   - Tests: `tests/hunt.test.ts` (policy), hunt cases in
     `tests/agent-controller.test.ts` (pack) and `tests/agent-goals.test.ts`
     (goal service).
   - Remaining gate: the local live run (a stand-in quarry on `retreat`, then
     an armed one), including whether sprinting speeds up a simulated player.
3. **Multi-quarry, compass, persistent.** Up to 8 quarries, `until: limit` with
   respawn grace, compass pings, rejoin, respawn and resupply. Gate: unit tests
   for ping cadence, no ping use in `sight` mode, and grace after respawn; a live
   two-quarry run; a persistent run across a BDS restart.
4. **Real-player acceptance.** Run on the VM with a consenting player in an
   arena (the world has keepInventory on). Add optional `!surrender`. Record
   results in `docs/hunt-goal-evaluation.md`, in the same format as the protect
   evaluation.
5. **Optional skill.** `.agents/skills/mc-hunt`: set up the arena, confirm
   consent, start, monitor with `wait`, and clean up. This would sit alongside
   `mc-encounter`.

## Risks and known limits

- **Speed parity.** A sprinting player outruns a walking SimulatedPlayer. Check
  sprint support early in phase 2. If it isn't available, use a speed effect
  scaled by an optional `difficulty`.
- **Movement.** Movement is dry ground only, so a quarry can escape by swimming,
  pillaring up or closing doors. Bows and compass mode partly offset this; the
  rest is documented as limits.
- **Guardian interplay.** If a guardian protects the quarry, the hunter's hits
  count as evidence and the guardian retaliates. The hunter can defend itself
  only under `allow_retaliation: mobs_and_players`. That setting gives a
  hunter-versus-guardian duel, so it needs its own live test.
- **Perception cost.** Up to 8 quarries plus guardian registrations stay within
  the existing cap of 64 registrations. Throttle raycasts as described above.
