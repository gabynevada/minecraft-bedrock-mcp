import { observationWindowMs } from "./runtime.js";
import type {
  AgentInput,
  AgentObservation,
  CombatEvidence,
  HuntKill,
  HuntQuarryView,
  HuntView,
  Point,
  ThreatAssessment,
} from "../agent/protocol.js";
import type { ControlResult, ControlTransport } from "./controller.js";
import {
  huntPlan,
  type HuntGoal,
  type HuntOption,
  type SearchMemory,
} from "./hunt-policy.js";
import type { ChoiceQuestion, DecisionBatch, DecisionContext } from "./jev.js";
import {
  Tactics,
  refreshOption,
  resolveOption,
  wait,
  type TacticalProgress,
} from "./tactical.js";

type Measure = "hunter_damage" | "quarry_damage";
export interface HuntProgress extends TacticalProgress<
  Measure,
  { quarry_visible: boolean; kills: number }
> {
  quarry: HuntQuarryView[];
  /** Credited kills across the goal. */
  kills: number;
  /** Quarries killed and out of the hunt, by name. */
  killed: string[];
  kill_log?: HuntKill[];
  observed_self_damage: number;
  observed_quarry_damage: number;
  hunting_from?: number;
  /** When a huntable quarry was last in view. */
  last_contact_at?: number;
  searches?: number;
  search_point?: Point;
  pursuits?: number;
  aggression?: CombatEvidence[];
  incoming?: ThreatAssessment;
}
export const freshHuntProgress = (): HuntProgress => ({
  phase: "starting",
  questions: 0,
  quarry: [],
  kills: 0,
  killed: [],
  observed_self_damage: 0,
  observed_quarry_damage: 0,
});
export interface HuntOptions {
  signal: AbortSignal;
  maxActions: number;
  expiresAt: number;
  generation: string;
  progress: HuntProgress;
  evaluate: (
    state: unknown,
    questions: Record<string, ChoiceQuestion>,
    signal: AbortSignal,
    context?: DecisionContext
  ) => Promise<DecisionBatch>;
  onProgress: (p: {
    actions: number;
    decisions: number;
    inputTokens: number;
    phase: string;
  }) => void;
}
/** Native failures meaning a target briefly left view. */
const VISIBILITY_FAILURES = [
  "HUNT_TARGET_NOT_VISIBLE",
  "DEFENSE_ATTACKER_NOT_VISIBLE",
  "BOW_AIM_LOST",
];
/** A decision made within this long of its observation skips reobserving. */
const QUICK_DECISION_MS = 350;
/** Consecutive failed searches before the hunt asks for a plan. */
const SEARCH_ATTEMPTS = 6;
/** Whether the goal's kill condition is met. */
export function huntComplete(goal: HuntGoal, progress: HuntProgress): boolean {
  return goal.until === "first_kill"
    ? progress.kills > 0
    : goal.until === "all_killed" &&
        goal.players.every((name) => progress.killed.includes(name));
}
/** Rules search and pursue; Jev chooses every response in contact. Losing a
 * quarry is a normal phase, not an escalation. */
export class HuntController {
  constructor(private readonly transport: ControlTransport) {}
  async run(
    goal: HuntGoal,
    registration: HuntView,
    o: HuntOptions
  ): Promise<ControlResult> {
    const memory: SearchMemory = { index: 0, searched: {} };
    let searchFailures = 0,
      previous: { at: number; health?: number; damage: number } | undefined;
    const selfBase = o.progress.observed_self_damage,
      quarryBase = o.progress.observed_quarry_damage,
      killBase = o.progress.kills,
      started = Date.now();
    const report = (phase: string) => {
      o.progress.phase = phase;
      o.onProgress({
        actions: t.actions,
        decisions: t.decisions,
        inputTokens: t.inputTokens,
        phase,
      });
    };
    const visibleQuarry = (v: AgentObservation) =>
      v.hunt!.quarry.some(
        (q) =>
          q.state === "hunting" &&
          v.visible.some((e) => e.entity_id === q.entity_id)
      );
    const t = new Tactics(this.transport, {
      signal: o.signal,
      maxActions: o.maxActions,
      expiresAt: o.expiresAt,
      progress: o.progress,
      report,
      visibilityReasons: VISIBILITY_FAILURES,
      combatMeasures: (v): Record<Measure, number> => ({
        hunter_damage: v.hunt!.observed_self_damage,
        quarry_damage: v.hunt!.observed_quarry_damage,
      }),
      escalationContext: (v) => ({
        quarry_visible: !!v.hunt && visibleQuarry(v),
        kills: o.progress.kills,
      }),
      evaluate: o.evaluate,
    });
    const observe = async () => {
      const v = await t.observe(o.generation);
      if (v.hunt?.registration !== registration.registration)
        throw new Error("HUNT_UNAVAILABLE");
      const h = v.hunt;
      o.progress.quarry = h.quarry;
      o.progress.kills = killBase + h.kills.length;
      if (h.kills.length) o.progress.kill_log = h.kills.slice(-8);
      for (const q of h.quarry)
        if (q.state === "killed" && !o.progress.killed.includes(q.name))
          o.progress.killed.push(q.name);
      o.progress.observed_self_damage = selfBase + h.observed_self_damage;
      o.progress.observed_quarry_damage = quarryBase + h.observed_quarry_damage;
      o.progress.aggression = h.events.slice(-8);
      if (h.incoming) o.progress.incoming = h.incoming;
      o.progress.hunting_from = h.hunting_from;
      if (visibleQuarry(v)) o.progress.last_contact_at = Date.now();
      t.observed(v);
      return v;
    };
    // Every strike or pursuit carries its authority: a quarry or a hit.
    const guarded = (option: HuntOption, v: AgentObservation): AgentInput => {
      const input = t.inputFor(option, v);
      const base = {
        generation: v.generation,
        agent_id: v.self.agent_id!,
        tick: v.tick,
        max_age_ticks: 40,
        ...input.guard,
      };
      if (option.quarry)
        input.guard = {
          ...base,
          hunt: {
            registration: registration.registration,
            quarry_id: option.quarry,
          },
        };
      else if (option.evidence)
        input.guard = {
          ...base,
          defense: {
            registration: registration.registration,
            event_id: option.evidence.event_id,
            attacker_id: option.evidence.attacker_id!,
          },
        };
      return input;
    };
    // A blocked pursuit puts the quarry in contact, where a bow may reach it.
    const pursued = (option: HuntOption, completed: boolean) => {
      if (option.input?.behavior?.kind !== "pursue") return;
      o.progress.pursuits = (o.progress.pursuits ?? 0) + 1;
      if (completed) delete memory.blocked;
      else memory.blocked = option.quarry;
    };
    try {
      while (
        !o.signal.aborted &&
        Date.now() < o.expiresAt &&
        t.actions < o.maxActions
      ) {
        let v = await observe();
        const observedAt = Date.now();
        if (
          o.progress.reassessment &&
          Date.now() >= o.progress.reassessment.deadline
        )
          return t.finish("needs_plan", "REASSESSMENT_EXHAUSTED");
        if (huntComplete(goal, o.progress))
          return t.finish(
            "completed",
            goal.until === "first_kill" ? "FIRST_KILL" : "ALL_KILLED"
          );
        if (
          goal.give_up_after_ms &&
          Date.now() -
            Math.max(
              o.progress.last_contact_at ?? started,
              v.hunt!.hunting_from
            ) >=
            goal.give_up_after_ms
        )
          return t.finish("needs_plan", "QUARRY_LOST");
        const plan = huntPlan(goal, v, memory);
        // Knockback temporarily removes ground-step affordances.
        if (v.on_ground === true) delete o.progress.landing_recovery;
        if (
          o.progress.landing_recovery &&
          (Date.now() >= o.progress.landing_recovery.deadline ||
            o.progress.landing_recovery.attempts >= 12)
        )
          return t.finish("needs_plan", "LANDING_RECOVERY_EXHAUSTED");
        if (plan.reason === "NO_SAFE_STEP" && v.on_ground === false) {
          const retry = (o.progress.landing_recovery ??= {
            attempts: 0,
            started_at: Date.now(),
            deadline: Date.now() + 1500,
          });
          retry.attempts++;
          o.progress.landing_waits = (o.progress.landing_waits ?? 0) + 1;
          report("waiting_for_landing");
          await wait(100, o.signal);
          continue;
        }
        if (plan.reason) return t.finish("needs_plan", plan.reason);
        if (plan.waiting) {
          delete o.progress.reassessment;
          delete o.progress.combat_recovery;
          t.failures = 0;
          report(plan.waiting);
          await wait(200, o.signal);
          continue;
        }
        const routine = plan.routine;
        if (routine) {
          delete o.progress.reassessment;
          delete o.progress.combat_recovery;
          o.progress.decision_source = "routine";
          o.progress.routine_decisions =
            (o.progress.routine_decisions ?? 0) + 1;
          const searching = routine.input?.behavior?.kind === "search";
          if (searching) {
            // Unreachable waypoints are expected; only a run of them counts.
            t.failures = 0;
            o.progress.searches = (o.progress.searches ?? 0) + 1;
            o.progress.search_point = routine.input!.position!;
          }
          report(routine.phase);
          const completed = await t.act(guarded(routine, v), v);
          pursued(routine, completed);
          if (searching) {
            if (routine.sighting)
              memory.searched[routine.sighting.name] = routine.sighting.tick;
            else memory.index++;
            searchFailures = completed ? 0 : searchFailures + 1;
            if (searchFailures >= SEARCH_ATTEMPTS)
              return t.finish("needs_plan", "SEARCH_EXHAUSTED");
            t.failures = 0;
          }
          await wait(completed ? 0 : 200, o.signal);
          continue;
        }
        const last = previous;
        previous = {
          at: Date.now(),
          ...(v.self.health !== undefined ? { health: v.self.health } : {}),
          damage: v.hunt!.observed_quarry_damage,
        };
        const decided = await t.decide(
          {
            observation: plan.state,
            feedback: {
              last_action: o.progress.last_action,
              last_behavior: o.progress.last_behavior,
              recent_combat: o.progress.recent_combat,
              combat_outcome_note:
                "Recent measured intervals within this goal only. Damage is not causally attributed to a maneuver. No persistent training.",
              reassessment: o.progress.reassessment,
              combat_recovery: o.progress.combat_recovery,
              landing_waits: o.progress.landing_waits,
              observed_changes: last
                ? {
                    elapsed_ms: Date.now() - last.at,
                    ...(v.self.health !== undefined && last.health !== undefined
                      ? { hunter_health_delta: v.self.health - last.health }
                      : {}),
                    quarry_damage_delta:
                      v.hunt!.observed_quarry_damage - last.damage,
                  }
                : undefined,
              selected_item: o.progress.selected_item,
              decision_error: o.progress.decision_error,
            },
          },
          plan.questions,
          (batch) => resolveOption(plan, batch),
          {
            agentId: v.self.agent_id!,
            priority: "combat",
            deadline: Math.min(o.expiresAt, observedAt + observationWindowMs),
          }
        );
        if ("aborted" in decided) break;
        if ("done" in decided) return decided.done;
        if ("retry" in decided) continue;
        let selected = decided.selected;
        if (o.signal.aborted) break;
        if (Date.now() - observedAt > observationWindowMs) continue;
        // A quick decision acts on its own observation: native guards recheck
        // authority, sight, arena and items every tick. A slower one reobserves.
        if (Date.now() - observedAt > QUICK_DECISION_MS) {
          const fresh = await observe();
          if (
            selected.evidence &&
            !fresh.hunt?.events.some(
              (e) => e.event_id === selected.evidence!.event_id
            )
          )
            continue;
          const target = selected.quarry ?? selected.evidence?.attacker_id;
          if (target && !fresh.visible.some((e) => e.entity_id === target)) {
            t.visibilityFailure(
              selected.quarry
                ? "HUNT_TARGET_NOT_VISIBLE"
                : "DEFENSE_ATTACKER_NOT_VISIBLE"
            );
            await wait(100, o.signal);
            continue;
          }
          const refreshed = refreshOption(
            huntPlan(goal, fresh, memory),
            selected
          );
          if (!refreshed) {
            o.progress.stale_decisions = (o.progress.stale_decisions ?? 0) + 1;
            report("revalidating");
            continue;
          }
          selected = refreshed;
          v = fresh;
        }
        if (
          selected.input?.behavior?.kind === "engage" &&
          t.visibilityExpired()
        )
          return t.finish("needs_plan", "COMBAT_VISIBILITY_EXHAUSTED");
        report(selected.phase);
        const completed = await t.act(guarded(selected, v), v);
        pursued(selected, completed);
        if (completed) report(selected.phase);
      }
      return t.ended();
    } catch (e) {
      return t.failed(e);
    }
  }
}
