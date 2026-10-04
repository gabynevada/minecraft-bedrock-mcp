# Gameplay roadmap

Outstanding work carried forward from the hunt and guardian plans on 2026-10-04.
These are validation targets and proposed extensions, not shipped guarantees.
The [character guide](agents.md) and [goal reference](agent-goals.md) describe
current behavior. Completed implementation plans remain in Git history.

## Hunt

The sight-based MVP supports up to eight named quarries, head start, respawn
grace, an optional arena, attributed kill credit, and bounded search/pursuit.
`until: limit` is already implemented. Hunt requires Jev; compass tracking and
persistent hunt recovery are not implemented.

- Complete live MVP acceptance with a managed quarry running `retreat`, then an
  armed quarry. Check pursuit speed against a sprinting player rather than
  assuming simulated-player sprint support. Exercise head start, arena bounds,
  respawn grace, kill attribution, cancellation, and forbidden-target rejection.
- Run a two-quarry encounter and a hunter-versus-guardian duel. Preserve the
  existing access boundary: gameplay credentials can hunt only their own managed
  characters; hunting real players requires an administrator.
- Evaluate explicit compass tracking. Proposed pings default to ten-second
  intervals, appear in observations/status, and guide search rather than aim.
  Require cadence tests and proof that sight mode never uses hidden coordinates.
- Evaluate persistent rejoin, respawn, and resupply. Add restart acceptance with
  a preserved BDS world and explicit bridge-restart semantics; current goals
  are not durable across bridge restarts. Keep limits and respawn grace enforced.
- After local acceptance, run an arena trial with a consenting real player.
  Optional follow-ups are a surrender command and a dedicated hunt skill for
  setup, monitoring, and cleanup. Record a concise hunt evaluation when run.

Reuse [hunt policy tests](../tests/hunt.test.ts),
[native controller tests](../tests/agent-controller.test.ts), and
[goal-service tests](../tests/agent-goals.test.ts). Dry-ground movement leaves
swimming, closed doors, and vertical escape as known limits. Up to eight quarries
must share bounded perception work with other active assignments.

## Guardian navigation

Continuous native escort, witnessed trails, and explicit teleport recovery have
[live acceptance evidence](guardian-navigation-evaluation.md). Preserve the
walk-first policy: teleport only after confirmed navigation failure or sustained
extreme separation, with safe landing, cooldown, and a recorded reason.
`navigation.recovery: never` must continue to disable automatic recovery.

The broader release matrix remains incomplete, even where one course has passed:

| Course                                                        | Acceptance target                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------- |
| 60-second walk with stops and sharp turns                     | Continuous following without repeated bridge-induced stops.         |
| Sustained sprint and stop                                     | Measure speed limits and close the gap after stopping.              |
| Tree/wall detour and U-shaped obstacle                        | Complete routes that initially increase separation.                 |
| Doorway and two turns behind a wall                           | Reacquire using witnessed history without immediate teleport.       |
| Slabs, stairs, slopes, and an upper floor                     | Reach the correct elevation, not the position underneath.           |
| Unreachable enclosure, unsafe gap, water/lava boundary        | Report failure and respect the configured recovery policy.          |
| Player teleport, dimension change, logout/rejoin, and respawn | Distinguish lifecycle changes from walking failure.                 |
| Combat, pause/cancel, delayed bridge, and expired intent      | Preserve one movement owner and prevent stale escort from resuming. |
| Several guardians and a fixed-seed natural-terrain walk       | Bound planning work and avoid repeated crowding/recovery loops.     |

Target at least ten repetitions per ordinary dry-ground course, with zero
teleports or navigation-caused falls/hazard entries. On unobstructed walking
at the default three-block follow distance, target at least 95% of post-startup
samples within six blocks. Report p50/p95 separation, longest unexplained stall,
contact-reacquisition time, route calls per minute, and teleport count/reason.
Derive detour completion/time limits from course length; freeze them after the
baseline and before comparing changes. Explicit recovery trials separately
verify safe landing, cooldown, and `never` mode.

Compare native entity-follow behavior before choosing further routing changes.
Once guardian behavior passes the broader matrix, migrate hunt pursuit/search,
chest resupply, and raw navigation separately, preserving their different arena,
perception, combat, and completion rules. Hunters must not inherit guardian
teleport privileges. Scope a bounded local planner only if repeatable native
route failures justify it. Swimming, ladders, and parkour remain unsupported.

## Protection and appearance

- Improve combat contact/visibility recovery, renewed witnessed aggression,
  and positioning under multiple attackers. The latest summarized protection
  trial had zero wins in three three-husk encounters; removing the low-health
  attack ban did not establish a survival improvement.
- Measure conditional defensive movement against direct engagement with repeat
  trials before changing its default. Forecast-triggered movement is verified;
  successful dodging or reduced damage is not. See the
  [protection evaluation](protect-goal-evaluation.md).
- Verify skin appearance through a rendering Minecraft client across rename,
  death/respawn, leave/join, and preserved-world restart. API readback and the
  block renderer do not establish visual fidelity. Do not advertise presets or
  skin overrides that fail native capability checks.

## Validation workflow

Use the [local-test-world skill](../.agents/skills/local-test-world/SKILL.md) for
real movement and combat checks. Isolate fixtures, deploy matching bridge/pack
code, verify installed checksums, and distinguish a preserved-world restart from
the disposable fixture's reset. Keep raw traces outside the checkout and commit
concise reports with revision, settings, repetitions, failures, and limitations.
Model-backed trials spend API credits and transmit the fixture observations;
configure them deliberately. Unit mocks cannot establish real walking or combat.
