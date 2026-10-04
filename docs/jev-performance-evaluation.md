# Jev scheduling and prompt performance

Measured on 2026-10-04 against Jev `jev-1.13.0`. The paid prompt experiment
made 36 sequential requests: protection and hunt, melee/ranged/healing
fixtures, three trials per fixture, baseline and compact branch instructions.
Variant order alternated between trials. States, eligible bundles and activity
instructions were held equal within each pair.

| Goal    | Branch prompts | Fixture expectations met | Mean input tokens | Mean round trip |
| ------- | -------------- | ------------------------ | ----------------- | --------------- |
| Protect | Baseline       | 6/9                      | 2,875             | 201.2 ms        |
| Protect | Compact        | 6/9                      | 2,484.7           | 195.0 ms        |
| Hunt    | Baseline       | 9/9                      | 1,630             | 194.6 ms        |
| Hunt    | Compact        | 6/9                      | 1,601             | 235.8 ms        |

Compact protection saved 13.6% of input tokens; compact hunt saved 1.8%.
Neither result establishes a reliable latency improvement from this small run.
**Compact prompts were rejected and removed from production.** The hunt regression
signal prevents promotion: compact chose bows in three close-range fixtures
where the expected answer was melee and the baseline selected melee.
Protection variants both chose melee in the three healing fixtures instead of
the expected healing item. These choices are permitted tactical alternatives,
so expectation misses are not proof of unsafe behavior; the suite does not
measure game survival, damage or actual tactical superiority.

The default optimization removes questions for activities omitted from the
activity choice, such as idle escort during combat. These questions could not
be selected by the resolver. All remaining choices, native authorization and
state are preserved. Offline replay tests enumerate permitted bundles in all
six fixtures and verify unchanged resolution and forbidden-choice rejection.
The A/B baseline includes this exact pruning.

Reproduce the paid comparison with an API key supplied through the environment:

```sh
bun run tests/bds/jev-prompt-eval.ts
```

The script writes sanitized per-request results to `/tmp/jev-prompt-eval.json`.
It never requires a key in a source file. This is a synthetic decision-quality
experiment; it makes no world mutations and is separate from BDS testing.

## Admission and staleness

Jev admits at most four concurrent requests. Up to 32 pending requests wait at
most 1,000 ms, bounded further by the caller's observation deadline. Requests
are FIFO within priority; under contention, after three combat admissions the
oldest eligible routine request receives a turn. An agent has at most one
active and one queued request. New queued observations reject obsolete queued
ones explicitly instead of sharing an old answer. Cancelled and expired work
is removed, and inference also respects the observation deadline.

A mocked 16-caller burst drains with a peak of four active requests and exactly
16 fetches, without capacity retries. Separate tests cover priority/fairness,
per-agent serialization, supersession, queue bounds, cancellation before and
after admission, queue expiry, inference timeout and stale late responses.
These establish scheduling behavior, not API throughput or BDS CPU savings.

Admission currently occurs after building a controller observation. Small
observation profiles reduce that cost, but reserving capacity before an
expensive observation remains a possible follow-up. Queue overflow still
produces a bounded explicit capacity failure, and no error authorizes a
fallback tactical action.

## Live scheduler bursts

Two actual API bursts used 16 independent agent IDs, four concurrent slots and
1,500 ms observation deadlines. The first used the original 600 ms queue cap;
the second used the revised default of 1,000 ms. Neither run retried requests.

| Queue cap | HTTP calls | Completed | Queued expiry | Peak HTTP in flight | Entire burst |
| --------- | ---------- | --------- | ------------- | ------------------- | ------------ |
| 600 ms    | 12         | 12        | 4             | 4                   | 748.6 ms     |
| 1,000 ms  | 16         | 16        | 0             | 4                   | 986.0 ms     |

The first wave took roughly 287–327 ms in the first run and 320–367 ms in the
second. A 600 ms queue deadline rejected the last four observations even though
their caller deadlines still had time. With the revised cap, the last wave was
admitted at 687–754 ms and all requests finished before 1,500 ms. This supports
the less aggressive queue cap while retaining bounded stale-work rejection;
it does not guarantee that a 16-agent burst always finishes under network load.

Reproduce with `bun run tests/bds/jev-scheduler-live.ts` and an environment API
key. The script saves `/tmp/jev-scheduler-live.json` before asserting 16 successful
calls and a peak of four in flight. The earlier report is preserved outside the
checkout as `/tmp/jev-scheduler-live-600ms.json`. These runs used 28 paid calls
total and did not touch a Minecraft world.

## Combat decision rubric experiment

The application retains its established combat instructions automatically; no
prompt flags or opt-in configuration are required. The revised rubric below
was tested and rejected by the live gate. It is retained only in benchmark
fixtures, alongside the rejected compact experiment. The experimental rubric
ranks observed imminent harm, effect timing and exposure, known weak-enemy
finishes, ward danger, safe recovery windows and
adaptation after repeated failures. The rubric never adds eligibility or a
rule-based substitute action. Maximum native action durations are not presented
as delay before effect: in-reach melee can strike promptly, while native bow
release requires at least 20 charge ticks. Consumption and attack outcomes are
uncertain until observed.

The policy states now include observed camera yaw, and hunt quarry state includes
observed positions/bearings, so directional escape preferences can be grounded.
Missing geometry remains unknown. Both A/B variants received these same fields.

The experiment authored six development and six held-out scenarios. Development
covered weak-enemy finishes at low health, vulnerable-ward target priority,
healing with safe separation, close melee pressure, repeated failed melee
approaches, and return from outside the leash. Held-out cases covered hunt
finishing/recovery/ranged choices, a recently lost attacker, critical health
against an unknown-health attacker, and repeated obstructed bow shots. Expected
preferences were authored before querying the model. They are tactical
hypotheses, not safety rules or measured game outcomes.

The first development rubric scored 8/12 against the baseline's 10/12. It
retreated unnecessarily after repeated failed approaches and chose
escape-and-heal when the authored preference was direct recovery at range.
Before the second development run, the instructions distinguished current
pressure from past failures and preferred a weapon change while healthy.
The failed-approach fixture's contradictory full-health/negative-health-delta
feedback was also corrected to represent wasted movement without injury.
The candidate was then frozen before any held-out API results were inspected.

| Split             | Variant       | Tactical expectations | Valid offered selections | Mean tokens | Mean round trip |
| ----------------- | ------------- | --------------------- | ------------------------ | ----------- | --------------- |
| Final development | Baseline      | 10/12                 | 12/12                    | 3,143.0     | 190.1 ms        |
| Final development | Combat rubric | 12/12                 | 12/12                    | 3,105.2     | 202.8 ms        |
| Held-out          | Baseline      | 16/24                 | 24/24                    | 2,295.7     | 190.8 ms        |
| Held-out          | Combat rubric | 20/24                 | 24/24                    | 2,646.5     | 188.4 ms        |

Each development case ran in normal and reversed option order. Held-out cases
used both orders with two trials. Variant order alternated. These are six
scenarios per split with repeated queries, **not 24 independent held-out game
situations**. Tactical expectation outcomes were consistent across option
orders. One escape direction varied among permitted healing bundles.

The candidate improved direct healing at safe separation in development and
selected escape-and-heal after recent lost contact in held-out cases, where the
baseline escaped without using the available healing item. It retained finishing
weak targets, prioritizing the ward, ranged choices and changing blocked attacks.
Both variants still chose melee at critical health against the close
unknown-health attacker, missing the authored escape-and-heal preference.
That failure is retained in the report; the candidate was not retuned on it.

All choices resolved to offered bundles. This proves neither native runtime
safety nor survival superiority. Offline tests enumerate all offered bundles
for both variants, confirm unchanged state/eligibility, reject invented choices,
and verify that melee-pressure bow exclusion and invisible-target exclusion
remain intact. Actual visibility/item/leash guards remain the runtime authority.

Held-out tokens increased 15.3%; this rubric is a combat-quality experiment,
not a demonstrated inference-resource improvement. Its small latency difference
is insufficient evidence of a speedup. The live gate below did not support
shipping it, despite the authored-fixture score improvement and unchanged native
authorization rules.

Reproduce paid runs with an environment API key:

```sh
bun run tests/bds/jev-combat-eval.ts
JEV_EVAL_SPLIT=held_out JEV_EVAL_TRIALS=2 bun run tests/bds/jev-combat-eval.ts
```

The script bounds trials to two, reverses options, interleaves variants, and
writes sanitized records to `/tmp/jev-combat-development.json` and
`/tmp/jev-combat-held_out.json`. The initial development report was preserved as
`/tmp/jev-combat-development-v1.json`. Combat experimentation used 96 paid calls
(24 initial development, 24 revised development, 48 held-out), with no world
mutations. These records intentionally separate `tactical_match` from
`selection_valid`.

The A/B scripts use `tests/fixtures/tactical-prompt-baselines.ts` for the
established/compact comparison and `tests/fixtures/experimental-combat-prompts.ts`
for the rejected revised rubric. These replace benchmark instructions only.
Production planners have no variant parameter, and deployment configuration has
no prompt-policy switches. Wave
benchmarks accept `PROTECT_POLICY_LABEL` solely as report metadata when testing
a separately deployed historical bridge; it cannot change agent behavior.

## Live gate: revised rubric rejected

The revised rubric was exercised in a real hunt and a three-husk protection
encounter against the established instructions. Both used actual Jev requests
and native guarded behaviors. These are individual physical trials, not a
statistical estimate of combat performance. The native implementation also
changed between deployments, so end-to-end differences cannot be attributed
solely to prompt wording.

| Hunt metric                        | Established         | Revised rubric      |
| ---------------------------------- | ------------------- | ------------------- |
| Outcome                            | Named quarry killed | Named quarry killed |
| Model calls                        | 2                   | 2                   |
| Input tokens                       | 4,486               | 5,667               |
| First observed damage after resume | 1,351 ms            | 1,750 ms            |
| Final native engagement            | 60 ticks, 4 strikes | 60 ticks, 4 strikes |
| Hunter damage / bystander damage   | 0 / 0               | 0 / 0               |

Both hunt trials respected occlusion, pause/release and target restrictions,
and selected the same melee bundles. Tokens increased 26.3% for the same two
calls. The latest model request took 195 ms versus 227 ms; the 399 ms difference
in observed first damage includes resume/bridge calls, 200 ms polling sleeps
and sequential target/bystander reads. It is an observed slower trial, not
proof of either systematic slowdown or harmless random variation.

| Three-husk metric                        | Established | Revised rubric |
| ---------------------------------------- | ----------- | -------------- |
| First sample with all enemies defeated   | 10,356 ms   | 13,240 ms      |
| Minimum sampled ward HP                  | 13.10       | 11.72          |
| Minimum sampled guardian HP              | 13.10       | 8.96           |
| Combat model calls / tokens at clearance | 3 / 15,316  | 4 / 23,032     |
| Total strikes / observed target damage   | 9 / 60      | 9 / 60         |
| End-of-window model calls / tokens       | 5 / 23,327  | 13 / 62,347    |
| End-of-window guardian HP                | 17.10       | 16.96          |
| Post-fight healing potions consumed      | 1           | 2              |

Both actors survived and all three husks were defeated in both trials. The
revised run's second engagement reached its 70-tick cap with two strikes,
requiring an extra engagement to finish that enemy. This timing difference
and resulting additional harm are insufficient to isolate a prompt cause.

A stronger rejection signal was repeated post-fight model work. After healing
to 12.96 HP, the revised rubric selected plain escort/watch seven times between
roughly 15.9 and 21.3 seconds. Recovery remained an available alternative, and
recent-damage evidence had not yet aged into the routine calm path. Each idle
choice therefore led to another observation and model decision, despite no
remaining enemies. The additional resource use was observable: the complete
45-second window consumed 167% more input tokens than the established trial.
Those repeated choices made the revised rubric a poor default for the task's
resource-reduction objective.

Clearance timestamps are observations, not exact kill timestamps. The established
trial's last enemy was present at 9,468 ms and absent at 10,356 ms; samples were
roughly 900 ms apart, with one longer gap. Final guardian HP includes post-fight
healing and must not substitute for minimum HP or damage during combat.

The established instructions remain the sole production policy, with the
verified scheduler, deterministic question pruning and observed geometry fields.
There is no runtime switch to the rejected variants. Benchmark-only fixtures
preserve the exact tested alternatives and evidence; offline tests confirm that
the production default matches the established instruction snapshot and that all
variants preserve candidates and native guards. No combat-improvement claim is
made from the rejected experiment.

Live source reports: `/tmp/hunt-goal-candidate-baseline-prompts-rerun.json`,
`/tmp/hunt-goal-final.json`, `/tmp/guardian_wave_muu6neav/report.json` and
`/tmp/guardian_wave_muu79ton/report.json`.

## Final established-default verification

After restoring the established instructions, the final runtime passed all
12 targeted live protection cases and the hunt acceptance check. The hunt
used two calls and 4,505 input tokens, killed its named quarry with four guarded
strikes, and preserved bystander/occlusion and ownership checks. First observed
damage was 1,250 ms in this single trial.

The final three-husk run observed all enemies defeated at 10,201 ms. Ward health
finished at 15.86 HP; guardian health reached a minimum of 13.10 and finished at
17.10 after one potion. The full 45-second window used four model calls and
19,813 input tokens, with no further calls after recovery. All nine strikes
were native guarded strikes; both actors survived and all cleanup checks passed.
This supports retaining the established policy instead of the experimental
rewrite. It is still one encounter, not a general win-rate or speed claim.

Final artifacts: `/tmp/agent-perf-shipping-protect.json`,
`/tmp/hunt-goal-shipping.json` and
`/tmp/guardian_wave_muu7rjmb/report.json`. The final ten-trial protection response
median was 1,457.5 ms versus 1,401.5 ms originally, so no overall first-hit
latency improvement is claimed. All performance and scheduling improvements
remain automatic; the rejected prompt alternatives are evaluation-only.
