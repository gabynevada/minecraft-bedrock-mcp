# Guardian navigation evaluation

Tested against the pulled baseline `2bab73f` and the working changes on
`feat/guardian-navigation`, using local Bedrock 1.26.52.3. The implementation
moves calm escort into a renewable native intent, preserves routes between
bridge observations, and makes teleport recovery explicit.

## Reproduce

Use the [local-test-world skill](../.agents/skills/local-test-world/SKILL.md).
This is a disposable flat-world fixture; restarting BDS resets its world.

```sh
MCP_AGENT_MODE=manual .agents/skills/local-test-world/scripts/bds.sh up
.agents/skills/local-test-world/scripts/bds.sh pack
docker compose -f docker-compose.bds-e2e.yml -f tests/bds/navigation.compose.yml up -d --build bridge
NAV_COURSE=walk NAV_SECONDS=60 NAV_ROUNDS=10 NAV_OUTPUT=/tmp/guardian-walk.json bun tests/bds/guardian-navigation.ts
NAV_COURSE=stairs NAV_OUTPUT=/tmp/guardian-stairs.json bun tests/bds/guardian-navigation.ts
NAV_COURSE=wall NAV_OUTPUT=/tmp/guardian-wall.json bun tests/bds/guardian-navigation.ts
NAV_COURSE=blocked NAV_OUTPUT=/tmp/guardian-blocked.json bun tests/bds/guardian-navigation.ts
NAV_COURSE=separation NAV_OUTPUT=/tmp/guardian-separation.json bun tests/bds/guardian-navigation.ts
NAV_COURSE=separation NAV_RECOVERY=never NAV_OUTPUT=/tmp/guardian-never.json bun tests/bds/guardian-navigation.ts
NAV_COURSE=unsafe NAV_OUTPUT=/tmp/guardian-unsafe.json bun tests/bds/guardian-navigation.ts
.agents/skills/local-test-world/scripts/bds.sh down
```

The compose override supplies a placeholder provider key and points the provider
hostname at a closed local port, so Jev calls cannot leave the container. It does not alter production decision logic.
Restore the normal bridge or tear down the stack afterward. The fixture requires
zero model calls, full guardian health, actual ward travel and completed ward
movement. It checks native teleport counters and position discontinuities.

The ward uses a fixed queue of ordinary movement actions, independent of the
guardian navigator. Reports include every position sample, goal status, elapsed
time, planned movement ticks, separation percentiles, revision/dirty flag, BDS
version and checksums for every installed pack script. The test refuses to run
against scripts that differ from the local compiled output.

## Completed live checks

**Ten one-minute steady walks passed.** Across 1,420 post-startup samples,
100% were within six blocks; median separation was 3.57 blocks, p95 4.12,
and the maximum was 4.22. The wards traveled 2,589.94 blocks in total. There
were zero teleports, zero route replans on flat ground, zero model calls and
no guardian damage. The 12,000 planned movement ticks took 640.23 seconds of
measured wall time. Raw traces: `/tmp/guardian-verified-walk.json`.

| Course                                         | Result                                                                     | Teleports               |
| ---------------------------------------------- | -------------------------------------------------------------------------- | ----------------------- |
| Six-step staircase, 20 seconds (two runs)      | Completed; 100% within six blocks, p50 3.93, p95 4.53–4.67                 | 0                       |
| Wall detour with three turns, 20 seconds       | Completed; 100% within six blocks, p50 3.55, p95 3.85                      | 0                       |
| Guardian enclosed behind newly placed walls    | Confirmed failure after 120 stalled ticks and four distinct route attempts | 1, `NAVIGATION_FAILED`  |
| Ward teleported over 64 blocks away            | Recovered after sustained separation                                       | 1, `EXTREME_SEPARATION` |
| Extreme separation with `recovery: "never"`    | Remained in search; observed more than 100 native ticks                    | 0                       |
| Hazardous landing area around a separated ward | Refused magma landing sites; recovered after safe ground was restored      | 1, `EXTREME_SEPARATION` |

Both automatic-recovery trials then moved the ward away again and observed
eight seconds without another teleport, exercising the cooldown. These runs
used normal calm-check defaults, made zero model calls, and retained full
guardian health. Reports are `/tmp/guardian-verified-{stairs,wall,blocked,separation,never}.json`.

The safe-landing trial recorded `REJOIN_NO_SAFE_SPOT` with zero teleports before
terrain was repaired, and also passed the cooldown check afterward. It and the
second staircase run verified the final pack, including the recovery-status
fix: `/tmp/guardian-delivery-{unsafe,stairs}.json`.

Repository validation: 619 tests passed across 38 files; both type checks,
lint, formatting and build passed. Pack output was rebuilt with the pinned
dependencies. Earlier overloaded-host runs timed out in the existing 50,000-step
receipt tests; the complete passing run used `bun test --timeout 60000`.

## Findings during development

An initial 20-second wall-clock comparison on flat ground recorded **0%** of
post-startup samples within six blocks on the baseline (median 19.65 blocks,
p95 36.65). Continuous escort recorded **100%** (median 4.00, p95 4.22), with no
teleports or model calls. These exploratory runs stopped at wall-clock time;
the final harness waits for the complete native movement queue and checks
actual travel, so they are supporting evidence rather than the repeat-run gate.

The first staircase runs exposed early trail consumption and a lost gaze during
native navigation. Waypoint arrival now checks elevation, retains the final
witnessed position, and uses an explicit continuous look while routing. The
subsequent six-step ascent completed with 100% of measured samples within six
blocks (median 3.93, p95 5.02), without teleport or damage.

Interrupted runs with Bedrock watchdog shutdowns are excluded. Host stalls also
affected test durations, so reports retain elapsed time and native movement
ticks instead of assuming 20 real-time ticks per second.

## Scope

This change covers dry-ground guardian escort and recovery. Unit tests cover
renewal/idempotency, cancellation, combat and ownership interruption, expiry,
height-aware arrival, witnessed-only trail use, repeated shuffling, returning
through visited terrain, and recovery authorization/cooldown.

The broader release matrix remains in the
[gameplay roadmap](gameplay-roadmap.md#guardian-navigation): doorways,
U-shaped obstacles, hazardous gaps, natural
terrain, multiple guardians, sprint limits and live cross-dimension/respawn
scenarios. Swimming, ladders and parkour are not supported by this navigator.
Hunt/resupply/raw-navigation migration is intentionally a later rollout.
Native entity-follow comparison and ten repetitions of every obstacle course
also remain follow-up benchmarks; the completed obstacle checks above do not
fulfill the full repeat-run release matrix.
