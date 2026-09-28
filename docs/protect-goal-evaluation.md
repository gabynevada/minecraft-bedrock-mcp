# Player protection evaluation

Date: 2026-09-28. Implementation and final acceptance results for
[the design](protect-goal-plan.md).

## Architecture delivered

`agent_goal` accepts `goal.type: "protect"` with exactly one actual player name
or entity ID. Acquisition requires visibility and binds one identity. The goal
keeps escorting/watching until cancelled, interrupted, expired, or unable to
continue. Reaching the player or defeating an attacker is not completion.

The behavior pack owns the damage ledger and defensive authorization. Positive,
observed, attributable damage establishes a temporary retaliation permission;
entity type and proximity do not. Hidden sources and environmental damage never
identify an attacker. Player retaliation is opt-in. Native actions revalidate
ownership, evidence, target exclusions, visibility, dimension, leash, health,
and selected item immediately before execution; bow guards also run while charging.
The protected player can remain a recent observation for two seconds while aiming,
but its current native line of sight, dimension, and leash are still checked.

The bridge builds compatible action/item choices from observed inventory, sends
the eligible branch questions in one Jev request and validates the selected path.
The selected bounded native behavior equips, tracks, approaches, and acts under
one receipt, with fresh native authorization and geometry checks every tick. Native constraints enforce
mandatory recovery/response priorities. Supported adapters cover swords/axes,
bows with ordinary arrows, drinkable healing/strong-healing potions, and selected
ordinary foods. Equivalent item stacks are deduplicated to avoid arbitrary slot
choices reducing confidence. Unknown items are not assigned invented effects.

Protection now uses Jev exclusively. `auto` and `rules` are rejected; no rules
fallback remains. A missing batch provider is rejected before control acquisition.
Unavailable or invalid decisions retry with fresh observations (250/500 ms backoff)
and stop after three consecutive failures. Close preferences among eligible
bounded bundles no longer trigger a confidence veto. Jev can select `reassess`;
that triggers bounded fresh-observation retries before explicit escalation.
Historical results below include the earlier immediate `request_plan` behavior. Status preserves original confidence and
probabilities on the selected path, and reports decision errors and
impaired coverage, and all provider attempts count against the model budget.
Recent native outcomes are supplied to Jev to help it reassess failed actions.
Idle watching, contact search, native guards, ownership, cancellation and receipt
verification remain local mechanisms. Unrelated goals retain their existing modes.

The comparisons below are historical results from earlier implementations.
Their rules modes and fallback behavior are no longer available for protection.

## Real Jev evaluation: fictional observations only

`tests/bds/protect-jev-eval.ts` submits identical hard-coded melee, ranged, and
critical-health fixtures, three repetitions per state and mode. It does not
connect to Minecraft. The final run selected the expected sword, bow, or healing
potion in all 18 decisions, with the selected branch meeting the 0.7 confidence
threshold.

| Mode                        | Decisions | HTTP calls | Median decision latency | Input tokens |
| --------------------------- | --------: | ---------: | ----------------------: | -----------: |
| Batched branch questions    |         9 |          9 |               236.47 ms |        9,291 |
| Same questions sequentially |         9 |         27 |               657.30 ms |       22,053 |

These are a small local sample of model-request latency, not in-game reaction
times or a general performance guarantee. Artifact: `/tmp/protect-jev-eval.json`.
An earlier evaluation exposed low-confidence or incorrect idle choices during
critical recovery. The fix restricts eligible root activities in code; the
confidence threshold was not lowered. Unused branch confidence does not veto a
valid selected branch.

## Real Bedrock acceptance

The local Docker BDS and restricted `/mcp/agent` endpoint are used for physical
actions. Administrative commands only prepare/reset fixtures and collect independent
ground truth. The following full-suite results use deterministic decisions without
a Jev key; the subsequent combined run uses real Jev decisions as described below.

All 15 cases in the full protection suite passed. The suite covers
native melee and projectile attribution, unprovoked-player nonaggression,
PvP opt-in, environmental damage, lost contact, repeated melee response, paired
husk encounters, bow release/cancellation, healing and food
consumption, and pause/resume identity continuity. Each paired encounter resets
health, hunger, inventory, position, difficulty, and effects. Natural regeneration
is disabled during the comparison.

| Measurement                                    | Result                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| Native melee retaliation                       | 10/10 successful responses; no strikes before the provoking attack |
| Attack-command-to-observed-retaliation latency | median 2,073.5 ms; nearest-rank p95 2,709 ms                       |
| Ten six-second husk encounters, unprotected    | 159 total HP damage; zero deaths                                   |
| Ten matching encounters, protected             | 96 total HP damage; zero deaths                                    |
| Ordinary food recovery                         | hunger increased from 11 to 16                                     |
| Healing potion recovery                        | health increased from 12 to 16                                     |

The response timing includes the provoking attack's native execution and the
test's observation round trips; it is not isolated event-to-controller latency.
The husk result is a small controlled comparison, not a guarantee of survival
or a universal percentage improvement. All ten protection goals remained running
at encounter sampling. Results report actual physical outcomes; an arrow release
alone never asserts that the target was hit.

Full-run artifacts: `/tmp/protect-native-acceptance.log` and
`/tmp/protect-native-full-results.json`. After the last guard refinements, all four
targeted live cases passed again: typed bow release/cancellation/ammunition loss,
melee retaliation, ranged retaliation, and projectile attribution. Artifacts:
`/tmp/protect-final-guards-live.log`, `/tmp/protect-guard-live-results.json`.
The dimension-change race and disallowed selected-root choice are covered by
native guard and policy unit tests respectively.

## Combined live Minecraft and Jev acceptance

After explicit user authorization to transmit the isolated test characters'
observed names, positions, inventory, and combat state, Jev was temporarily enabled
on the local bridge. The suite ran with `PROTECT_DECISION=jev`; it did not permit
the rules fallback. All 11 selected cases passed:

- Unprovoked-player nonaggression, with zero model calls during idle watching.
- Native melee retaliation, ranged retaliation using the bow, and actual shooter
  attribution from projectile damage.
- PvP-disabled and environmental-damage exclusions, and bounded lost-contact exit.
- Ten repeated native melee responses, each backed by successful Jev decisions.
- Pause/manual takeover/resume with the same protected-player identity.
- Bread selection and consumption: hunger increased from 12 to 17.
- Healing-potion selection and consumption: health increased from 12 to 16.

The melee, ranged, food, and potion cases retain goal snapshots showing nonzero
model calls, input tokens, and model-question counts alongside physical results.
The ten repeated melee trials also satisfy these checks individually. Their
attack-command-to-observed-retaliation timing was median 2,411 ms and nearest-rank
p95 2,706 ms, including native execution and observation round trips. These are
small acceptance samples, not evidence that model calls improve reaction latency.

Artifacts: `/tmp/protect-jev-live.log` and `/tmp/protect-jev-live-results.json`.
No production code changes were required by this combined run. The acceptance
harness now records per-case goal snapshots and asserts real model participation
for the relevant cases when Jev mode is requested. The key was removed from the
test bridge afterward, and the test characters were removed.

## Multi-hostile container encounter

`tests/bds/protect-wave.ts` runs an observational encounter in the disposable local
container. It requires no existing players, verifies an empty arena volume,
creates a ward and guardian with iron armor, and gives the guardian an iron sword,
bow/arrows, healing potions, and bread. Three husks spawn first; two reinforcements
arrive after 15 seconds if both characters and the goal are still active. The ward
does not fight back. The test records outcomes rather than asserting survival.

The first completed run used **rules**, with zero external model calls. The user
subsequently approved transmitting the hostile-wave observations to Jev; the
matched-mode measurement below records that later experiment separately.

- The ward died 18.531 seconds after the first wave had finished spawning.
- At that sample, the guardian had 6.2/20 HP and all five husks were alive.
- Seven of 15 sampled phases were `search`. Sampled attack receipts included
  `DEFENSE_TARGET_NOT_VISIBLE`, `OUT_OF_REACH`, and `TARGET_NOT_AIMED`.
- The guardian switched between bow and sword but defeated no enemies. The goal
  eventually stopped with `TARGET_DEAD`, after 19 counted actions and eight
  deterministic decisions. Its local observed-damage counter was only 9.66 HP;
  this reinforces that it is not a complete global damage record.
- No successful strike appears in the sampled receipts; polling does not capture
  every action, so this is not a claim that every attempted action was observed.

Artifact: `/tmp/guardian_wave_mul9sgb6/report.json`; tool-rendered before/combat/end
images are beside it. Test characters, tagged enemies, arena, and ticking area
were removed; local peaceful difficulty and natural regeneration were restored.
This exposes a material limitation beyond the single-hostile comparison: the
guardian loses effective coverage under multiple attackers and knockback. The
next candidates to improve are protected-player tracking during aiming, fresh
range checks before item/attack selection, and movement that maintains coverage.

### Jev versus rules: six-run measurement

Three runs per mode used the same armor, items, arena, and three-plus-two husk
wave schedule, in order Jev/rules/rules/Jev/Jev/rules. The measurement harness
continued observing after a controller stopped deciding, so an early model error
could not be misreported as successful protection. Reinforcements still arrived
if both characters were alive. No production policy was tuned between runs.

| Trial | Mode  | Observed ward death | Guardian HP at that sample | Husks remaining | Controller outcome                                |
| ----- | ----- | ------------------: | -------------------------: | --------------: | ------------------------------------------------- |
| 1     | Jev   |            17.687 s |                          0 |               5 | LOW_CONFIDENCE at 9.871 s                         |
| 2     | Rules |            17.682 s |                       7.30 |               5 | TARGET_DEAD after ward death                      |
| 3     | Rules |            17.806 s |                          0 |               5 | OBSERVATION_UNAVAILABLE at both characters' death |
| 4     | Jev   |            17.340 s |                       0.68 |               5 | JEV_UNAVAILABLE at 8.648 s; HTTP 503              |
| 5     | Jev   |            18.279 s |                       6.06 |               5 | JEV_UNAVAILABLE at 11.373 s; request deadline     |
| 6     | Rules |            17.983 s |                       7.30 |               5 | TARGET_DEAD after ward death                      |

Both modes protected zero of three wards and defeated zero enemies. Median
observed ward-death times were 17.687 seconds with Jev and 17.806 seconds with
rules. These small samples and observation intervals do not establish a meaningful
difference in survival time, or a general conclusion about Jev's ability.

The test-only `jev-metrics-preload.ts` observed 11 actual API requests: nine HTTP
200 responses, one HTTP 503, and one abort at 1,205.86 ms. Successful request
latency, measured through response-body arrival, had median 230.39 ms and maximum
509.18 ms. Successful responses reported 13,722 input tokens total, including
escort preflight and the rejected low-confidence response. No request headers,
credentials, or full observation bodies were logged. One selected activity had
confidence 0.42 and its selected action 0.50, below the unchanged 0.70 gate.

All three Jev runs stopped tactical decision-making before the ward died. The
rules runs also failed physically: sampled receipts showed visibility/reach/aim
rejections and repeated searching. This points to two independent priorities:
robust local combat execution and continuity when model selection is ambiguous
or unavailable. Faster API calls alone would not resolve the demonstrated native
execution failures.

Artifacts: `/tmp/jev-wave-comparison/runs.json`, `metrics.json`, per-run logs, and
the report/image paths listed in the manifest. Cleanup succeeded for all six
runs. The bridge was restored; direct readback confirmed no Jev key, no metrics
preload, and no remaining named test agents.

## Repository validation

- Full Bun suite: 405 passed, zero failed, 4,626 assertions across 35 files.
- Bridge and test typechecks, lint, formatting, bridge build, pack build, and
  matching protocol definitions pass.
- Compiled behavior-pack modules are included with the source changes.
- All 11 installed JavaScript modules byte-match the rebuilt local pack;
  SHA-256 records are in `/tmp/protect-installed-pack-checksums.json`.
- Existing live goal lifecycle/behavior regression: six passed, zero failed
  (`/tmp/protect-goals-regression.log`).
- Existing restricted-agent access regression: seven passed, zero failed
  (`/tmp/protect-access-regression.log`, `/tmp/mcp-agent-access`).
- Protection fixtures were removed and the standard scene restored: 873 blocks,
  four owned mobs, zero failed placements. The local stack remains running without
  a configured Jev key.

## Explicit limits and remaining validation

- The combined live Jev run covers representative protection and item actions;
  the paired husk damage comparison above remains a deterministic-controller
  evaluation. It does not establish a Jev-versus-rules protection advantage.
- This is reactive protection: it cannot prevent the first hit or guarantee
  survival. Only positive attributable observed damage establishes aggression;
  blocked/zero-damage attacks and hidden sources are unsupported.
- Movement uses short dry-ground steps and sidesteps, with bounded search after
  losing contact. There is no general pathfinder, swimming, or cross-dimension
  pursuit. No safe step, repeated failure, or critical health without a recovery
  item yields an explicit stop reason.
- The controller polls; new aggression does not interrupt an ongoing consumable
  use. Pause/cancel revokes control and defensive permission. Cancelling a bow
  charge prevents a new release; an arrow already in flight cannot be recalled.
- Splash/lingering potions, crossbows, shields, and arbitrary modded items have
  no automatic adapters. Food and healing adapters report observed consumption
  and health/hunger changes, not a promise that recovery is sufficient.
- Goals remain bounded to five minutes and existing cumulative budgets. They do
  not survive bridge restart as durable jobs. Observed damage is local telemetry,
  not a global or complete record of all damage to the protected player.

## Bounded native behaviors: first comparison

The next implementation groups equip/approach/aim/strike, equip/consume, and
escort into bounded native feedback loops. A real-Bedrock fixture recorded two
sword strikes and 14 points of locally observed target health loss in one receipt
within 16 game ticks. Nine focused acceptance cases passed, including ranged
retaliation, bow cancellation, attribution, PvP exclusions, environmental damage,
lost contact, pause/resume, food, and healing. Ten repeated melee trials also
passed before the final durability-handling adjustment; the grouped-strike
fixture passed after it.

Six frozen-build multi-husk trials used the same arena, equipment and wave script
as the prior comparison. The harness stops at the first member of the pair dying;
that time must not be described as ward-death time when the guardian died first.

| Run | Mode  | First loss | First death | Enemies remaining | Controller reason          |
| --- | ----- | ---------- | ----------- | ----------------- | -------------------------- |
| 1   | Rules | 18.103 s   | Guardian    | 5                 | TARGET_NOT_VISIBLE         |
| 2   | Jev   | 18.207 s   | Ward        | 5                 | TARGET_LOST                |
| 3   | Jev   | 17.402 s   | Ward        | 5                 | DEFENSE_TARGET_NOT_VISIBLE |
| 4   | Rules | 15.538 s   | Ward        | 3                 | TARGET_LOST                |
| 5   | Rules | 18.136 s   | Ward        | 5                 | NO_SAFE_STEP               |
| 6   | Jev   | 21.421 s   | Guardian    | 5                 | PROTECTOR_HEALTH_LOW       |

Neither mode kept the pair alive through the window (0/3 each); no husks died.
Rules run 5 recorded two strikes and 13.776 observed target damage. All 12 Jev
requests returned HTTP 200, with median response time 193.685 ms and 17,731 input
tokens. One Jev trial reported two fallback decisions after uncertainty, then
stopped for native visibility failure rather than model confidence. This does
not establish a survival benefit from Jev or solve crowded combat.

Evidence: `/tmp/guardian-v2-comparison/` contains reports, API metrics, source
hashes, and installed-pack checksums. The key was supplied only through process
environment and removed when the bridge was restored. These trials exposed
three follow-up issues: self-recovery unnecessarily required seeing the ward,
entity-based aiming did not explicitly bound tracking to observed positions,
and dry-ground movement treated airborne knockback as a failed ground route.
The final revision addresses these and is evaluated separately below.

## Final correction and retest

The final native implementation validates active ownership during self-recovery
without requiring current sight of the ward. It aims at witnessed coordinates,
permits at most ten ticks of stationary aiming at a last-seen point, and never
moves or strikes an unseen attacker. Airborne knockback pauses movement within
the existing behavior deadline; grounded movement still checks floor clearance.

Four final Bedrock cases passed: repeated grouped strikes, ranged retaliation,
healing with the ward visible, and healing that finishes after the ward is moved
out of view during consumption. All **425 automated tests** passed (4,690
assertions), as did bridge/test type checks, lint, formatting, build, and diff
checks. All 12 installed pack modules matched the final compiled source.

A final unchanged-build matched pair produced:

| Mode  | First observed loss | Husks defeated | Native strikes | Observed target damage | Verified recoveries | Stop reason          |
| ----- | ------------------- | -------------- | -------------- | ---------------------- | ------------------- | -------------------- |
| Rules | 17.647 s            | 1              | 3              | 20                     | 0                   | TARGET_LOST          |
| Jev   | 22.451 s            | 0              | 0              | 0                      | 2                   | PROTECTOR_HEALTH_LOW |

Both characters were dead at the final sample in both runs. Jev made six requests,
all HTTP 200, using 8,997 input tokens. Median latency was 209.153 ms, maximum
368.464 ms. It reported one fallback decision; uncertainty did not terminate the
goal. This single matched pair is not evidence of a causal survival improvement.
The corrected executor can land repeated attacks and complete recovery, but
crowded combat, contact retention, and survival remain insufficient. Do not
present this implementation as a reliable multi-hostile guardian.

Final evidence is in `/tmp/guardian-v3-comparison/` (native acceptance, unit log,
source hashes, pack checksums, metrics, and paths to both encounter reports).
Both encounter cleanups succeeded. The bridge was restored without the Jev key
or metrics preload, and the managed-agent list was empty afterward. The local
Docker stack remains available for further testing.

## Jev-only protection

At the user's request, protection no longer supports `rules` or `auto` and has
no deterministic action fallback. Omitted `decision` defaults to `jev`; missing
batch-provider credentials fail before acquiring a character. Follow/farm/retreat
retain their existing modes. Every non-idle protection choice goes through Jev,
even when only one option is available. Native safety, idle watching, contact
search and physical execution remain local.

Transient provider errors and rejected choices trigger fresh observations with
250 ms then 500 ms backoff. Three consecutive failures yield `needs_plan`.
Budgets count provider attempts. `decision_error` and `decision_failures` replace
the fallback telemetry. Jev now receives recent native outcomes, the last error,
protector position, selected inventory slot, attacker distances and firing-lane
information. A bow bundle can include a guarded sidestep to clear a blocked lane;
its native first-hit/LOS checks remain mandatory before release. The confidence
threshold remains 0.70.

All **430 automated tests** passed (4,725 assertions), including no-substitute-action
retries, eventual execution of Jev's chosen item, cancellation during backoff,
missing-provider rejection before ownership changes, and forced single-choice
provider use. Type checks, lint, formatting, build and diff checks passed.

The final real-Jev acceptance run passed four of five checks: melee retaliation,
disabled PvP retaliation, healing, and healing after the ward leaves view. Ranged
retaliation **failed**: Jev selected the offered bow bundle with confidence
0.23, 0.33, and 0.23; the controller correctly stopped without substituting an
attack. This remains an unresolved decision-quality/confidence issue.

The Jev-only hostile encounter also **failed to protect the pair**. After three
uncertain combat decisions, `needs_plan/LOW_CONFIDENCE` was first sampled at
9.405 seconds. The guardian died at the 18.245-second sample; the ward still had
11.72 health and all five husks remained alive. No strikes or shots were recorded.
All seven final acceptance requests and four wave requests returned HTTP 200;
these failures were not API connection errors. The two runs used 10,774 and
7,857 input tokens respectively. An earlier exploratory acceptance run also
failed the ranged case and is preserved separately.

Evidence: `/tmp/jev-only-final/` and `/tmp/jev-only-wave/`; the earlier attempt is
`/tmp/jev-only-protection/`. The wave harness's zero exit status means its
observation and cleanup completed, not that protection succeeded. Temporary
credentials and measurement instrumentation were removed after each run.

## Preference uncertainty correction

The former 0.70 cutoff conflated concentrated preference with native permission.
TypeSafe documents confidence as a statistic of the choice distribution, not the
selected option's probability or a guarantee of correctness:
[Confidence](https://docs.typesafe.ai/confidence) and
[Choice](https://docs.typesafe.ai/primitives/choice).
Two useful weapon bundles can split that distribution. Retrying the same ranking
then standing idle does not make a guardian more effective.

Protect now executes Jev's selected eligible bounded bundle without a confidence
floor. This is an explicit domain policy change, not a claim that the model has
become more certain. All native aggression, ownership, item, visibility, leash,
health and movement checks remain mandatory; observation refresh, deadlines,
cancellation and no-progress limits remain in force. No rules fallback is added.
Other reactive goals retain their existing confidence policy.

Conditional questions identify targets using `branch_id` and offer an explicit
`request_plan` choice for missing essential context or no useful action. That
choice returns `needs_plan/DECISION_NEEDS_PLAN` immediately, without replacement
or retry. Status and test metrics retain both original confidence and the full
probability distribution. The provider rejects choices that are not among the
maximum-probability options; exact ties are accepted.

Automated validation: 434 tests passed across 35 files, plus a focused rerun after
strengthening the uncertain-choice test to check bow, item-fingerprint and
retaliation guards. Tests cover zero/low confidence, explicit abstention, invalid
confidence, malformed choices, distribution consistency, and existing native
guards. Typechecks, lint, format, build and diff checks passed.

Live evidence is in `/tmp/jev-confidence/`. The five focused cases again passed
melee retaliation, disabled PvP, healing, and recovery after the ward leaves view.
The ranged case no longer stopped for low confidence: Jev chose bow and the
controller attempted the behavior. It still failed physical acceptance with
`DEFENSE_TARGET_NOT_VISIBLE`, zero released shots and zero strikes. This remains
a native visibility/execution limitation; removing the preference veto does not
establish end-to-end ranged reliability.

The bow choices were confidence 0.63/0.71/0.68, with selected probabilities
0.76/0.80/0.79. This directly demonstrates that confidence is not the selected
option's probability, and that sub-0.70 choices now reach native validation.

In the crowd run (`/tmp/guardian_wave_mulctpwg/report.json`), Jev selected melee
at confidence 0.52 and 0.60 (probabilities 0.68 and 0.74). The guardian recorded
three strikes, 20 observed target damage, and one completed recovery. One husk
died; four remained after reinforcements. There was no confidence-related stop.
The ward nevertheless died at the 18.411-second sample, with the guardian at
4.68 HP and the controller searching for contact. Cleanup then cancelled the
goal. This is evidence that uncertain choices can lead to physical responses,
not evidence of reliable protection or a statistically established survival gain.
Observed damage and enemy deaths are not independently attributed kill credit.

Across focused cases and the wave, all 12 Jev requests returned HTTP 200,
using 23,053 input tokens; median measured request latency was
199.7 ms. All wave cleanup operations succeeded. The bridge was restored
without the API key or measurement preload, and its agent list was empty.
The local test containers remain running. No behavior-pack code or native safety
gate changed in this correction.

## Repeat live test on unchanged code

A subsequent rerun used the same controller, Jev provider, and native behavior
pack (running container files were compared with the checkout). Evidence:
`/tmp/jev-confidence-retest/`, with encounter report
`/tmp/guardian_wave_muld1kno/report.json`. No runtime code changed for this test.

All five focused checks passed: melee retaliation, ranged retaliation, PvP
exclusion, recovery after losing sight of the ward, and healing. The ranged
choice selected bow with confidence 0.59 and probability 0.73; the native receipt
recorded one released shot and the fixture verified attacker damage. The previous
`DEFENSE_TARGET_NOT_VISIBLE` failure did not reproduce in this run. One pass does
not establish that the intermittent visibility limitation is resolved.

The crowd encounter recorded three strikes, 20 observed target damage and one
completed healing action. One husk died; four remained after reinforcements.
At the 9.546-second sample, the controller had stopped with
`DECISION_NEEDS_PLAN`: Jev selected `request_plan` at probability 0.52 versus
0.48 for the remaining potion, with confidence 0.04. This was an explicit model
abstention, not the removed `LOW_CONFIDENCE` cutoff. Nevertheless, the practical
outcome was again inaction during combat. The guardian died at the 18.089-second
sample; the protected player was still alive at 15.86 HP. The harness ends on the
first death, so this does not demonstrate eventual ward survival.

This identifies a remaining design problem: a close preference for escalation
can terminate protection with a useful recovery option still offered. The next
iteration should distinguish a brief uncertain abstention from an unrecoverable
need for a new plan, while retaining native checks and Jev control of actions.
No such change was made during this requested rerun.

All nine API requests returned HTTP 200; total input usage was 16,167 tokens and
median measured latency was 207.0 ms. Wave cleanup succeeded. Temporary API
credentials and measurement preload were removed, and the managed-agent list
was empty afterward. Test containers remain running.

## Bounded reassessment and explicit escalation

Replaced the protection-only `request_plan` choice with `reassess`. The first
selection keeps the goal running with impaired coverage, then waits 150 ms
before a fresh observation and Jev evaluation. A second selection waits 300 ms.
Three selections or expiration of the 2500 ms decision window produce
`needs_plan/REASSESSMENT_EXHAUSTED`. An in-flight response received after that
window is discarded. No substitute action is selected by code. Cancellation,
goal/model budgets, freshness checks and all native guards remain in force.

Feedback retains `last_behavior` separately from search/turn receipts, plus
observed health and protected-player damage changes since the previous decision.
Current health and inventory remain in the shared state. Status includes the
cumulative reassessment count and active retry episode. Unused branch requests
for reassessment cannot veto the selected action.

Every protection `needs_plan` receipt now includes `protection.escalation` with
a reason, timestamp, required action and available observation context. New
`agent_goal wait` waits up to ten seconds for completion/pause without blocking
cancellation or other goal operations. It returns after cleanup releases native
control; cancelling the wait does not cancel the goal. A monitoring agent repeats
waits while the goal runs and can inspect the durable status afterward. This is
a request/response handoff, not an automatic planning-model invocation or a
push notification to disconnected clients.

Validation: 439 automated tests passed; targeted controller/service tests were
rerun after correcting provider-error bookkeeping on valid reassessment answers.
Typechecks, lint, format, build and diff checks passed. New tests exercise
reassessment followed by a valid Jev-selected action, repeated reassessment,
late responses, cancellation, ownership isolation, durable escalation, and
wait timeout/cancellation semantics. Native behavior-pack code was unchanged.

Live evidence: `/tmp/jev-reassessment/`. All five focused physical checks passed
(melee, bow retaliation, PvP exclusion, and both healing scenarios). Three
sequential crowd encounters ran with a controlling client using `agent_goal wait`:

| Trial | First sampled engagement | First sampled strike receipt | Strikes | Heals | Ward death sampled | Guardian HP at that sample | Escalation delivered |
| ----- | -----------------------: | ---------------------------: | ------: | ----: | -----------------: | -------------------------: | -------------------- |
| 1     |                  8.186 s |                     10.898 s |       3 |     0 |           18.386 s |                       2.06 | TARGET_DEAD          |
| 2     |                  1.191 s |                      4.943 s |       3 |     1 |           17.507 s |                       4.68 | TARGET_DEAD          |
| 3     |                 11.461 s |                     17.418 s |       3 |     1 |           18.385 s |                       4.68 | TARGET_DEAD          |

Times are measured from wave start and are sampled reporting times, not exact
attack latency or time since first witnessed aggression. The runs end at the
first character death; they do not establish later guardian survival. All three
waiting clients received the terminal report, with no wait errors. No selected
branch requested reassessment; two unused recovery answers selected it and were
correctly ignored. Thus reassessment recovery is verified by automated tests,
not claimed as a naturally observed recovery in these encounters.

All 21 Jev requests returned HTTP 200, totaling 52,910 input tokens with median
measured latency 194.2 ms. All encounter cleanup operations succeeded; API key
and preload removal and an empty managed-agent list were verified. Containers
remain running. The strategy handoff is explicit, but reliable crowd protection
remains unsolved: these three runs provide no survival improvement evidence.

## Incremental one- and two-enemy encounters

Added `PROTECT_ENCOUNTER=single|pair|waves` to the local encounter harness. The
original three-plus-two wave scenario remains the default. `single` spawns one
husk at the center offset; `pair` preserves that spawn and adds one at +2 X.
Neither incremental scenario has reinforcements. Both use fresh characters,
identical iron armor and guardian inventory, normal difficulty, disabled natural
regeneration, the same arena/starting positions, and a maximum 45-second window.
Runtime controller and pack code were unchanged and matched the deployed files.

Run with the local bridge configured for Jev:

```sh
PROTECT_ENCOUNTER=single bun tests/bds/protect-wave.ts
PROTECT_ENCOUNTER=pair bun tests/bds/protect-wave.ts
```

One trial of each was run sequentially. Evidence: `/tmp/jev-incremental/`.

| Enemies | Guardian strikes | Enemies remaining | Controller stopped    | Protected player died | Guardian HP at that sample |
| ------- | ---------------: | ----------------: | --------------------- | --------------------: | -------------------------: |
| 1       |                0 |                 1 | TARGET_LOST, 8.308 s  |              20.134 s |                      15.86 |
| 2       |                3 |                 1 | TARGET_LOST, 15.379 s |              23.476 s |                       8.96 |

The single-enemy case entered search at the 3.003-second sample after the ward
was displaced from its initial position; its last-seen position remained the
initial position until escalation. No combat decision was sent to Jev in that
run. The pair case initially searched, reacquired contact long enough to engage,
then lost the protected player again. Jev selected melee at confidence 0.39
(probability 0.59); three strikes were recorded and one husk died. Neither run
used a potion, released an arrow, or selected reassessment. These individual
runs isolate lost contact as the observed stopping condition; they are not a
statistical comparison of one enemy versus two, nor attributed kill-credit proof.

Five API attempts were recorded: two approximately 1.2-second timeouts during
single-trial escort preflight, followed by three HTTP 200 responses across both
trials, using 5,802 reported input tokens. The preflight recovered before enemies
spawned, so it is not evidence that an API error caused the subsequent tracking
failure. Both waiting clients received `TARGET_LOST` escalation reports. All
cleanup succeeded; temporary credentials/preload removal and no managed agents
were verified. Containers remain running.

The next useful incremental target is reliable tracking/reacquisition under
single-enemy knockback, keeping native visibility and retaliation checks intact.
The harness edit passed test typechecking, lint, formatting and diff checks.

## Native tracking and one-enemy retest

Moved idle protection tracking into the behavior pack's existing per-tick
controller loop. It updates the cached position and motion only while the
protected player is witnessed, and follows that visible player's head. During
loss it can briefly aim along previously observed motion (at most three ticks
of extrapolation during the first six ticks), then performs horizontal scans
with level, upward and downward passes. Long observation gaps and implausible
motion discard the velocity estimate. Hidden current coordinates never become
look targets or motion estimates. The tracker does not walk, attack or use items.

An active action, queued work or native batch retains camera ownership. The
tracker refreshes witnessed state without steering during those actions. It is
bound to the protection owner, active lease and registration expiry, and stops
when protection is revoked. The bridge no longer issues its old stale-position
turns or incremental yaw turns during watch/search. It observes native tracking
and retains the existing lost-contact timeout. Status exposes last witnessed
position/tick, tracking/search state and reacquisition count. Attack reach,
visibility, aggression, inventory, player exclusion and health/leash guards
were preserved.

Validation: 444 tests passed across 35 files. New boundary tests cover per-tick
visible motion, camera ownership during an explicit turn, native reacquisition
without bridge turns, occluded motion not updating memory, revocation/expiry,
and the bridge allowing native search to recover. Typechecks, lint, formatting,
build and diff checks passed. Rebuilt committed pack output was installed and
all agent modules were compared with the checkout; the bridge was also rebuilt.
The standard test scene was restored after the required pack restart.

Three fresh single-husk encounters were run with live Jev, identical arena,
armor, equipment and starting positions, no reinforcements, and the existing
45-second observation window. Evidence: `/tmp/jev-tracking/`.

| Trial | Enemy absent by sample | Strikes | Bow releases | Heals | Player final sampled HP | Guardian final sampled HP | Native reacquisitions |
| ----- | ---------------------: | ------: | -----------: | ----: | ----------------------: | ------------------------: | --------------------: |
| 1     |               11.003 s |       3 |            0 |     1 |                   14.48 |                     19.86 |                     1 |
| 2     |               13.380 s |       2 |            1 |     1 |                   13.10 |                     19.86 |                     0 |
| 3     |                9.619 s |       3 |            0 |     0 |                   15.86 |                     17.24 |                     1 |

Both characters survived all three observation windows; every husk was gone
and each controller returned to watching until harness cleanup cancelled it.
There were no `TARGET_LOST` or other early goal terminations. The second run
maintained contact without a recorded loss/reacquisition. These are three
successful single-enemy trials, not a general reliability guarantee or evidence
about larger encounters. Enemy disappearance, strike receipts and bow releases
are measured separately; the counts do not independently prove projectile kill
attribution. Sampling intervals mean the reported elimination times are upper
bounds at observation time, not exact damage timestamps.

Jev made 15 requests: one timed-out escort preflight attempt recovered, followed
by 14 HTTP 200 responses. Reported input usage was 34,488 tokens; median measured
request latency including the timeout was 199.9 ms. No protection reassessment
was selected in these runs. Cleanup removed the test characters, enemies and
arena; the temporary API key and preload were removed and the empty managed-agent
list verified. Local containers remain running with the updated tracking code.

## Native tracking and two-enemy retest

Ran three fresh `PROTECT_ENCOUNTER=pair` trials with live Jev and no
reinforcements. Arena, starting positions, equipment, difficulty and the
45-second observation window matched the single-enemy tests. Installed agent
modules and four bridge controller files matched the checkout; no runtime code
changed for this retest. Evidence: `/tmp/jev-tracking-pair/`.

| Trial | Both enemies absent by sample | Strikes | Bow releases | Heals | Player final sampled HP | Guardian final sampled HP | Outcome                                          |
| ----- | ----------------------------: | ------: | -----------: | ----: | ----------------------: | ------------------------: | ------------------------------------------------ |
| 1     |                      16.171 s |       5 |            1 |     1 |                    4.82 |                     15.72 | Both survived; protection escalated after combat |
| 2     |                      19.451 s |       5 |            1 |     2 |                    2.06 |                     18.34 | Both survived; protection returned to watching   |
| 3     |                         Never |       0 |            0 |     0 |                       0 |                      2.06 | Player died at 17.546 s; both enemies remained   |

Thus player survival was 2/3, but uninterrupted protection through the
observation window was only 1/3. Survivors had little remaining health. These
three trials do not establish a general success rate. Enemy disappearance times
are observation bounds, and shot/strike counts do not establish kill attribution.

Trial 1 escalated with `REASSESSMENT_EXHAUSTED` by the 21.722-second sample,
after both enemies were gone. A verified potion raised guardian health from
11.72 to 15.72. Because health remained below the policy's 16-HP recovery
threshold and another potion was available, the root question offered only
`recover`. Jev selected `reassess` three times instead of that potion, exhausting
the bounded retry budget. The last distribution was potion 0.30 versus
reassessment 0.70. This exposes a policy limitation: optional recovery after
combat excludes returning to watch/escort even when health is noncritical.

Trial 3 escalated with `DEFENSE_TARGET_NOT_VISIBLE` by 9.448 seconds, after
the action failure budget was exhausted. The final melee behavior failed at
startup (zero elapsed ticks); no strikes, shots or heals were recorded during
the encounter. The last observation still saw the protected player, so this
was not the prior `TARGET_LOST` timeout. The native error combines attacker
visibility and protected-player visibility/line-of-sight checks; the receipt
does not identify which predicate failed at execution time. Jev's final
selection was attacker 1 with the iron sword. The guard correctly prevented an
unauthorized action, but recovery from changing combat visibility was inadequate.
The waiting client received the escalation; the test harness did not replan.

Native reacquisition counts were 2, 1 and 0 respectively, with no `TARGET_LOST`
termination. Recommended next work is bounded reacquisition/reobservation for
transient combat visibility failures, preserving every attack authorization
check, and letting Jev choose watch/escort alongside noncritical recovery when
combat is over. Better failure receipts should identify the failed visibility
predicate. Keep the two-enemy scenario until these cases are resolved.

Jev made 25 requests: 23 HTTP 200 responses and two approximately 1.2-second
timeouts during trial 2's escort preflight, recovered before enemies spawned.
Reported input usage was 61,944 tokens; median measured request latency,
including timeouts, was 235.1 ms. All three harness cleanups succeeded. Temporary
API credentials and the metrics preload were removed, and an empty managed-agent
list was verified. Local containers remain running. This retest changed only
this evaluation record; runtime unit tests were not rerun.

## Combat reacquisition, optional recovery and larger Jev budgets

Implemented bounded native reacquisition for an already selected engagement.
The controller passes an observed aim point. If full defense validation fails
because the attacker is not witnessed, the protected player was not recently
seen, or the protected player is occluded, the native behavior can spend up to
20 ticks aiming at cached evidence or reacquiring the ward. It does not walk or
attack while that validation fails. Once contact is reacquired, every movement,
strike and bow release still passes the full defense checks. Hidden live target
coordinates never supply aim. Charged bows are cancelled before reacquisition.

The bridge now handles known visibility/aim failures separately from the generic
three-action failure budget: reobserve, ask Jev again, and stop after 12 failed
attempts or a five-second retry window. Unknown receipts still escalate without
replay. Native errors distinguish missing entities, dimension changes, hidden
attackers, stale ward contact and ward occlusion. Progress includes
`combat_recovery`, `visibility_failures`, and `combat_reacquisitions`.

When there is no currently eligible attacker and health is noncritical, Jev can
choose escort/watch or recovery. This does not assert that combat has ended.
Critical health still excludes attack and idle options. Jev's model-call budget
now defaults to 300 instead of 30; the configurable maximum is 10,000 instead of
1,000. Explicit caller limits remain authoritative, failed requests count, and
time/action limits still apply. The paired encounter harness uses 600 calls.
None of the earlier paired failures exhausted its 60-call limit.

The first implementation passed 454 tests and all type, lint, formatting and
build checks. Three paired live trials were run after comparing installed pack
modules and bridge controllers with the checkout. Evidence:
`/tmp/jev-recovery-pair/`.

| Trial | Both enemies absent by sample | Player HP at stop | Guardian HP at stop | Strikes / shots / heals | Native combat reacquisitions | Outcome                                         |
| ----- | ----------------------------: | ----------------: | ------------------: | ----------------------- | ---------------------------: | ----------------------------------------------- |
| 1     |                      11.151 s |             11.72 |               17.24 | 6 / 0 / 0               |                            2 | Full observation window, returned to watching   |
| 2     |                         Never |              4.82 |                   0 | 2 / 1 / 1               |                            3 | Guardian died at 22.709 s; two enemies remained |
| 3     |                         Never |              8.24 |                   0 | 3 / 1 / 0               |                            0 | Guardian died at 15.114 s; one enemy remained   |

Trial 2 reached critical health while taking damage. A verified potion increased
health from 3.44 to 6.06 despite incoming hits. Jev then selected reassessment
three times with another healing potion still available, causing escalation by
21.820 seconds. Trial 3 selected escort from an earlier observation and executed
it after health had fallen below the critical threshold. The harness stopped on
guardian death; the ward's positive health at that point is not evidence of
survival through the full observation window. These failures remain part of the
record; native reacquisition alone did not make protection reliable.

This first round made 22 Jev attempts: one timed-out escort preflight followed by
21 HTTP 200 responses, 55,417 reported input tokens, and median measured latency
220.5 ms including the timeout. All harness cleanups succeeded, and the runner
restored the bridge without its temporary key and measurement preload.

### Fresh eligibility refinement

Added a fresh eligibility check after each Jev response and before execution.
It matches the selected intent, entity identity, weapon style and item
slot/fingerprint against currently permitted options. It discards stale choices
and asks Jev again rather than substituting a different action. This also handles
attacker branch reordering and refreshes aim only from the fresh visible entity.
`stale_decisions` counts discarded choices. Tests cover health becoming critical
during a request, exhausted inventory and reordered attacker branches.

Revised Jev instructions emphasize timely healing under falling health, that
missing visible attackers does not establish safety, and that a successful
potion can be followed by another potion if healing is still needed. Reassessment
provides no healing and does not create an unavailable retreat action. The
reassessment retry bounds and attack authorization checks remain unchanged.

The fresh-eligibility version passed 457 tests and was tested in three more
paired encounters (`/tmp/jev-recovery-final/`). All used the same scene and
600-call limit, and installed sources were compared again.

| Trial | Both enemies absent by sample | Player HP at stop | Guardian HP at stop | Strikes / shots / heals | Outcome                                                         |
| ----- | ----------------------------: | ----------------: | ------------------: | ----------------------- | --------------------------------------------------------------- |
| 1     |                      18.499 s |              8.96 |               19.72 | 5 / 1 / 2               | Full observation window, returned to watching                   |
| 2     |                         Never |                 0 |                1.92 | 2 / 0 / 1               | Player died at 20.522 s; combat visibility window exhausted     |
| 3     |                         Never |                 0 |               15.72 | 0 / 1 / 1               | Player died at 19.043 s; controller still active at last sample |

Trial 1 verified repeated potion consumption and two native combat
reacquisitions. Trial 2 recorded an engagement ending after ward contact became
stale, then a successful potion, then a bow cancelled before release when aim
was lost. Jev subsequently chose the second potion, but the expired combat
retry window rejected that otherwise valid recovery choice. That was a defect
in the new retry scope, not evidence that Jev refused to heal. Trial 3 discarded
one stale choice, selected reassessment twice, released one arrow and consumed
one potion, but delivered no melee strikes before the ward died.

This round made 26 requests: one timed-out preflight and 25 HTTP 200 responses,
69,563 reported input tokens, median latency 219.4 ms including the timeout.
Cleanup succeeded for all trials and the runner removed its temporary key and
preload. The observed 1/3 full-window success did not establish an improvement
in overall combat reliability.

### Combat retry scope correction

Narrowed the expired visibility window to further engagement attempts. Jev may
still choose a currently eligible healing or escort action after that window;
those are different actions, not a replay of the failed attack. Successful useful
progress clears the window. The 12-attempt/five-second bounds still prevent
additional combat retries, while provider/reassessment/action/lifetime limits
apply independently. A regression test verifies that a newly critical guardian
can consume Jev's selected potion after a bow-failure retry deadline, while the
existing deadline test still rejects another late engagement.

The final implementation passed **458 tests across 35 files (4,855 assertions)**,
including native authorization/reacquisition boundaries and bridge recovery,
eligibility, quota and deadline behavior. Typechecks, lint, formatting, build
and diff checks passed. Rebuilt pack output remains installed; the final bridge
and all agent pack modules were compared with the checkout. Evidence for the
last three paired trials: `/tmp/jev-recovery-verified/`.

| Trial | Both enemies absent by sample | Player HP at stop | Guardian HP at stop | Strikes / shots / heals | Native combat reacquisitions | Stale choices discarded | Outcome                                       |
| ----- | ----------------------------: | ----------------: | ------------------: | ----------------------- | ---------------------------: | ----------------------: | --------------------------------------------- |
| 1     |                         Never |             14.48 |                   0 | 4 / 0 / 2               |                            1 |                       0 | Guardian died at 28.378 s; one enemy remained |
| 2     |                      16.714 s |              7.58 |               17.24 | 5 / 1 / 0               |                            2 |                       2 | Full observation window, returned to watching |
| 3     |                      13.317 s |              8.96 |               18.48 | 6 / 0 / 1               |                            2 |                       0 | Full observation window, returned to watching |

Two of three final trials cleared both enemies and maintained protection for the
observation window. No final trial selected reassessment or ended with
`TARGET_LOST` or `COMBAT_VISIBILITY_EXHAUSTED`. Trial 3 recovered after one bridge
visibility rejection. Five native combat reacquisitions were recorded across
the three trials. These observations verify the exercised recovery paths, not
universal reliability or a statistically established improvement. Elimination
times are sampled upper bounds; bow releases do not establish kill attribution.

The remaining failed run exhausted both healing potions. The protected player's
health stayed at 14.48 while guardian health declined. Its observed ward-damage
events had expired by the 20.145-second sample, and the root question offered
only escort. At 25.690 seconds the controller reported `PROTECTOR_HEALTH_LOW`;
the guardian died at 28.378 seconds. Its final inventory contained two empty
bottles and bread, with hunger still full. The current retaliation contract binds
aggression to damage against the ward, so damage against the guardian does not
renew that evidence or independently authorize self-defense. The next design
step should add witnessed self-defense and/or Jev-selected safe escape/defensive
recovery, retaining player/team exclusions and explicit attack validation. More
model quota cannot supply an action that the current tool policy does not offer.

The final round made 22 requests: one approximately 1.2-second timeout during
escort preflight, then 21 HTTP 200 responses. Reported input usage was 55,533
tokens; median measured latency including the timeout was 223.6 ms. Per-trial
model usage was 9, 8 and 5 attempts, well below the 600-call test budget.
All cleanup succeeded. The temporary key and metrics preload were independently
verified absent, and the managed-agent list was empty. The local containers
remain running with the final code. Earlier failed rounds above are retained.

## Witnessed self-defense and Jev-selected escape

Implemented self-defense evidence for witnessed attacks against the guardian as
well as the protected player. Damage to the guardian does not refresh contact
with the protected player. Unseen attackers and environmental damage remain
unattributed; existing ownership, expiry, player-retaliation opt-in, ally
exclusions, current visibility, reach, health and leash checks still apply.
Telemetry reports guardian damage separately as `observed_self_damage`.

Jev can now choose backward or lateral escape on observed safe dry ground within
the protection leash, either alone or followed by a selected eligible recovery
item. One native receipt covers the bounded movement and optional consumption.
The executor checks the route and leash during movement and requires actual
grounded movement and displacement before consuming the item. Knockback alone
does not count as escape. No attack occurs in this behavior. Escape direction
and item identity are revalidated after the model response; no deterministic
combat or escape fallback was added.

Validation passed **470 tests across 35 files (4,908 assertions)**, both
typechecks, lint, build, formatting and diff checks. Native tests cover combined
escape/consumption, unsafe ground, leash, revoked registration, absent movement
and airborne knockback. The compiled pack and bridge were deployed to the local
Docker world and installed protection modules were compared with the checkout.

Two focused real-Bedrock fixtures passed with actual Jev requests:

- **Self-defense with no protected-player damage:** the guardian observed one
  point of self damage, selected its sword and delivered three strikes; the
  attacker died while observed protected-player damage stayed zero.
- **Critical escape with an empty inventory:** Jev selected a plain escape. The
  native receipt recorded 20 grounded movement steps and 4.058 blocks of
  horizontal displacement while staying inside the ten-block protection leash.
  This verifies live plain escape. The combined escape/consume path was verified
  by native unit tests, not selected in these live runs.

Three further paired encounters used fresh actors, two enemies without
reinforcements, the same equipment and 45-second observation window, and a
600-call model budget. Evidence is in `/tmp/jev-self-defense/`; individual reports
are `/tmp/guardian_wave_mulga0cb/report.json`,
`/tmp/guardian_wave_mulgbib8/report.json` and
`/tmp/guardian_wave_mulgckri/report.json`.

| Trial | Both enemies absent by sample | Player HP at stop | Guardian HP at stop | Strikes / shots / heals | Jev calls | Outcome                                          |
| ----- | ----------------------------: | ----------------: | ------------------: | ----------------------- | --------: | ------------------------------------------------ |
| 1     |                      17.651 s |              3.44 |               19.86 | 6 / 0 / 1               |         7 | Full window; returned to watching                |
| 2     |                         Never |             14.48 |                   0 | 2 / 1 / 2               |         6 | Guardian died at 26.368 s; both enemies remained |
| 3     |                      12.458 s |             10.34 |               17.24 | 6 / 0 / 0               |         4 | Full window; returned to watching                |

No paired trial completed an escape. Two of three trials cleared the enemies
and kept both actors alive for the observation window; this small sample does
not establish improved overall reliability. Elimination times are sampled upper
bounds, and action counts do not establish individual kill attribution.

The failed trial retained recent attributed self-defense evidence, so the old
ward-only evidence gap was closed. It nevertheless exhausted both potions and
escalated `PROTECTOR_HEALTH_LOW` at 21.867 seconds. At escalation its health was
5.92, hunger was full, and feet were at y=-57.912 above the arena's normal y=-59
standing position. The short-step floor check therefore found air below the
prospective steps and offered no escape. The controller treats that unavailable
route as terminal rather than briefly waiting for landing and reobserving. The
guardian died roughly 4.5 seconds later. A bounded landing/reobservation window
is a remaining improvement; the current implementation does not solve this
knockback case. The player's 14.48 HP at early termination does not represent
survival through the full observation window.

Across the focused fixtures and three paired trials, measurement recorded 21
Jev requests: 20 HTTP 200 responses and one request without an HTTP status.
Reported input usage was 54,574 tokens, with median measured latency 242.3 ms.
All test cleanup succeeded. Independent checks confirmed an empty managed-agent
list and removal of the temporary API key and measurement preload. The local
containers remain running with this implementation.

## Bounded recovery after airborne knockback

Fast observations now include the native `on_ground` state. A critical guardian
with no eligible healing or escape option waits for fresh observations only when
that state is explicitly false. The controller reports `waiting_for_landing`,
counts `landing_waits`, and keeps a single `landing_recovery` deadline across
intervening lost-contact observations. It waits 100 ms between reads for at most
1.5 seconds or 12 waits, issuing no movement or Jev requests during that interval.
Landing restores ordinary eligibility checks and Jev selection. Unknown ground
state and genuinely blocked grounded routes still escalate immediately;
registration loss, cancellation and goal expiry remain effective. Persistent
airborne failure reports `LANDING_RECOVERY_EXHAUSTED`.

The implementation passed 478 tests across 35 files (4,945 assertions), both
TypeScript checks, lint, build, formatting and diff checks. Eight new controller
regressions exercise landing followed by Jev-selected escape, blocked grounded
and unknown states, bounded airborne timeout, cancellation, goal expiry,
revoked registration and a deadline preserved through lost contact.

The first local live round (`/tmp/jev-landing/`) verified two landing waits and
subsequent grounded observation in the new controlled-lift fixture, but both
critical-escape fixtures failed because Jev selected reassessment three times.
They ended `REASSESSMENT_EXHAUSTED`, with no action dispatched; the new fixture
no longer failed for transient missing ground. This failed round is retained.
The escape question was then clarified: listed directions have passed current
floor/leash checks, plain escape requires no healing item, and critical health
calls for prompt selection rather than repeated reassessment merely because
several safe directions are plausible. Jev also receives `on_ground` and prior
landing-wait count. No forced escape choice or deterministic fallback was added.
The focused controller suite and static/build checks passed again after this
refinement.

In the refined round (`/tmp/jev-landing-refined/`), the plain critical escape
fixture passed and the landing fixture reached its escape-completion and
landing-wait assertions. Its final assertion incorrectly requested the default
image observation, which does not return the fast snapshot's `on_ground` field.
The fixture was corrected to use `image:false`; this was a test readback error,
not evidence that the guardian failed to land or escape. The final round below
reruns the full assertions with that correction before paired encounters.

The final live round (`/tmp/jev-landing-final/`) passed both focused fixtures with
real Jev calls. Plain critical escape completed 18 grounded steps and 4.009 blocks
of displacement. The controlled-lift fixture recorded one landing wait, cleared
its recovery deadline on landing, then completed 20 grounded steps and a
4.058-block escape; a fast native observation confirmed `on_ground:true`.
The installed bridge and pack protection modules matched the checkout.

| Trial | Both enemies absent by sample | Player HP at stop | Guardian HP at stop | Strikes / shots / heals | Jev calls | Outcome                                       |
| ----- | ----------------------------: | ----------------: | ------------------: | ----------------------- | --------: | --------------------------------------------- |
| 1     |                      15.687 s |             10.34 |               19.86 | 5 / 1 / 1               |         6 | Full window; returned to watching             |
| 2     |                      20.770 s |              4.82 |                8.68 | 5 / 1 / 2               |         8 | Full window; returned to watching             |
| 3     |                         Never |             11.72 |                   0 | 3 / 1 / 1               |         8 | Guardian died at 21.485 s; one enemy remained |

The third trial remained active through the guardian's death rather than
escalating for missing ground. It had reached the arena corner at x=41.3,z=11.3.
An escape attempt began airborne and ended five ticks later, grounded, with
`NO_SAFE_STEP`. Jev then selected the remaining potion, but the guardian died
four ticks into consumption. One earlier potion had been verified consumed;
no escape completed. This leaves a combat-positioning/healing-timing limitation.
The new landing-wait path was exercised by the focused fixture; no paired trial
recorded a landing wait. These three encounters therefore do not establish
reliable combat survival or a statistical improvement over previous rounds.
As before, elimination times are sampled upper bounds, and surviving player HP
at early termination does not demonstrate full-window survival.

Final-round measurement recorded 26 Jev requests, all HTTP 200, with 77,579
reported input tokens and median latency 207.6 ms across the focused fixtures
and paired encounters. All harness cleanup succeeded. Independent checks found
no remaining managed agents, temporary API key or measurement preload. Containers
remain running with the tested code.
