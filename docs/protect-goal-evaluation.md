# Player protection evaluation

This summarizes the September 2026 implementation and live experiments on local
BDS 1.26.52.3. Results are historical observations, not a fresh validation of the
current checkout. The [goal reference](agent-goals.md) describes the public
contract; the [gameplay roadmap](gameplay-roadmap.md) retains outstanding work.
The full chronological experiment log remains in
[Git history](https://github.com/gabynevada/minecraft-bedrock-mcp/blob/cd10071e3d866a74908a309dbe4fb8a46e0042ab/docs/protect-goal-evaluation.md).

## Verified behavior and decision boundaries

- Native damage evidence authorizes retaliation against a witnessed attacker of
  the ward or guardian. Proximity, entity type, hidden damage sources, and threat
  forecasts do not grant attack permission. Player retaliation is on by default
  and can be switched off.
- Jev selects eligible action/item bundles from actual inventory. The pack
  rechecks ownership, evidence freshness, visibility, geometry, leash, and items
  before strikes or bow releases. Receipts distinguish strikes, released arrows,
  observed damage, and verified consumption.
- Protection uses Jev for tactical choices, with no rules fallback. Calm routine
  behavior and native tracking remain local. Close preferences do not veto valid
  choices; bounded reassessment and decision-failure retries end in explicit
  escalation when exhausted. The historical confidence veto and protection
  rules mode in earlier experiments are retired.
- Native tracking and bounded reacquisition use witnessed positions. They do not
  expose hidden live coordinates. Critical airborne recovery briefly waits for
  landing before recomputing permitted choices.
- Conditional defensive movement is opt-in (`defensive_movement:false` by
  default). Jev can arm a response that native code triggers on a fresh threat.
  Forecasts estimate contact, not an attack animation or guaranteed hit.
- The former 6-HP attack exclusion was removed. Critical health remains a risk
  signal; Jev can choose legal offense, recovery, or escape while the guardian
  is alive. Death and all other native authorization checks still stop attacks.

## Representative acceptance evidence

Earlier combined Minecraft/Jev acceptance passed 11 selected cases: melee and
ranged retaliation, projectile attribution, nonaggression and PvP/environmental
exclusions, lost contact, repeated responses, pause/resume identity, and food
and potion consumption. Ten repeated melee responses had median
attack-command-to-observed-response time of 2,411 ms and nearest-rank p95 of
2,706 ms. These timings include native execution and observation round trips;
they do not isolate model latency.

A separate synthetic-state comparison used three repetitions of melee, ranged,
and healing choices in each mode. Batched questions made nine HTTP requests
with median decision latency 236.47 ms and 9,291 input tokens; sequential
questions made 27 requests with median 657.30 ms and 22,053 input tokens. This
small historical sample measures request overhead, not in-game reaction or
survival. Its old confidence threshold is no longer the protection policy.

Native movement checks caught and corrected a strafe/floor-check coordinate
mismatch. A later conditional-response fixture armed a guard before an arrow
was released, forecast contact at tick 1516, and observed damage at tick 1518.
The guardian moved about 0.25 blocks but still took 9.98 damage. Detection and
movement worked; the arrow was not dodged. A subsequent single-husk encounter
completed its 45-second window with both characters alive, but recorded zero
defensive triggers, so it also did not establish a defensive-movement benefit.

The final low-health acceptance checks verified:

- At 4 HP, Jev selected a sword attack and killed a confirmed attacker with
  1 HP remaining, without healing; this passed on both acceptance runs.
- With no identified attacker and no inventory, Jev selected an escape within
  the leash.
- An airborne critical guardian waited for landing and then executed Jev's
  selected escape.

The associated historical repository check passed 527 tests with 5,165
assertions, pack compilation, both typechecks, lint, formatting, and build.
Deployed pack/controller checksums matched that checkout. This count records
that experiment, not the repository's current test total.

## Latest recorded three-enemy outcome

After removing the low-health attack ban, three encounters used normal
Minecraft difficulty, full iron armor, sword/bow/two-healing-potion inventory,
disabled natural regeneration, and `defensive_movement:true`. Each had three
adult, visibly unequipped husks and stopped at either character's death or
45 seconds.

| Trial | Outcome       | Enemy defeats | Death time | Ward HP  | Guardian HP | Strikes |
| ----- | ------------- | ------------- | ---------- | -------- | ----------- | ------- |
| 1     | Ward died     | 0/3           | 18.37 s    | 0/20     | 2.06/20     | 2       |
| 2     | Guardian died | 0/3           | 22.51 s    | 11.72/20 | 0/20        | 1       |
| 3     | Guardian died | 2/3           | 34.08 s    | 4.82/20  | 0/20        | 10      |

These **zero wins in three trials do not demonstrate a survival improvement**.
Trial 1 spent substantial time searching/reacquiring. Trial 2 included expired
aggression, two heals, and three regroup windows under attack. Trial 3 verified
continued offense below 6 HP, but then lost ward contact and aggression evidence;
two escapes failed with `NO_SAFE_STEP`. No threat-triggered defensive steps were
recorded. Contact recovery, fresh witnessed aggression, and positioning remain
constraints. These small, unseeded samples do not establish a comparative win rate.

The final acceptance-plus-encounter run made 45 Jev attempts: 42 HTTP 200
responses and three fixture-cancellation aborts. Successful requests had median
latency 231.6 ms and reported 167,837 input tokens. No service/quota failure
explained those combat losses. Historical evidence was written under
`/tmp/jev-low-health/`; these temporary artifacts are not distributed with the repo.

## Reproduce

Use the [local-test-world skill](../.agents/skills/local-test-world/SKILL.md) to
prepare an isolated disposable BDS stack and deploy matching source/pack output.
The live protection fixtures require real Jev credentials in the bridge, spend
API credits, and transmit fixture observations. The synthetic comparison needs
`TYPESAFE_API_KEY` in its own process and does not connect to Minecraft.

```sh
# Physical protection and inventory acceptance (real Jev in the bridge).
bun tests/bds/protect-goal.ts

# Explicitly compare direct engagement and conditional movement.
PROTECT_ENCOUNTER=single PROTECT_DEFENSIVE_MOVEMENT=false bun tests/bds/protect-wave.ts
PROTECT_ENCOUNTER=single PROTECT_DEFENSIVE_MOVEMENT=true bun tests/bds/protect-wave.ts
PROTECT_ENCOUNTER=pair PROTECT_DEFENSIVE_MOVEMENT=true bun tests/bds/protect-wave.ts
PROTECT_ENCOUNTER=trio PROTECT_DEFENSIVE_MOVEMENT=true bun tests/bds/protect-wave.ts

# Synthetic observations: batched versus sequential model requests.
bun tests/bds/protect-jev-eval.ts
```

The encounter harness also supports `PROTECT_ENCOUNTER=waves` (three husks plus
up to two reinforcements). Its defensive-movement default is true, unlike the
public goal default; set the variable explicitly for comparisons. Reports go to
`/tmp/guardian_wave_<run-id>/`. Encounter outcomes are observations, not survival
assertions. Use fresh actors and matched settings for repetitions; retain the
revision, fixture settings, raw receipts, and cleanup results outside the checkout.

`PROTECT_SHIELD=true` equips and verifies an offhand shield on the guardian;
the default is false to preserve the original loadout. Keep defensive movement
fixed when comparing shield use and inspect recorded enemy age/equipment:
ordinary spawning can produce baby husks. See [combat research](combat-research.md)
for the current experiments and next improvements to evaluate.

## Limits

Protection cannot prevent the first hit, identify every hidden attacker, or
promise survival. Local observed-damage counters are incomplete and do not
establish kill attribution. A bow release does not prove a hit, and an arrow in
flight cannot be recalled. Visibility loss, stale aggression, blocked safe steps,
and item changes can stop an otherwise selected action.

Dry-ground movement does not provide swimming or general cross-dimension pursuit.
Unsupported item adapters and appearance limits are documented in the current
guides. Conditional movement has no demonstrated damage-reduction benefit.
Goals remain bounded and are not durable across bridge restarts. Guardian
navigation was subsequently improved; see its separate
[evaluation](guardian-navigation-evaluation.md) and outstanding roadmap rather
than treating the early escort failures here as a current navigation benchmark.

## Shield follow-up batch

Shield follow-up is now automatic in protect goals. The previous goal and wave
fixture switches have been removed. A shield-equipped trio encounter uses:

```sh
PROTECT_ENCOUNTER=trio PROTECT_DEFENSIVE_MOVEMENT=false PROTECT_SHIELD=true \
  bun tests/bds/protect-wave.ts
```

Deploy matching bridge and pack source. Automatic follow-up does not grant attack
permission or alter native knockback. Historical flag comparisons remain in
[combat research](combat-research.md); they are not current configuration examples.

## Reusable measurement and repeated trials

The wave fixture now defaults to `PROTECT_RENDER=measurement`: no screenshots
interrupt polling. Use `PROTECT_RENDER=visual` for a separately labeled diagnostic
cohort with before/combat/end images. Never mix these cohorts in a comparison.
Timing begins before the first sequential spawn; reports preserve per-spawn and
per-read request intervals. Parallel reads remain non-atomic, and an unavailable
native tick is recorded as unknown. Events appearing in the same polling gap do
not establish their relative order.

After deploying matching source and pack using the local-test-world workflow:

```sh
PROTECT_BATCH_TRIALS=8 \
  PROTECT_MAX_MODEL_CALLS=60 bun tests/bds/protect-batch.ts
```

This pilot runs eight sequential fresh encounters of the deployed standard policy,
with the trio/shield loadout and disabled defensive movement. Comparing revisions
requires distinct verified deployments and explicit cohort provenance; the runner
does not emulate a disabled follow-up variant. Trial count and per-goal model calls are bounded; failures are
retained without replacement, and incomplete cleanup stops the remaining batch.
`PROTECT_BATCH_DIR` selects a new directory outside the checkout; existing output
directories are refused.

Write-once manifests retain source/pack/prompt/schema hashes, local model settings,
host details and all resolved settings. Supply `PROTECT_DEPLOYMENT_MANIFEST` with
the verified deployed-file provenance: local source hashes alone do not prove
which bridge or pack is running. Runtime telemetry supplies resolved model facts
when available; unknown values remain explicit. Reports retain actual spawned
entities, per-read intervals, goal/native receipts, observer errors and cleanup.
Even a client-close error leaves the final report and printed path available.

The JSON comparison separates all-trial survival/clearance, successful-fight
sampled clear-time medians, minimum sampled health, branch exposure and approximate
precombat/combat/postcombat costs. Zero opportunities is an inconclusive feature
comparison. See the project
[evaluation skill](../.agents/skills/jev-combat-evaluation/SKILL.md) for the protocol,
metric caveats and reusable research-assistant evaluation cases.

Large goal status/wait responses can exceed the bridge's inline JSON limit as
telemetry accumulates. Both native protection fixtures now retrieve and validate
the exact paginated result resource without repeating the original tool call.
Malformed, expired or unavailable resources fail explicitly and retain observer
errors. Cost summaries use the latest available counters as labeled lower bounds
if the final read is missing; entirely unknown totals remain null.

To stop a future batch after the current trial finishes cleanup, create its `STOP`
file (or set `PROTECT_STOP_FILE` to a custom path before starting). The runner
checks it before every next trial and records all unexecuted assignments.
