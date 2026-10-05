# Experiment protocol

Choose the cheapest tier that answers the question: offline eligibility and
invariants; fixed-state paid replay; focused native mechanism; an exposure pilot;
then a frozen physical comparison. Reuse existing fixtures. A mechanism test can
constrain escape or introduce healing during a hold, but label that intervention
and exclude it from natural-fight outcome estimates.

Before paid/native runs, state the hypothesis, primary outcome, relevant scenario
matrix, bounded model-call budget and stopping criteria. Retain source and deployed
pack/bridge hashes, prompt/schema versions, model configuration and resolved runtime
model. Local file hashes alone do not establish deployed provenance. Save verified
deployment evidence outside the checkout and pass its path via
`PROTECT_DEPLOYMENT_MANIFEST` so each immutable manifest links and hashes it.

The batch runner invokes the existing wave fixture sequentially. Example (from
repo root, after authorized deployment):

```sh
PROTECT_BATCH_TRIALS=8 \
  PROTECT_MAX_MODEL_CALLS=60 PROTECT_RENDER=measurement \
  bun tests/bds/protect-batch.ts
```

Shield follow-up is standard protect behavior and has no switch. This command
runs eight trials of the deployed policy, not an on/off comparison. The default
loadout includes a shield, disables defensive movement, uses three husks, and
observes for 45 seconds. Native AI, age/equipment, model decisions and host timing
are unseeded. Set explicit matched overrides when testing something else.
Per-trial model calls are bounded; maximum batch size is 100 trials. Eight trials
are a pilot, not a powered survival comparison. For A/B work, freeze distinct
revisions, schedule sequential randomized deployment blocks, and record each
verified deployment; never label identical current configurations as variants.

`PROTECT_BATCH_DIR` chooses a new output directory; existing paths are refused.
Each trial has a write-once manifest, incrementally saved report and retained log.
Comparison rows retain failures and close errors. Incomplete cleanup stops the
batch and records unexecuted assignments; never silently replace a loss.

Measurement mode performs no screenshots. `PROTECT_RENDER=visual` creates a
separate diagnostic cohort with before/combat/end images, explicitly recorded in
settings. Its renderer can perturb combat and observations; do not mix cohorts.
Spawns are sequential and timing begins before spawning, with per-spawn request
intervals. These intervals bound requests, not exact native spawn times.

Expand scenarios to expose the actual feature: incoming pressure, health,
separation, target count, item availability, blocked escape and lost visibility.
Record the offered/selected/started/completed shield funnel and valid/discarded
windows in both arms. An exposure pilot may show the branch is rare; do not force
it in the main cohort and call that natural combat behavior.

Preserve raw evidence before changing policy. For authored replays, keep tactical
preference separate from option validity and unknown health separate from assumed
weakness. Treat repeated calls on one scenario as repeated measures; create fresh
held-out scenarios after using an old split for development.

To finish the current trial and stop before the next, create `<batch-directory>/STOP`
(or the configured `PROTECT_STOP_FILE`). Preserve the batch as interrupted; start
any subsequent experiment in a new directory. Large goal responses use exact
paginated MCP resources through the fixture helper; never repeat a mutation merely
to retrieve missing response data.
