---
name: jev-combat-evaluation
description: Evaluate or tune Jev protection and hunt decisions in this Minecraft bridge, compare combat variants, and interpret replay or native benchmark evidence. Use for developer experiments and combat regressions, not recreational mob waves or merely using an agent to fight.
---

# Jev combat evaluation

This skill guides the developer running experiments. It does not install a runtime
combat policy or improve a deployed agent by itself. TypeSafe guidance covers the
model/API; this skill supplies the repository's physical evaluation protocol.

First distinguish the requested work: read-only research, offline tests, paid
model replay, or native gameplay. Stay within the user's authorized scope; reading
this skill does not authorize paid queries, installation, deployment or gameplay.

Use existing infrastructure:

- `tests/combat-prompts.test.ts` checks offered bundles and native guard boundaries.
- `tests/bds/jev-combat-eval.ts` compares authored tactical preferences. Freeze
  candidates before held-out queries; never tune on the held-out answers.
- `tests/bds/protect-goal.ts` supplies focused native mechanism acceptance.
- `tests/bds/protect-wave.ts` measures an encounter, and `protect-batch.ts` runs
  sequential repeated trials of the deployed policy in the same disposable world.
  A/B comparisons require separately verified revisions; shield follow-up has no switch.
- For native work, use [local-test-world](../local-test-world/SKILL.md) to deploy
  and verify matching source, pack, bridge and credentials. Never run two world
  fixtures concurrently against the same server.

Read [experiment-protocol.md](references/experiment-protocol.md) when planning or
running a comparison. Read [metric-definitions.md](references/metric-definitions.md)
when interpreting outcomes, timing, exposure, resource use or failures.

Do not promote a change merely because it matches authored preferences, selects
valid options, or passes a forced shield-to-heal test. Require relevant native
outcomes and actual exposure to the changed branch. Zero opportunities means the
experiment did not exercise that feature. Preserve failures and distinguish
uncertain event order from demonstrated controller failure before death.

Keep generated runs and snapshots outside the checkout. Reusable skill evaluation
cases belong in `evals/evals.json`; they test the research assistant's decisions,
not the runtime agent's combat skill.
