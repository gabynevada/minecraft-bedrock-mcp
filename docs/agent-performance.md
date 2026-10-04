# Agent response and world-work performance

This change reduces redundant sensing and bridge requests while retaining
native action authorization. Jev continues to choose tactical actions; none of
the scheduling or sensing optimizations creates a combat rules fallback.

## Runtime changes

- Internal observations have `full`, `combat`, and `escort` profiles. Full is
  the compatible default. Combat skips the 45 block rays but retains visible
  entities, inventory and checked movement. Escort omits block rays, entity
  sweeps, inventory and movement probes; `sampling.omitted` explicitly marks
  those empty placeholders as unknown. Public ordinary observations remain full.
- A quiet protector maintains a renewable native escort, including while
  holding position. Damage, threat, navigation and action notifications wake
  its bridge controller. Otherwise it reconciles on a one-second heartbeat;
  a combat-profile refresh checks inventory and other context at least every
  five seconds, or sooner for shorter configured calm check intervals.
  Known damage or threat notifications select a combat observation immediately,
  avoiding an escort request followed by a second request for combat details.
- Cheap escort observations can only renew an existing live matching intent.
  Low or unknown health, incomplete evidence, a missing/stale threat frame,
  pressure, lost tracking and navigation problems require combat observations
  before policy evaluation. Native movement and strike guards remain fresh.
- Action completion waits use owner/action-scoped notifications and an
  authoritative status read, replacing repeated 150 ms status polling on
  compatible packs. A one-second reconciliation bounds dropped hints; older
  packs retain 150 ms action polling. Cursors captured before submission and
  observation prevent completion/subscribe races.
- Native notifications are bounded and coalesced, posted independently of
  long ordinary task batches. The new endpoint requires a per-connection pack
  capability token and matching world generation. Notifications carry wake
  hints, never observation or action authority. Pack registration retains the
  existing trusted internal-network boundary.
- Threat detection filters irrelevant entities before visibility raycasts.
  Compatible visibility results and player-name resolution are shared only
  during a synchronous perception pass. Pose changes invalidate sight results;
  attack authorization explicitly requests fresh visibility.
- Navigation planning uses a shared FIFO allowance of two planning batches
  (at most six native navigation calls) per tick. Waiting for admission is not
  mistaken for a failed route. Equipment checkpoints are staggered across
  agents instead of all running on the same tick. Native calls remain atomic:
  this is not a hard cap on total engine tick time.
- Jev admission uses a bounded fair queue instead of rejecting every fifth
  concurrent request. Pending work is per-agent, cancellable, and constrained
  by observation deadlines. See the [Jev evaluation](jev-performance-evaluation.md)
  for queue and prompt experiments.

These improvements run automatically. The established combat instructions are
retained with exact question pruning: the compact and rewritten combat variants
did not pass their evaluation gates. There are no new performance or prompt
switches to configure; rejected variants exist only in evaluation fixtures.

## Reproduction and interpretation

Use the [local-test-world skill](../.agents/skills/local-test-world/SKILL.md)
with matching compiled pack and bridge source. Enable manual agents and provide
Jev credentials through the environment. Never print or commit credentials.

```sh
AGENT_PERF_LABEL=baseline AGENT_PERF_OUTPUT=/tmp/agent-baseline.json \
  bun tests/bds/agent-performance.ts
AGENT_PERF_LABEL=candidate AGENT_PERF_OUTPUT=/tmp/agent-candidate.json \
  bun tests/bds/agent-performance.ts
PROTECT_FILTER='ten native melee' bun tests/bds/protect-goal.ts
bun tests/bds/reactive-controller.ts
```

Run versions sequentially on the same otherwise idle host. The load fixture
uses 1, 4, 8 and 16 guardians with a shared ward, quiet escort and blocked
navigation. It records raw bridge counters, per-agent observation frequency,
goal state, and separate container cgroup CPU deltas. All goals and characters
are cleaned up. These calm load cases must make zero model calls; live combat
tests are separate and consume API credits.

Container CPU is reported as CPU-seconds per elapsed second (average cores).
Wall-clock tick intervals report delays, not engine MSPT or attribution to one
function. Short unseeded live trials provide comparative evidence, not a
production capacity guarantee. Native tests additionally verify exact omitted
work and fresh visibility at strikes.

## Measured native load

The final matched comparison used two clean local BDS deployments, sixteen
survival guardians and one stationary ward, and a 12-second measurement window
per phase. Each phase started a fresh MCP client after removing every previous
agent and goal. Baseline source was `90817c3`; the candidate was the working
change based on that revision. Both used the same fixture, quiet check interval
of zero, no equipment and no model calls. These measurements isolate native
sensing, navigation and bridge coordination; they do not measure Jev latency.

| Sixteen-guardian scenario | BDS average cores, baseline → candidate | BDS CPU reduction | Observations / agent / second, baseline → candidate | Observation reduction | Recent tick p95, baseline → candidate |
| ------------------------- | --------------------------------------- | ----------------- | --------------------------------------------------- | --------------------- | ------------------------------------- |
| Quiet escort              | 0.286 → 0.207                           | 27.5%             | 2.286 → 0.989                                       | 56.7%                 | 77 → 56 ms                            |
| Blocked navigation        | 0.435 → 0.308                           | 29.1%             | 2.172 → 1.448                                       | 33.3%                 | 72 → 59 ms                            |

The blocked fixture retains guardians behind a fence while their ward remains
visible more than five blocks beyond their stopping position. Every goal stayed
running, no guardian teleported, and all goals and players were removed without
cleanup errors. Neither version recorded failed, cancelled or timed-out bridge
tasks in these matched windows. Candidate BDS logs contained no scripting
errors, warnings, watchdog reports or exceptions. Bridge CPU was 0.0204 → 0.0175
cores for quiet escort and 0.0184 → 0.0182 for blocked navigation.

Tick p95 uses the bridge's most recent 256 samples, so its window can slightly
include setup. Tick telemetry is uploaded in batches; counter-delta tick means
are approximately 50 ms in both versions and should not be read as exclusive
native CPU measurements. These are individual short runs, with no confidence
interval or production scaling claim.

The earlier exploratory matrix covered 1, 4, 8 and 16 guardians. Quiet escort
observation rates fell from 3.50/3.58/3.08/2.03 to 0.92/0.94/0.96/0.87 per agent
per second. BDS CPU was effectively unchanged at one guardian, and lower at
4, 8 and 16. The first blocked fixture put the ward within stopping distance;
those blocked rows are superseded by the corrected blocked-only run. The matrix
also exposed removed-agent lease renewals accumulating across phases. That
lifecycle bug is fixed, and the fresh-client sixteen-agent comparison above
removes that confound in both versions. Prefer it over the exploratory matrix
for the final CPU claim.

Raw local artifacts (outside the checkout):

- `/tmp/mcp-agent-perf-baseline16-isolated.json` and
  `/tmp/mcp-agent-perf-candidate16-isolated.json`: final matched comparison,
  raw CPU counters, bridge task counts, goal states and agent snapshots.
- `/tmp/mcp-agent-perf-baseline.json`: exploratory matrix; use quiet rows only.
- `/tmp/mcp-agent-perf-baseline-blocked.json`: corrected exploratory blocked rows.
- `/tmp/mcp-agent-perf-candidate.json`: exploratory candidate matrix before the
  removed-agent lease fix.
- `/tmp/mcp-agent-perf-candidate16-bds.log`: final candidate native log.

Installed `scripts/main.js` SHA-256 was
`ec5c763fc12711ac40ec8cce1c5ff6b440251bbad13b5e9a3d07dab376571553` for baseline
and `c049aca4286afded5656d9304340c4383a3eaab38dff60f5d27d82746b5382b0` for
candidate. Deployment also checked the installed pack against its corresponding
compiled checkout. The final candidate includes the removed-agent lease fix;
these calm cases made no prompt requests.

Reproduce an isolated comparison with the appropriate version deployed first:

```sh
AGENT_PERF_COUNTS=16 AGENT_PERF_LABEL=baseline16-isolated \
  AGENT_PERF_OUTPUT=/tmp/mcp-agent-perf-baseline16-isolated.json \
  bun tests/bds/agent-performance.ts
# Deploy the candidate pack and bridge, then run the same fixture:
AGENT_PERF_COUNTS=16 AGENT_PERF_LABEL=candidate16-isolated \
  AGENT_PERF_OUTPUT=/tmp/mcp-agent-perf-candidate16-isolated.json \
  bun tests/bds/agent-performance.ts
```

## Live response checks

Ten identical native melee-response trials succeeded on the original version
and on the response-fix candidate with the trial combat rubric. No unprovoked
strikes occurred, and the ward retained 19 HP in every trial. Median time from
the fixture's attack command to observed attacker health loss was 1,401.5 ms
originally and 1,357 ms with that candidate (means 1,403.2 and 1,385.7 ms).
These include bridge and polling delays, and ten trials do not establish a
general combat latency improvement.

An intermediate candidate measured a 1,649.5 ms median. Its damage wake first
requested an escort observation and then requested combat detail, adding a
bridge round trip. Owner-scoped damage/threat cursors now select combat detail
on the first request when the notification is already known. Late or dropped
hints still reconcile through the ordinary observation and heartbeat path.
The regression test covers damage/threat promotion, action/navigation-only
wakes, and preservation of urgency through later noncombat events.

Reports are `/tmp/agent-perf-baseline-melee.json`,
`/tmp/agent-perf-candidate-melee.json` (intermediate), and
`/tmp/agent-perf-final-protect.json` (the final ten-trial case). The real-Jev
reactive controller also passed all nine checks for sensing, guarded movement,
follow, retreat, farming and late-response rejection.

The protection suite also ran ten paired six-second husk encounters.
Total ward damage was 168 HP without protection and 63 HP with protection.
This validates useful protection against the unprotected control; it does not
compare the revised prompt against the previous prompt. Those prompt versions
are compared separately in the [Jev evaluation](jev-performance-evaluation.md).

All 25 distinct protection scenarios passed with the trial rubric across the
full run and a six-case fixture-correction rerun. The first run exposed stale
fixture assumptions:
optional recovery and pre-arming expected a model call before the default
15-second calm check; the regroup setup was inside the default leash; and a
levitation command did not reliably create unavailable ground steps before
damage. The corrected cases explicitly set a one-second calm check, exceed an
eight-block leash with a registered damage trigger, and verify unavailable
airborne movement before requiring a bounded landing wait. Physical effects,
native guards, real-Jev assertions and the existing landing deadline remain
required; the landing case additionally asserts no model call while waiting.

The six corrected cases all passed in
`/tmp/agent-perf-final-protect-rerun.json`. The aggregate
`/tmp/agent-perf-final-protect-validated.json` references both raw runs and
contains one successful result per scenario; earlier failed setup evidence
remains in the raw reports. Automated validation passed 1,032 tests across 65
files, both typechecks, lint, formatting, application/pack builds and generated
source synchronization.

## Final automatic default

After rejecting the trial rubric, the deployed final combination was rechecked
with the established instructions, question pruning and all runtime changes.
All 12 targeted protection cases passed, including critical offense, both
escape cases, bounded landing recovery, regrouping, projectile defense, repeated
melee strikes, bow retaliation, food and potion consumption, and recovery after
losing sight of the ward. Hunt also passed quarry occlusion, non-quarry safety,
pause/resume ownership and a real guarded kill.

The final ten melee trials had a 1,457.5 ms median and 1,434.2 ms mean, versus
the original 1,401.5 ms median and 1,403.2 ms mean. Ward health was 19 HP in every
trial. The final hunt's first observed damage was 1,250 ms, versus 1,351 ms in
the earlier established-instruction trial. These small unseeded samples show
successful responses around the original latency; **they do not establish a
general first-hit speedup**. The measured resource savings are the calm-load
CPU and observation reductions, while Jev burst admission improved without
unbounded retries.

The final established-instruction trio defeated all three husks by the
10,201 ms observation, with both actors alive, four model calls and 19,813
input tokens over the complete 45-second window. See the separate prompt
evaluation for why the costlier rewrite was rejected. No prompt/performance
opt-in is required.

Final reports are `/tmp/agent-perf-shipping-protect.json`,
`/tmp/hunt-goal-shipping.json` and
`/tmp/guardian_wave_muu7rjmb/report.json`. All fixture cleanup checks passed.
The final source passed the complete 1,032-test suite (8,436 assertions), both
typechecks, lint, formatting, application and pack builds, source synchronization
and whitespace checks. The disposable test stack, temporary credential file
and isolated baseline worktree were removed after validation.
