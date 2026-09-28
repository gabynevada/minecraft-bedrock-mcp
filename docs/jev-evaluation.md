# Jev evaluation — September 28, 2026

Jev is a plausible optional action selector for this MCP. It does not make native
Minecraft execution faster. In the local test stack, fetching an observation
took roughly ten times as long as making a Jev decision. Improve observations
and native controller correctness before targeting a fast reactive loop.

The initial evaluation used the real TypeSafe API (`jev-1.13.0`) and the disposable
Docker Bedrock world. At that stage no production controller was added; the
subsequent implementation is described below. The API credential was supplied through process memory/environment; it
is not in the fixture or reports.

## Controlled decision replay

Twelve authored farming/recovery states were evaluated four times, rotating
option order. Two rounds used compact state; two added irrelevant completed
history. Expected labels were withheld from the model. These are 12 scenarios,
not 48 independent scenarios, and their rich structured inputs exceed what
`observe` currently exposes.

| Input        | Decisions | Expected choice | Median latency | p95 latency |
| ------------ | --------: | --------------: | -------------: | ----------: |
| Compact      |        24 |           22/24 |         204 ms |      248 ms |
| With history |        24 |           22/24 |         195 ms |      249 ms |
| Combined     |        48 |           44/48 |         202 ms |      249 ms |

All four incorrect choices proposed harvesting when crop maturity was unknown.
Their confidence was below the preselected 0.70 execution threshold. At that
threshold, 33/48 decisions were accepted and all 33 matched the authored label;
15 were deferred, including 11 correct choices. This small sample does not
establish calibration or justify treating confidence as a correctness guarantee.
Unknown maturity should be a hard action precondition in code.

## Live gameplay comparison

The controller used only `agent` and `observe` through `/mcp/agent`. An admin
connection set up/reset the scene and independently verified block state.
The model received task goals, restricted observations, and its prior action
receipt. It did not receive the admin verification results.

Each controller ran two trials per task, with trial order reversed in the
second round:

- Follow a stationary named guide from six blocks away and stop within three.
- Harvest one known mature wheat plant and replant seeds using physical actions.
- Back away from a visible husk. The fixture husk was slowed to keep starting
  conditions comparable; this is not a sustained combat or survival test.

In the corrected initial comparison, deterministic rules completed 6/6 trials.
Jev completed both following and both retreat trials. It physically harvested
and replanted in both farming trials, but deferred the final completion decision
because confidence was below 0.70. The completed placement receipt already
contained the exact planted block and its growth state.

The hybrid variant removes that redundant completion question. Code checks the
successful placement receipt and the final crop state. Both the rules baseline
and hybrid use that same completion check. Both completed **6/6 trials**:

| Task (two trials each) | Rules mean elapsed | Jev hybrid mean elapsed |
| ---------------------- | -----------------: | ----------------------: |
| Follow                 |            10.95 s |                 11.85 s |
| Harvest and replant    |             8.53 s |                  8.90 s |
| Retreat                |             7.07 s |                  7.63 s |

The hybrid adds decision overhead to these simple scripted tasks; it does not
outperform their rules baseline. Its potential value is selecting behavior for
varied goals that would otherwise need a slower model or more custom rules.
The hybrid run's median model latency was 216 ms and median observation latency
was 2,081 ms. Across the replay and all three live runs, 77 model requests cost
an estimated $0.00473, excluding one initial 372-token connectivity probe.

The corrected initial comparison measured median Jev requests at 216 ms and
median `observe(image:false,quality:"low")` calls at 2,118 ms (p95 2,265 ms).
Episode timings include fixture setup, observation, physical execution and
verification. There is no main-model API baseline, so this experiment does not
establish a speedup over an LLM-driven controller. Rules remain preferable for
simple fully specified behavior.

## Tool findings

1. **Text-only observation still renders.** `ObserveTool` calls `LookTool` and
   discards the image afterward. A dedicated structured perception path is the
   largest immediate opportunity in this environment.
2. **Observation lacks crop states and entity positions/bearings.** The live
   farming task identifies a known mature plant; the controller cannot currently
   infer maturity from structured `observe` output. Follow uses entity IDs,
   distance, native entity aiming, and short forward movement.
3. **Absolute pitch can remain stale after look-at.** An isolated native test
   aimed downward, then requested yaw 0/pitch 0. The action reported completed,
   with yaw 0 but pitch 66.89 degrees; status 750 ms later still showed 66.89.
   Live trials use a new look-at position to reset the view. This needs a native
   controller fix and regression test, not a different model.
4. **Action evidence is useful but should be normalized.** Block before/after
   states are JSON strings nested inside the action receipt. Parse them before
   constructing decision state and use exact facts for completion/preconditions.

An earlier exploratory live run contained invalid trials: repeated identical
`setblock` setup reported zero success, and stale pitch hid the guide/threat.
Those are excluded from model-performance conclusions. Their evidence is retained
separately rather than silently overwritten.

## Reproduce

Use the `local-test-world` skill and its disposable flat world. The fixture
expects the documented restricted test credential, manual agent creation,
peaceful difficulty, and the test spawn near `(24.5,-60,20.5)`. It temporarily
sets difficulty to easy for husks and restores peaceful. Never use a production
world. It restores the test crop location to grass and removes its characters,
husks, nearby crop drops and ticking area.

Provide `TYPESAFE_API_KEY` through a secret environment mechanism; do not put it
in source or command history. Run:

```sh
# Paid, opt-in evaluation; capped at 120 model requests per execution.
bun tests/bds/jev-eval.ts

# Hybrid gameplay comparison only; uses exact completion checks in both modes.
JEV_EVAL_PHASE=live JEV_EVAL_MODES=rules,jev-hybrid \
  JEV_EVAL_OUTPUT=/tmp/mcp-jev-hybrid bun tests/bds/jev-eval.ts
```

`JEV_EVAL_PHASE=replay` runs only the controlled decisions. The default modes
are `rules,jev`, retaining the original all-decisions-through-model comparison.
Failed/deferred live episodes produce a nonzero exit status and saved evidence.
Model decisions have a 10-second HTTP timeout; live responses over two seconds
or below 0.70 confidence are withheld. These are evaluation guards, not a
production freshness protocol or calibrated acceptance policy.

Local evidence from this session:

- `/tmp/mcp-jev-eval/results.json`: controlled replay and exploratory live run.
- `/tmp/mcp-jev-live-rerun/results.json`: corrected raw-model comparison.
- `/tmp/mcp-jev-hybrid/results.json`: hybrid versus rules comparison.
- `/tmp/jev-turn-probe.json`: isolated native pitch reproduction.

Official references: [API](https://docs.typesafe.ai/api),
[models, pricing and text-only inputs](https://docs.typesafe.ai/models),
[documented model limitations](https://docs.typesafe.ai/model-jaggedness/jev-1.13).
The report estimates input cost at the published $0.042/million-token rate;
actual billing should be checked with the provider.

## Implemented follow-up

An optional controller now lives in `src/controller/`, with the `bun run controller`
entry point. It uses a dedicated restricted MCP connection and short guarded actions.
The bridge and behavior pack have no TypeSafe credential or mandatory model dependency.
`observe(image:false)` now takes one native sampled snapshot, and absolute turns
use a native look target with checked yaw/pitch readback.

The completed live acceptance run passed all nine checks in
`tests/bds/reactive-controller.ts`, including real Jev selection for all three goals:

| Measurement                                           |         Final run |
| ----------------------------------------------------- | ----------------: |
| Fast native observation median / p95, 20 calls        |      295 / 324 ms |
| Rendered low-quality observation, one comparison call |          1,884 ms |
| Jev decision median / maximum, 8 calls                |      194 / 350 ms |
| Follow completion                                     | 4 actions, 4.51 s |
| Harvest/replant completion                            | 2 actions, 2.09 s |
| Retreat completion                                    | 2 actions, 2.56 s |
| Model input tokens / estimated cost                   | 3,855 / $0.000162 |

The native observation is about 6.4 times faster in this comparison, with different
coverage: 45 sampled block rays within 16 blocks and at most 32 visible entities
within 32 blocks, versus the full rendered view. Missing samples remain unknown.
Loop elapsed times exclude fixture setup and the final stop/release; they are not
directly comparable to the initial evaluation's full episode timings.

Two intermediate real-model runs deferred tasks on low confidence. Their evidence
is retained at `/tmp/reactive-controller-raw-input-results.json` and
`/tmp/reactive-controller-compact-input-results.json`. The final controller does
not lower the 0.70 threshold: it resolves entity IDs, computes distance between
character positions, translates native growth state into maturity, and omits facts
irrelevant to the current phase. Geometry and eligibility are code's responsibility.
The final sample is small; low confidence still deliberately returns `needs_plan`.

Native checks reject expired/future ticks, changed generations, other character
IDs, changed target blocks, and busy queues. Block preconditions cannot inspect
hidden or remote terrain. Visibility tests cover fully hidden, partially exposed,
and out-of-view entities. Young wheat is preserved without a model call. Delayed
model responses and provider errors were verified to leave the actor still.
The existing seven-check restricted MCP suite also passed. Final live evidence:
`/tmp/reactive-controller-results.json`.

## MCP goal service follow-up

`agent_goal` now exposes the controller on both MCP endpoints. It accepts typed
follow, single-crop farm, and retreat goals, with lifecycle operations for status,
pause, resume, behavior replacement, and cancellation. Native atomic delegation
transfers only the selected character. A server-owned lease prevents direct
agent calls and streamed jobs from competing with an active goal; pausing stops
work and releases that lease for manual control.

The default `auto` policy uses rules when only one physical action is eligible.
The current policies generally fall into that case, so their normal execution
needs no paid model calls. `decision:jev` explicitly opts into the configured
provider. Jev credentials stay in the bridge environment for this mode; the
standalone CLI remains available with credentials isolated in its own process.

Retreat can interrupt a primary goal and resume it after observed separation.
Farming requires explicit block-breaking permission. Water traversal remains
unsupported. Time/action/model-call budgets span pauses. Client disconnects do
not stop accepted goals; bridge restarts lose goal records, and world-generation
changes require replanning. Unknown native action outcomes cannot be resumed as
if their effects were known.

`tests/bds/agent-goals.ts` validates the MCP lifecycle and native behaviors;
`tests/agent-goals.test.ts` covers lifecycle races, access, budgets, and behavior
precedence. Controller regressions check pause between verified harvest and
replant and cancellation after a lost mutation receipt. Live evidence is written
to `/tmp/agent-goals-bds-results.json`.
