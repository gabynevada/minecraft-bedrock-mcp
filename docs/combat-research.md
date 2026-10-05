# Jev combat research and live experiments

Research date: 2026-10-04. Runtime: local BDS 1.26.52.3, checkout
`e211b24`, established production prompts, Jev `jev-1.13.0`.

## Research findings before implementation

The controller already selects legal targets, inventory items, melee/bow
engagements, healing and escape. The pack executes the selected behavior each
tick and rechecks reach, visibility, ownership and retaliation authority.
Improvement needs to distinguish equipment, physical execution and model choice.

1. **Measure shield effectiveness first.** The existing wave fixture supplies
   iron armor, sword, bow, arrows, healing potions and bread, but no shield.
   Native `shieldReflex` only works with a shield equipped in the offhand.
   `PROTECT_SHIELD=true` now equips one and verifies the actual equipment through
   a native selector before starting combat. It defaults to false to preserve
   historical comparisons. A shield-raise receipt establishes an attempted
   defense, not that damage was blocked. Compare minimum HP and observed damage
   to both the guardian and ward, not just final HP after healing.
2. **Preserve offensive uptime and contact.** Native melee currently attempts
   strikes ten ticks apart, within a seventy-tick engagement window. Visibility
   recovery, aim failure and safe-step failure can consume that window. Measure
   those stalls before changing swing frequency or adding jumping. Turning
   toward a remembered position is allowed; attacking hidden live coordinates
   is not. Microsoft's simulated-player API can attack across arbitrary distance
   without line of sight, so our explicit geometry checks remain essential.
   [SimulatedPlayer API](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/simulatedplayer?view=minecraft-bedrock-experimental).
3. **Choose weapons using pressure and available space.** Ranged attacks can
   avoid contact damage, but the native bow needs twenty charge ticks and a
   clear firing lane. The current executor already interrupts a charge for
   imminent melee pressure. Add moving ranged opponents and mixed melee/ranged
   encounters before changing that policy. Mojang recommends arrows for safer
   mob clearing, particularly against flying enemies.
   [Taking Inventory: Arrow](https://www.minecraft.net/fr-ca/article/taking-inventory--arrow).
4. **Add recovery capabilities deliberately.** Golden apples provide absorption
   and regeneration, but the current item adapter recognizes ordinary food and
   drinkable healing potions; golden apples are not supported tactical recovery
   items. A future adapter needs to observe actual consumption and effects and
   account for delayed regeneration, rather than treating an apple as an instant
   health potion. [Golden apple](https://www.minecraft.net/tr-tr/article/golden-apple).
5. **Precompute tactical facts for Jev.** Compute distance bands, closing speed,
   exposure and recent damage in code. Keep uncertain kill estimates explicitly
   uncertain. TypeSafe documents weak arithmetic, distracting large states and
   option-order sensitivity; evaluate any new fields on both option orders and
   held-out scenarios before live deployment.
   [Jev limitations](https://docs.typesafe.ai/model-jaggedness/jev-1.13).

Mojang's shield article recommends carrying one against zombies and skeletons,
but describes Java controls as well. Do not import its right-click or axe rules
into Bedrock without native verification.
[Taking Inventory: Shield](https://www.minecraft.net/nl-nl/article/taking-inventory--shield).

## Existing evidence to retain

The September losses in [protection evaluation](protect-goal-evaluation.md) are
historical. The more recent [Jev evaluation](jev-performance-evaluation.md)
records an established-policy three-husk clear at 10.201 seconds, both actors
alive, nine strikes and four total model calls. It also records a rejected
prompt rewrite that increased post-fight calls. Neither single encounters nor
synthetic preference scores establish general combat improvement.

Proactive hostile engagement is already opt-in. The current wave fixture gives
husks names for isolation; named mobs are deliberately excluded from proactive
hostile selection. Simply adding `engage_hostiles:true` to this fixture would
not test interception before the first hit. A separate unnamed, tagged fixture
is needed, preserving exclusions for neutral entities and players.

## Reproduce the shield comparison

Start the disposable server using the
[local-test-world skill](../.agents/skills/local-test-world/SKILL.md), with
`MCP_AGENT_MODE=manual`, real `TYPESAFE_API_KEY` in the bridge environment, and
the local `team` credential documented in
[integration testing](INTEGRATION-TESTING.md). Do not commit the API key.

Run these sequentially, with no other players or fixtures in the world:

```sh
PROTECT_ENCOUNTER=trio PROTECT_DEFENSIVE_MOVEMENT=false PROTECT_SHIELD=false \
  bun tests/bds/protect-wave.ts
PROTECT_ENCOUNTER=trio PROTECT_DEFENSIVE_MOVEMENT=false PROTECT_SHIELD=true \
  bun tests/bds/protect-wave.ts
```

Repeat in reverse order with fresh actors. Keep difficulty, armor, weapons,
regeneration and defensive-movement settings fixed. These are unseeded
observational encounters, not deterministic paired trials. Compare clearance,
minimum HP, observed damage, verified healing, model calls and native failures.
The fixture records the shield setting and successful equipment verification in
each `/tmp/guardian_wave_<id>/report.json`; reports and images stay outside the
checkout. Its screenshots visualize sampled world state, not client animation
or successful shield blocks.

## Baseline live results

All seven selected protection acceptance cases passed with the real Jev-enabled
bridge: critical offense, native melee, native bow retaliation, healing potion,
unprovoked-player exclusion, disabled player retaliation and environmental
damage exclusion. Nine prerequisite perception/control cases passed with the
fixture's deterministic provider; those nine are not Jev combat evaluations.
The targeted combat unit suites passed 233 tests (1,147 assertions). Test
typechecking, lint, formatting, pack compilation and generated-source sync passed.

Four fresh three-husk encounters ran sequentially in the order below. All used
normal difficulty, iron armor, the established prompts, disabled natural
regeneration, `defensive_movement:false` and a 45-second observation window.
All cleared the three enemies with nine guarded strikes, both characters alive,
and successful cleanup. HP is out of 20 and is the minimum **sampled** value.

| Run        | Shield | Baby husks | First clear sample | Ward minimum HP | Guardian minimum HP | Model calls | Input tokens |
| ---------- | ------ | ---------- | ------------------ | --------------- | ------------------- | ----------- | ------------ |
| `muu8quqg` | No     | 1          | 8.249 s            | 15.86           | 13.40               | 4           | 19,249       |
| `muu8sg3r` | Yes    | 0          | 11.250 s           | 8.96            | 17.24               | 3           | 16,545       |
| `muu8tyrh` | Yes    | 0          | 18.589 s           | 6.20            | 10.34               | 6           | 33,430       |
| `muu8vdrj` | No     | 0          | 15.750 s           | 3.44            | 11.72               | 13          | 64,294       |

Both shield runs passed native offhand verification and recorded shield raises
in engagement receipts. This proves the code exercised shielding, not the
amount of damage prevented. Variation, one baby-husk spawn, unseeded AI and
coarse sampling (including screenshot pauses) prevent a causal shield benefit
or a general win-rate claim. The three all-adult spawns had no visible equipment.

The last unshielded run offers a more actionable finding: an entire seventy-tick
engagement recorded zero strikes while the guardian approached the remaining
enemy. It moved about 14.85 blocks and the ward lost 5.52 observed HP over that
engagement. Every sampled stage for that receipt was `approach`. The second
shielded run also had a seventy-tick engagement with only one strike.

**Follow-up direction:** improve time to intervention. Compare a checked sprinting
approach and a guarded ranged response when an attacker is far away and hitting
the ward. Feed Jev computed reach/approach facts; distinguish progress toward
contact from time spent actually striking. Reconsider target selection when a
different confirmed attacker threatens the ward, with bounded interruption to
avoid switching endlessly. Preserve reach, line of sight and authorization
checks, and test against moving attackers and low-health finishing cases. These findings motivated the implementation below. No combat-quality improvement
is claimed from the baseline benchmark change alone.

Artifacts outside the checkout:

- `/tmp/jev-combat-summary.json`: compact comparison of all four runs.
- `/tmp/guardian_wave_<run>/report.json`: samples, receipts, enemy composition,
  equipment verification and cleanup; accompanying PNGs were visually inspected
  for the initial arena and selected combat frames.
- `/tmp/protect-goal-baseline-results.json`: seven baseline live protection acceptance cases.
- `/tmp/reactive-controller-results.json`: nine deterministic prerequisite cases.

## Implemented combat changes

- A bounded `brace` choice for protect and hunt faces a fresh witnessed threat
  and holds an equipped native shield for at most one second. It makes no
  attacks and applies no artificial knockback. Receipts distinguish attempted
  shielding, hold duration and observed separation; no inferred block count.
- Melee approach sprints on checked dry ground beyond four blocks when hunger
  permits, stopping for a strike, shield hold, unsafe terrain or airborne wait.
- A different witnessed attacker damaging the ward can interrupt an engagement
  after eight ticks if the current target remains beyond three blocks. This
  requests a fresh decision rather than authorizing an automatic target switch.
- Jev receives computed approach distances/bands, radial target motion, lane
  estimates, bow charge time, shield equipment and recent ward damage. Unknown
  target health remains unknown. Hunt's shield option shares the escape branch
  to keep even a full encounter within the eight-question API limit.
- Regular golden apples have a distinct `regeneration` capability. Consumption
  records absorption and regeneration separately from health. Active
  regeneration suppresses another apple choice; ordinary food and instant
  potions retain their separate meanings.

See [agent goals](agent-goals.md) for behavior limits and equipment requirements.

Native mechanism checks confirmed:

- Jev selected the shield hold against a real melee attack: guardian health
  stayed at 7 HP and the attacker moved approximately 2.95 blocks, without
  taking damage. The fixture disables player retaliation and blocks escape
  routes to isolate shielding. This demonstrates native blocking/knockback,
  not how often Jev will prefer shielding in an unrestricted fight.
- A regular golden apple was consumed and both absorption and regeneration
  appeared in native readback, with `recovery_effects_verified:true`.
- A distant witnessed attacker was approached with sprint ticks in the native
  receipt and subsequently took actual melee damage.

The shield fixture aims the attack at the torso, which stays inside the hitbox
while the guardian crouches. Initial fixture attempts aimed at a changing head
position or injured the guardian before establishing a threat; those attempts
failed and are not counted as evidence of a successful block.

A shielded trio later failed with `STALE_OBSERVATION`, followed by `TARGET_LOST`
and the guardian's death. A repeat cleared the trio but left the ward at 2.06 HP.
Inspection found an idle-tracking bug: a repeatedly refreshed felt-hit focus
bypassed every periodic glance at the ward. The follow-up fix keeps the immediate
hit response but permits a brief look toward the last witnessed ward after a
glance interval, even while hits remain fresh. It uses no hidden live target
coordinates and retains visibility/strike authorization checks. The new unit
regression keeps applying fresh hits while requiring renewed ward sightings.

Follow-up trio results (same equipment/difficulty/window as the baseline;
all cleanup checks passed):

| Run        | Tracking fix | Shield | Baby husks | First clear sample    | Ward minimum HP | Guardian minimum HP | Model calls |
| ---------- | ------------ | ------ | ---------- | --------------------- | --------------- | ------------------- | ----------- |
| `muu9v5ow` | No           | No     | 0          | 13.700 s              | 13.10           | 7.58                | 15          |
| `muu9wk1a` | No           | Yes    | 0          | Failed: guardian died | 0.68            | 0                   | 3           |
| `muu9yzgn` | No           | Yes    | 0          | 17.649 s              | 2.06            | 13.10               | 8           |
| `muua3ngz` | Yes          | Yes    | 1          | 18.396 s              | 10.34           | 8.96                | 9           |

The final run killed all three husks with nine strikes and both actors alive.
These unseeded trials, including different mob composition and screenshot
pauses, do not establish a win-rate or speed improvement. The native mechanism
checks and repeated-hit regression provide the stronger evidence for the specific
changes. Mid-fight screenshots and the final surviving pair were inspected;
the renderer is a sampled world view, not proof of shield animation or blocking.

Validation: 1,046 unit tests passed, with typechecking (source and tests), lint,
formatting, build, pack compilation and generated-source synchronization checked.
Eleven live protection cases passed before the tracking fix, including ten
repeated melee responses; the hunt suite also passed its targeting, pause and
real-Jev kill checks. The final targeted live checks cover repeated self hits,
golden-apple effects, sprint approach and shield knockback.

The small authored held-out prompt check returned 24/24 valid selections across
two option orders and two prompt variants. Established prompts matched 8/12
reference preferences; the older experimental rubric matched 11/12 and remains
an evaluation-only variant. Those preferences are not physical combat outcomes.

Final artifacts outside the checkout:

- `/tmp/jev-combat-upgrade-summary.json`: all four follow-up trials, including failure.
- `/tmp/jev-final-native-results.json`: eleven protection cases.
- `/tmp/jev-contact-native-results.json`: final four targeted native checks.
- `/tmp/jev-final-hunt-results.json`: live hunt acceptance.
- `/tmp/jev-final-all-tests.log`: full unit suite.
- `/tmp/jev-combat-held_out.json`: authored prompt evaluation.

## Shield follow-up experiment (October 4, 2026)

The requested comparison runs twenty trials of the current shielded configuration,
then twenty with experimental protect `shield_followup:true`. The baseline includes
all of the preceding combat changes and the periodic ward-glance fix; it is not
an unmodified checkout of `e211b24`. Baseline source and deployed-file hashes are
recorded in `/tmp/jev-shield-followup-experiment/baseline-provenance.json` and
`baseline-deployment.json`; its working-tree patch is retained alongside them.

Both batches use real Jev 1.13.0 and Bedrock 1.26.52.3, three husks, iron armor,
iron sword, bow/arrows, an offhand shield, two healing potions and bread. Difficulty
is normal, natural regeneration is disabled, defensive movement is false, and
the observation window is 45 seconds. Fresh actors and arena cleanup separate
trials. Before/combat/end images and status sampling remain enabled in both
batches; rendering can delay observations. Natural spawning can produce baby
husks, and neither enemy age nor model decisions are seeded. Failed fights are
retained, with no replacement run selected for a better outcome.

The candidate changes only the decision immediately following an observed gap
from a completed shield hold. It exposes a short-lived opportunity in fresh
state, retains the existing legal actions and reobserves even after a quick
Jev decision. Closing or expired gaps discard the choice. The experimental
flag remains disabled by default. This does not add automatic shield bashes,
attack authorization or a prequeued heal/shoot sequence.

A separate focused native acceptance case equips healing during the shield
hold and checks that the next real Jev choice consumes it and restores actual
health. It tests the mechanism, not unrestricted fight success, and is excluded
from the twenty-versus-twenty comparison. Sampled brace receipts can miss short
actions; the candidate's aggregate opportunity/follow-up counters establish
whether the new decision path actually ran.

Focused native acceptance passed on the candidate: the second melee hit was
blocked with guardian health unchanged at 7 HP, and the attacker moved 2.9501
blocks without taking attack damage. The next real Jev decision used the newly
available potion; its settled receipt reported `kind:recover`, `outcome:consumed`,
and native guardian health rose to 11 HP. Progress recorded one opportunity and
one follow-up, linking the brace and recovery action IDs. The ordinary shield
spacing case also passed (2.5283 blocks, unchanged guardian health). Exact
receipts are in `/tmp/jev-shield-followup-experiment/native-results.json`.

### Completed twenty-versus-twenty results

| Measure                              | Current configuration | Shield follow-up enabled |
| ------------------------------------ | --------------------: | -----------------------: |
| Clear with both alive                |                 19/20 |                    19/20 |
| Ward survived                        |                 20/20 |                    20/20 |
| Median clear time, successful fights |              14.741 s |                 16.052 s |
| Median minimum ward health           |              12.41/20 |                 11.54/20 |
| Median minimum guardian health       |              13.10/20 |                 11.72/20 |
| Mean model calls per trial           |                   8.9 |                      7.8 |
| Total input tokens                   |             1,029,902 |                  906,926 |
| Controller escalations               |                     1 |                        1 |
| Trials with a baby husk              |                     2 |                        3 |
| Sampled standalone shield holds      |                     0 |                        0 |
| Qualifying follow-up opportunities   |      Not instrumented |                        0 |
| Follow-up behavior actions           |              Disabled |                        0 |

Minimum-health medians include all trials, including deaths. Clear-time medians
include only successful fights. Model totals include the post-combat portion of
the observation window; a death ends observation early. No fight was excluded
or rerun to replace a loss.

The baseline loss was trial 7 (`muubnjwx`): a sampled native action failed with
`STALE_OBSERVATION`, then protection escalated `TARGET_LOST`; the guardian died
while the ward survived. Candidate trial 18 (`muucx8h6`) first reported
`OBSERVATION_UNAVAILABLE` at 8.087 seconds in the same sample that reported the
guardian dead. At 4.285 seconds it was running with 13.40 HP; the intervening
3.802-second sampling gap included the combat screenshot. The evidence does not
establish whether the observation failure preceded death or resulted from it.
The ward survived. Both failures remain in the denominators. Baseline trial 4
(`muubgdn9`) completed combat and every world-cleanup action but encountered
`ECONNRESET` while closing its client, before printing the final report path.
Its complete saved combat/cleanup report was recovered and retained, with the
observer error explicitly annotated in the batch manifest.

The result does **not demonstrate a combat improvement** from the follow-up.
The candidate recorded zero qualifying opportunities and zero follow-up actions
in its twenty trio fights, despite the flag being verified in every goal. The
policy changes only after a qualifying shield hold, so these batch differences
cannot be credited to the new follow-up decision. The focused native case proves
that shield-to-heal execution works; it does not establish its frequency or
survival benefit in ordinary combat. Keep the feature opt-in. A useful next
experiment would address observation/tracking failures and separately test
encounters that naturally elicit shielding, with a nonzero exposure count.

Both runs are sequential, unseeded observations; neither enemy age, model choices
nor host timing is controlled. The 95% Wilson interval for each observed 19/20
success rate is approximately 76.4–99.1%. All forty trials completed world cleanup;
a final live check found no managed agents and confirmed the bridge and pack
healthy. The server remains running for further tests.

Artifacts outside the checkout:

- `/tmp/jev-shield-followup-experiment/comparison.json`: all forty rows, summaries,
  opportunity counts and raw-report paths.
- `baseline/batch.json` and `followup/batch.json` in that directory: trial order,
  outcome and cleanup accounting; individual logs are adjacent.
- `baseline-src`, `candidate-src` and `baseline-pack-scripts`: exact deployed
  source/pack snapshots; provenance JSONs contain hashes.
- `/tmp/guardian_wave_<id>/report.json` and three PNGs per trial: native receipts,
  observations and rendered scene views. Representative baseline and candidate
  combat images were visually inspected; renders do not verify shield animation.
- `native-results.json`: both focused native acceptance results.
- `unit-final.log`: 1,050 tests passing, 8,531 assertions across 65 files. Source
  and test type checks, lint, format, build and pack-source synchronization passed.

## Team review: Jev practices, skills and improvement opportunities

Reviewed October 4, 2026 by three parallel research agents: official TypeSafe
sources, the controller implementation, and project skills/evaluation methods.
This review made no gameplay changes or paid model requests. An offline planner
probe was used to inspect request construction.

### Practices we already follow

The existing controller already batches conditional activity/action questions,
computes geometry in code, validates offered selections, and rechecks actions in
Bedrock. Text-only observations, combat/escort sampling, a bounded priority
scheduler, stale-result rejection, and bounded model retry/reassessment are
already present. Combat does not impose a blanket low-confidence idle threshold.
The question-map IDs do not carry meaning to Jev, but our prompts explicitly name
the selected activity and reference `branch_id`; this is not a missing-target bug.
These mechanisms should be preserved while addressing the specific gaps below.

This matches TypeSafe's guidance on [speculative question batching](https://docs.typesafe.ai/patterns/fan-out)
and [confidence](https://docs.typesafe.ai/confidence). The [API reference](https://docs.typesafe.ai/api)
confirms question IDs are routing keys and documents independent typed questions.

### Prioritized engineering opportunities

1. **Align refreshed choices with native recovery permissions.**
   `protect-controller.ts` requires a freshly visible ward for a refreshed choice
   unless the choice carries evidence of an attack on the guardian. Recovery,
   escape and brace choices carry no such evidence, so this blanket check can
   reject them when the ward is temporarily out of view. The planner accepts a
   ward witnessed within 100 ticks; native self-recovery explicitly permits
   finishing without ward sight while retaining assignment/ownership guards.
   Slow decisions and all shield-follow-up decisions take this refresh path.
   Add a regression with a remembered ward, valid recovery and fresh inventory;
   make refresh permissions match each behavior's actual prerequisites. Retain
   visibility, evidence, leash and item checks for actions that require them.
   Evidence: `src/controller/protect-controller.ts:449-491`,
   `src/controller/protect-policy.ts:237-246`,
   `behavior-pack/src/agent-protection.ts:743`, and the existing out-of-view
   recovery test at `tests/agent-controller.test.ts:1369`.

2. **Make candidate construction respect the request budget.**
   An offline probe using six swords of different durability, three attackers
   and defensive movement produced a 67,039-character request with six questions
   and option counts `[5,2,26,26,26,7]`. The provider rejected it before any network
   request because our local cap is 48,000 characters. Repeated descriptions for
   weapon/maneuver/attacker combinations are a concrete availability problem.
   Project a bounded set of useful candidates before serialization, preserving
   distinct capabilities and legal action identities; add a crowded-inventory
   regression. Do not simply remove the cap or confuse a character count with a
   provider token limit. Evidence: `src/controller/protect-policy.ts:326-394`,
   `src/controller/jev.ts:114`, and `src/controller/tactical.ts:134`.
   Reproduce without a network request using
   `bun /tmp/jev-controller-audit/payload-cap-repro.ts`; sanitized output is
   `/tmp/jev-controller-audit/payload-cap-result.json`.

   Payload tuning should measure both questions and state: in two authored
   fixtures the questions occupied roughly 11.5K/13.3K characters versus
   2.2K/2.8K for state. Our forty live trials reported about 5.8K input tokens per
   model call on average. These measurements identify an optimization target,
   not proof that payload size caused a death. Test short, explicit branch
   descriptions and useful semantic facts against held-out choices and real
   outcomes. TypeSafe warns about irrelevant state, numeric reasoning and
   first-option bias in its [Jev 1.13 guidance](https://docs.typesafe.ai/model-jaggedness/jev-1.13),
   reviewed October 2; arithmetic and eligibility should remain in code.

3. **Preserve observation failures and recover only from known transient faults.**
   `AgentService.observe` and the goal transport collapse observation errors into
   `OBSERVATION_UNAVAILABLE`; a single thrown observation fault can terminate the
   tactical loop. Provider errors likewise lose useful distinctions when mapped
   to `JEV_UNAVAILABLE`. Preserve safe typed causes for timeout, transport,
   death/world/ownership changes, malformed responses, and invalid decisions.
   Add bounded, cancellable retries only for classified read failures. Unknown
   mutation receipts must still escalate; never replay an uncertain attack.
   Track capture-to-dispatch age separately from model latency: the current
   decision clock begins after observation receipt, while native freshness guards
   remain the final defense. Account for cross-process clock skew rather than
   subtracting wall clocks without calibration. Thread cancellation through
   observation reads; the goal transport currently ignores their AbortSignal,
   though bridge tasks support cancellation. Preserve deliberate waiting for
   mutation receipts. Test delayed reads, transient recovery, terminal
   character changes, cancellation and unknown-action outcomes independently.

4. **Measure shield exposure before changing its policy.**
   Record brace offered → selected → started → completed → observed gap → fresh
   window valid/rejected → action dispatched → native result, with rejection
   causes and the same instrumentation in both variants. The candidate's twenty
   trio fights had zero qualifying opportunities. Its trigger currently listens
   to completed standalone braces, not automatic shield use inside melee.
   After measuring the missing stage, test whether a verified separation during
   ordinary melee should also yield a bounded decision opportunity. Preserve
   current sight, ownership, action and freshness guards. Shield raises alone
   are not successful blocks, and separation alone does not identify its cause.
   Also measure actual shield state: idle native tracking may raise the shield
   again after a brace, so it is incorrect to assume inference time is wholly
   unshielded.

### Skills and experiment workflow

The [official TypeSafe coding-agent skill](https://docs.typesafe.ai/agent-skill)
is available at [typesafe-ai/SKILL.md](https://github.com/typesafe-ai/skills/blob/main/skills/typesafe-ai/SKILL.md).
It supplies developer guidance for TypeSafe questions, architecture and evaluation.
It does not add runtime Minecraft abilities. A project-local installation should
include the referenced files, use one installation method, and record the version
used for an experiment. Nothing was installed during this research.

Complement it with a proposed `.agents/skills/jev-combat-evaluation/SKILL.md`,
reusing the existing local-test-world infrastructure and fixtures. Its protocol
should cover:

- Unit eligibility/guard checks → fixed-state replay → focused native mechanism
  test → natural-exposure pilot → frozen physical A/B comparison.
- Immutable run manifests containing source, deployed pack, prompt/schema and
  resolved model versions, explicit settings, actual enemy age/equipment,
  rendering configuration, costs, failures and cleanup. Interleave or randomize
  blocked A/B order; retain every actual fight and distinguish setup errors.
- Bounded events carrying native tick, observation/decision/action IDs and bridge
  timestamps. Separate observation age, queue time, inference time and dispatch
  delay; retain the ordering of damage, death, stale rejection and escalation.
- Combat measurements with rendering disabled, with visual verification in a
  separately labeled cohort. `protect-wave.ts` currently awaits a combat image
  inline and samples four non-atomic status reads; observed gaps reached 4.105 s.
  Merely moving rendering into another promise does not remove server load.
- A common combat start: current timing starts after sequential summon/tag work,
  so earlier-spawned enemies can already be active. Record spawn ticks/start or
  prepare and release opponents together.
- Shield, healing-unavailable, repeated self-hit/ward-loss, closing-gap and
  postcombat-idling replay scenarios. The existing twelve authored combat states
  lack shield/follow-up cases. Freeze held-out cases and reorder choices; repeated
  queries of one scenario are not independent scenario coverage.
- All-trial survival and clearance, successful-only timing labeled as such, and
  inference cost split into combat, recovery and calm phases. Require nonzero
  feature exposure before judging a feature's impact.

Keep `mc-encounter` focused on recreational fights: its survival buffs and rescue
cleanup are unsuitable for controlled benchmarks. The existing local-test-world
skill provides the deployment mechanics; the proposed skill would provide the
experiment protocol and evidence standards.

The earlier analysis of candidate trial 18 has been corrected above: death and
observation failure were first recorded in the same sampling interval, so their
order is unknown. Baseline trial 7 did clearly escalate while the guardian was
still alive. Recorded model latencies near both losses were about 199–247 ms;
there is no basis to blame slow Jev inference specifically.

Recommended implementation order: fix behavior-specific refresh validation and
budget-aware candidate construction with focused regressions; preserve typed
failure causes and add timing/exposure telemetry; then run one frozen, naturally
exercised shield experiment. Broad prompt rewrites should follow evidence from
that sequence rather than replace it.

## Implementation and validation — October 4, 2026

This section records the initial opt-in evaluation. See **Automatic protect
follow-up** below for the subsequent removal of the switch.

The preceding review describes the state before implementation. The recommendations
are now implemented, with the shield extension still opt-in:

- Fresh protect validation permits self-recovery and stationary shielding with
  recently remembered ward contact. Native attacks retain their full checks.
- Oversized Jev requests factor repeated exact clauses into a shared dictionary.
  Normal requests keep their established prompts; no candidates or observation
  fields are silently truncated. A stress case with three attackers, six enchanted
  swords, four bows and recovery choices fits in 38,896 characters, preserving all
  114 criteria exactly. Three real Jev 1.13.0 calls accepted every question and
  returned valid distributions (13,728 input tokens per call). This proves API
  compatibility and option validity, not optimal combat decisions.
- Observation faults preserve safe cause codes and have bounded, cancellable
  read-only retries. Provider timeout, transport, overload, rate limiting,
  authentication, malformed response and invalid decision errors remain distinct.
  Unknown action outcomes are never replayed.
- Bounded correlated events and shield exposure counters cover both experiment
  arms. Opt-in melee shielding can end its current action after a fresh witnessed
  separation, then asks Jev again with current guarded choices. Shield raises and
  separation do not prove a successful block or its cause.
- The measurement harness excludes screenshots, records non-atomic request and
  spawn intervals, retains immutable manifests and failures, and offers a seeded
  sequential A/B runner. The seed controls variant order, not Minecraft AI or Jev.
  Summaries distinguish all-trial outcomes, successful-only timing, feature
  exposure, incomplete observations and cleanup failures.

The official `.agents/skills/typesafe-ai` skill and its MIT license were installed
from `typesafe-ai/skills` revision
`65a39f393687675ce170e6094757de20370365b9` (formatting only adjusted locally).
The new [jev-combat-evaluation skill](../.agents/skills/jev-combat-evaluation/SKILL.md)
adds the project protocol, metric definitions and five reusable assistant eval
cases. Independent read-only forward checks met all sixteen specified assertions
across the five cases;
this is a qualitative workflow check, not a runtime combat improvement claim.

The deployed bridge's 133 source files and the pack's 30 script files were checked
against local SHA-256 hashes before native testing. Seven real-Bedrock acceptance
cases passed: melee retaliation, bow retaliation, recovery while the ward leaves
view, potion healing, sprint approach, native shield spacing, and shield-to-heal
follow-up. The first natural-exposure pilot discovered an observer bug when the
new telemetry pushed goal status beyond MCP's inline result limit. Three executed
trials retain their observer failures and cleanup records. One of those trials
also captured a real native melee shield-gap receipt: 1.120 blocks of separation
gain to 3.251 blocks, followed by a correctly discarded opportunity when the
threat was no longer visible. That mechanism observation does not turn the
incomplete trial into a successful benchmark outcome.

Artifacts are retained outside the checkout at `/tmp/jev-improvements-20261004/`.

After fixing paginated result handling in both live fixtures, a new frozen,
seeded four-pair pilot ran sequentially with three husks, shields equipped,
`defensive_movement:false`, and a 30-second measurement window. No screenshots
ran during measurement. The eight reports and their original comparison remain
under `comparison/`; the earlier three incomplete runs remain under `pilot/`
and are not counted as completed trials or silently replaced within that cohort.

| Measure                                       | Baseline | Shield follow-up enabled |
| --------------------------------------------- | -------: | -----------------------: |
| Both-alive clearance                          |      3/4 |                      4/4 |
| Ward survival                                 |      4/4 |                      4/4 |
| Guardian survival                             |      3/4 |                      4/4 |
| Successful-only median sampled clear time     | 17.399 s |                 14.234 s |
| Native melee actions with measured shield use |        9 |                       15 |
| Standalone brace selections                   |        0 |                        0 |
| Observed shield gaps                          |        0 |                        3 |
| Valid windows / dispatched follow-ups         |    0 / 0 |                    1 / 0 |
| Model calls, combat / postcombat              |   31 / 5 |                  29 / 13 |
| Input tokens, total                           |  204,402 |                  258,385 |

All corrected reports had complete cost counters, no observer errors and verified
cleanup. The candidate's three gaps occurred in two trials: two windows were
rejected for a new close threat, and one lost sight of the original threat before
dispatch. The baseline loss escalated with `TARGET_LOST` while alive and later
died. All wards survived. Median sample spacing was 0.896 s; maximum was 1.010 s,
with individual read intervals retained rather than claimed to be atomic.

This small pilot does not establish an improvement in survival or clearance speed.
It verifies naturally occurring melee-gap receipts and the rejection guards, but
still provides **zero naturally dispatched follow-ups**. The separate forced
shield-to-heal acceptance proves that constrained path works. Keep the extension
experimental and disabled by default; future testing should target safe, visible
post-block opportunities and ward-contact recovery before considering promotion.

Final offline validation: **1,094 tests passed**, zero failures, across 68 files;
source/test typechecks, lint, formatting, build, generated-pack sync and diff
whitespace checks passed. A stop-file smoke test launched no trials. Both skills
passed their structural validator. The temporary deployment environment was
removed and credential scans of changed files, diffs and retained experiment
artifacts were clean. The local Bedrock stack remains healthy with no fixture
agents left in the world.

## Automatic protect follow-up

Following the explicit request to enable this permanently, protect goals now
always use shield follow-up. The public goal field, internal native/control
flags, and wave-fixture environment switch were removed. The batch runner now
runs `PROTECT_BATCH_TRIALS` repetitions of the deployed standard policy rather
than labeling identical configurations as baseline/candidate. Historical results
above remain evidence from the earlier opt-in experiments; enabling this by
product decision does not change their statistical limitations. Hunt behavior
is unchanged, and all freshness, visibility, threat and authorization guards remain.

The switch-free build passed 1,095 unit/integration tests and all static/build
checks. Native acceptance verified blocking and a shield-to-heal follow-up with
no goal option present. The first healing-fixture attempt completed its hold
without a gap receipt and healed afterward; its failure is retained. The fixture
now starts the native attack immediately while supplying the potion to the other
actor, eliminating a setup round trip inside the twenty-tick hold. The targeted
rerun verified a recorded opportunity, dispatched recovery and native consumption.
Evidence is retained at `/tmp/jev-always-on-20261004/`.
