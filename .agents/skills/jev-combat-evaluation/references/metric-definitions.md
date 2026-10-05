# Metric definitions

- **Both-alive clearance:** enemies first observed absent and both actors remain
  alive at a completed final observation with no enemies remaining. Reinforcement
  encounters require clearance after every scheduled wave. Incomplete observation
  retains observed clearance as a separate fact, but is not a successful trial. Denominator is every executed assigned trial,
  including death, timeout, missing report and observer failures. Separately show
  unexecuted assignments when cleanup aborts a batch.
- **Ward/guardian survival:** final observed lifecycle. Missing observations do
  not count as survival. A surviving ward alone does not establish successful
  protection or clearance.
- **Clear time:** first sampled clearance after the final planned wave, conditional
  on a successfully completed observation window.
  Include failure/timeout counts alongside this median; do not call it exact kill
  time. World events precede or fall inside request intervals.
- **Health:** minimum sampled HP includes deaths. Healing can hide damage between
  samples; minimum sampled HP is not exact minimum HP or cumulative damage.
- **Exposure:** shield offered, selected, started, completed, gaps, valid windows,
  dispatched follow-ups, results, and discard reasons. Native shield-start/completion
  counters include shield use within other behaviors and remain separate from
  standalone brace-start/completion counters. Zero opportunities/actions
  yields an inconclusive feature comparison. Missing counters are unknown, not zero.
- **Cost:** show precombat, combat through the first clearance after the final
  planned wave (or through the end when uncleared), and postcombat counters. Sample-based partitions are approximate. Decision telemetry may split
  postcombat recovery from calm; a 45-second total or early-death total alone cannot
  establish combat efficiency. Report per-call and per-episode denominators.
- **Reliability:** observation failures/retries, stale rejection, target loss,
  exhausted goals, controller escalation, native action failures, and cleanup.
  Link observation, decision and action IDs with native tick and clock-domain labels.

Polling four tools concurrently does not create an atomic world snapshot. Each
read records its request start/end in wall and monotonic time and a native tick
when available. Do not subtract timestamps from different clocks. Prefer bounded
native event sequences and decision/action telemetry for causal timing. If death
and escalation first appear in the same interval, their order is unknown.

Report all-trial outcomes and uncertainty; do not interpret equal small-sample
success rates as equivalence. Authored tactical matches measure agreement with
hypotheses, not safety, calibration or physical superiority. Offhand equipment,
rendered shields, bow release and action selection do not themselves prove native
blocking, hits, item consumption or recovered health. Use native receipts plus
health/effect readback for mechanism evidence.

If final cost counters are unavailable, retain the latest known goal counters as
observed lower bounds and report `cost_missing_trials`. Entirely missing totals
remain null. A partial observer failure must not make an expensive trial appear
to have used zero calls or tokens.
