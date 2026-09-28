import { randomUUID } from "node:crypto";
import type {
  AgentInput,
  AgentObservation,
  AgentAction,
  ProtectionView,
} from "../agent/protocol.js";
import type { ControlResult, ControlTransport } from "./controller.js";
import type { ChoiceQuestion, Decision, DecisionBatch } from "./jev.js";
import {
  protectPlan,
  resolveProtect,
  refreshProtectOption,
  type ProtectGoal,
} from "./protect-policy.js";
export interface CombatOutcome {
  action_id: string;
  maneuver: string;
  state: AgentAction["state"];
  reason: string | null;
  elapsed_ticks: number;
  strikes: number;
  defensive_steps: number;
  blocked: boolean;
  observed_target_damage: number;
  /** Observed during the action and following readback, not causal attribution. */
  protector_damage: number;
  ward_damage: number;
}
export interface ProtectProgress {
  player_entity_id?: string;
  player_name?: string;
  phase: string;
  observed_damage: number;
  observed_self_damage?: number;
  aggression?: import("../agent/protocol.js").CombatEvidence[];
  coverage?: "watching" | "responding" | "lost_contact" | "impaired";
  questions: number;
  tracking?: ProtectionView["tracking"];
  selected_item?: string;
  last_seen?: { position: { x: number; y: number; z: number }; tick: number };
  last_action?: unknown;
  last_behavior?: AgentAction;
  reassessments?: number;
  reassessment?: { attempts: number; started_at: number; deadline: number };
  visibility_failures?: number;
  combat_reacquisitions?: number;
  stale_decisions?: number;
  landing_waits?: number;
  landing_recovery?: { attempts: number; started_at: number; deadline: number };
  combat_recovery?: {
    attempts: number;
    started_at: number;
    deadline: number;
    reason: string;
  };
  escalation?: {
    reason: string;
    created_at: number;
    required_action: "inspect_and_replan";
    observation?: {
      captured_at: number;
      tick: number;
      health?: number;
      hunger?: number;
      on_ground?: boolean;
      position?: AgentObservation["self"]["position"];
      protected_player_visible: boolean;
      observed_damage: number;
      inventory: Array<
        Pick<
          AgentObservation["inventory"]["slots"][number],
          "slot" | "type" | "count" | "capability"
        >
      >;
    };
  };
  decision_source?: "jev";
  decision?: { activity: Decision; action?: Decision };
  decision_error?: string;
  decision_failures?: number;
  strikes?: number;
  observed_target_damage?: number;
  shots_released?: number;
  recoveries?: number;
  escapes?: number;
  regroups?: number;
  bow_interruptions?: number;
  defensive_steps?: number;
  threat_triggers?: number;
  incoming?: ProtectionView["incoming"];
  defensive_blocks?: number;
  recent_combat?: CombatOutcome[];
}
export interface ProtectOptions {
  signal: AbortSignal;
  maxActions: number;
  expiresAt: number;
  generation: string;
  progress: ProtectProgress;
  evaluate: (
    state: unknown,
    questions: Record<string, ChoiceQuestion>,
    signal: AbortSignal
  ) => Promise<DecisionBatch>;
  onProgress: (p: {
    actions: number;
    decisions: number;
    inputTokens: number;
    phase: string;
  }) => void;
}
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
export class ProtectController {
  constructor(private readonly transport: ControlTransport) {}
  async run(
    goal: ProtectGoal,
    registration: ProtectionView,
    o: ProtectOptions
  ): Promise<ControlResult> {
    let actions = 0,
      decisions = 0,
      inputTokens = 0,
      unknown = false,
      failures = 0,
      lostAt = 0;
    let latest: AgentObservation | undefined;
    let pendingCombat:
      | { outcome: CombatOutcome; ward: number; self: number }
      | undefined;
    let previousDecision:
      | { at: number; health?: number; damage: number }
      | undefined;
    delete o.progress.escalation;
    delete o.progress.reassessment;
    delete o.progress.combat_recovery;
    delete o.progress.landing_recovery;
    const start = Date.now(),
      damageBase = o.progress.observed_damage,
      selfDamageBase = o.progress.observed_self_damage ?? 0;
    let stagnant = 0,
      decisionFailures = 0;
    const finish = (
      state: ControlResult["state"],
      reason: string
    ): ControlResult => {
      if (state === "needs_plan") {
        o.progress.escalation = {
          reason,
          created_at: Date.now(),
          required_action: "inspect_and_replan",
          ...(latest
            ? {
                observation: {
                  captured_at: latest.captured_at,
                  tick: latest.tick,
                  ...(latest.self.health !== undefined
                    ? { health: latest.self.health }
                    : {}),
                  ...(latest.hunger !== undefined
                    ? { hunger: latest.hunger }
                    : {}),
                  ...(latest.on_ground !== undefined
                    ? { on_ground: latest.on_ground }
                    : {}),
                  ...(latest.self.position
                    ? { position: latest.self.position }
                    : {}),
                  protected_player_visible: latest.visible.some(
                    (e) => e.entity_id === registration.player_entity_id
                  ),
                  observed_damage: latest.protection?.observed_damage ?? 0,
                  inventory: latest.inventory.slots.map(
                    ({ slot, type, count, capability }) => ({
                      slot,
                      type,
                      count,
                      ...(capability ? { capability } : {}),
                    })
                  ),
                },
              }
            : {}),
        };
        report("escalated");
      }
      return {
        state,
        reason,
        actions,
        decisions,
        inputTokens,
        elapsedMs: Date.now() - start,
      };
    };
    const report = (phase: string) => {
      o.progress.phase = phase;
      o.progress.coverage =
        phase === "watch" || phase === "escort"
          ? "watching"
          : phase === "search"
            ? "lost_contact"
            : phase === "impaired" ||
                phase === "waiting_for_jev" ||
                phase === "reassessing" ||
                phase === "reacquiring" ||
                phase === "revalidating" ||
                phase === "waiting_for_landing" ||
                phase === "escalated"
              ? "impaired"
              : "responding";
      o.onProgress({ actions, decisions, inputTokens, phase });
    };
    const observe = async () => {
      const v = await this.transport.observe(o.signal);
      if (v.generation !== o.generation || v.self.lifecycle !== "alive")
        throw new Error("WORLD_OR_CHARACTER_CHANGED");
      if (v.protection?.registration !== registration.registration)
        throw new Error("PROTECTION_UNAVAILABLE");
      latest = v;
      if (v.protection?.tracking) o.progress.tracking = v.protection.tracking;
      o.progress.observed_damage = damageBase + v.protection.observed_damage;
      o.progress.observed_self_damage =
        selfDamageBase + (v.protection.observed_self_damage ?? 0);
      o.progress.aggression = v.protection.events.slice(-8);
      if (v.protection.incoming) o.progress.incoming = v.protection.incoming;
      if (pendingCombat) {
        pendingCombat.outcome.ward_damage = Math.max(
          0,
          v.protection.observed_damage - pendingCombat.ward
        );
        pendingCombat.outcome.protector_damage = Math.max(
          0,
          (v.protection.observed_self_damage ?? 0) - pendingCombat.self
        );
        o.progress.recent_combat = [
          ...(o.progress.recent_combat ?? []),
          pendingCombat.outcome,
        ].slice(-8);
        pendingCombat = undefined;
      }
      return v;
    };
    const visibilityFailure = (reason: string) => {
      const retry = (o.progress.combat_recovery ??= {
        attempts: 0,
        started_at: Date.now(),
        deadline: Date.now() + 5000,
        reason,
      });
      retry.reason = reason;
      retry.attempts++;
      o.progress.visibility_failures =
        (o.progress.visibility_failures ?? 0) + 1;
      report("reacquiring");
    };
    const visibilityExpired = () =>
      !!o.progress.combat_recovery &&
      (o.progress.combat_recovery.attempts >= 12 ||
        Date.now() >= o.progress.combat_recovery.deadline);
    const act = async (input: AgentInput, v: AgentObservation) => {
      if (o.signal.aborted || Date.now() >= o.expiresAt) return false;
      if (actions >= o.maxActions) throw new Error("ACTION_LIMIT");
      const id = randomUUID();
      actions++;
      unknown = true;
      const result = await this.transport.act({
        ...input,
        request_id: id,
        wait_ms: 5000,
        guard: {
          generation: v.generation,
          agent_id: v.self.agent_id!,
          tick: v.tick,
          max_age_ticks: 40,
          ...(input.action === "move" ? { safe_move: true } : {}),
          ...input.guard,
        },
      });
      if (
        result.action?.action_id !== id ||
        ["running", "queued"].includes(result.action.state)
      )
        throw new Error("RESULT_UNKNOWN");
      unknown = false;
      o.progress.last_action = result.action;
      if (input.action === "behavior") {
        o.progress.last_behavior = result.action;
        const e = result.action.evidence;
        o.progress.strikes =
          (o.progress.strikes ?? 0) + Number(e["strikes"] ?? 0);
        o.progress.observed_target_damage =
          (o.progress.observed_target_damage ?? 0) +
          Number(e["observed_target_damage"] ?? 0);
        o.progress.shots_released =
          (o.progress.shots_released ?? 0) + Number(e["shots_released"] ?? 0);
        o.progress.combat_reacquisitions =
          (o.progress.combat_reacquisitions ?? 0) +
          Number(e["visibility_reacquisitions"] ?? 0);
        o.progress.threat_triggers =
          (o.progress.threat_triggers ?? 0) + Number(e["threat_triggers"] ?? 0);
        const defensiveSteps = Number(e["defensive_steps"] ?? 0);
        o.progress.defensive_steps =
          (o.progress.defensive_steps ?? 0) + defensiveSteps;
        if (e["defensive_blocked"] === true)
          o.progress.defensive_blocks = (o.progress.defensive_blocks ?? 0) + 1;
        if (input.behavior?.kind === "engage")
          pendingCombat = {
            ward: v.protection!.observed_damage,
            self: v.protection!.observed_self_damage ?? 0,
            outcome: {
              action_id: id,
              maneuver:
                input.behavior.maneuver ?? input.behavior.style ?? "unknown",
              state: result.action.state,
              reason: result.action.reason,
              elapsed_ticks: result.action.elapsed_ticks,
              strikes: Number(e["strikes"] ?? 0),
              defensive_steps: defensiveSteps,
              blocked: e["defensive_blocked"] === true,
              observed_target_damage: Number(e["observed_target_damage"] ?? 0),
              protector_damage: 0,
              ward_damage: 0,
            },
          };
        if (
          input.behavior?.kind === "regroup" &&
          Number(e["distance_moved"] ?? 0) > 0.1
        )
          o.progress.regroups = (o.progress.regroups ?? 0) + 1;
        if (e["outcome"] === "bow_interrupted_by_melee")
          o.progress.bow_interruptions =
            (o.progress.bow_interruptions ?? 0) + 1;
        if (e["escape_completed"] === true)
          o.progress.escapes = (o.progress.escapes ?? 0) + 1;
        if (e["outcome"] === "consumed")
          o.progress.recoveries = (o.progress.recoveries ?? 0) + 1;
      }
      if (result.action.state !== "completed") {
        if (
          [
            "DEFENSE_ATTACKER_NOT_VISIBLE",
            "DEFENSE_PLAYER_NOT_RECENTLY_SEEN",
            "DEFENSE_PLAYER_OCCLUDED",
            "BOW_AIM_LOST",
          ].includes(result.action.reason ?? "")
        ) {
          visibilityFailure(result.action.reason!);
          return false;
        }
        if (++failures >= 3)
          throw new Error(result.action.reason ?? "REPEATED_ACTION_FAILURE");
        return false;
      }
      if (input.action === "behavior") {
        const e = result.action.evidence;
        const progress =
          input.behavior?.kind === "engage"
            ? Number(e["strikes"] ?? 0) > 0 ||
              Number(e["shots_released"] ?? 0) > 0 ||
              Number(e["distance_moved"] ?? 0) > 0.1 ||
              e["outcome"] === "target_dead" ||
              e["outcome"] === "bow_interrupted_by_melee"
            : input.behavior?.kind === "guard"
              ? e["outcome"] === "threat_watch_complete" ||
                e["outcome"] === "threat_watch_interrupted" ||
                e["outcome"] === "threat_response_complete"
              : input.behavior?.kind === "escape"
                ? e["escape_completed"] === true || e["outcome"] === "consumed"
                : input.behavior?.kind === "recover"
                  ? e["outcome"] === "consumed"
                  : Number(e["distance_moved"] ?? 0) > 0.1 ||
                    e["outcome"] === "escort_distance_reached" ||
                    e["outcome"] === "regroup_distance_reached";
        if (progress) {
          failures = 0;
          delete o.progress.combat_recovery;
          delete o.progress.landing_recovery;
        } else if (++failures >= 3) throw new Error("NO_BEHAVIOR_PROGRESS");
      }
      if (input.action === "move" && result.position && v.self.position) {
        const d = Math.hypot(
          result.position.x - v.self.position.x,
          result.position.z - v.self.position.z
        );
        stagnant = d < 0.05 ? stagnant + 1 : 0;
        if (stagnant >= 3) throw new Error("NO_MOVEMENT_PROGRESS");
      }
      return true;
    };
    try {
      while (
        !o.signal.aborted &&
        Date.now() < o.expiresAt &&
        actions < o.maxActions
      ) {
        let v = await observe();
        const observedAt = Date.now();
        if (
          o.progress.reassessment &&
          Date.now() >= o.progress.reassessment.deadline
        )
          return finish("needs_plan", "REASSESSMENT_EXHAUSTED");
        const player = v.visible.find(
          (e) => e.entity_id === registration.player_entity_id
        );
        if (player)
          o.progress.last_seen = {
            position: { ...player.position },
            tick: v.tick,
          };
        const plan = protectPlan(goal, v);
        // Knockback temporarily removes ground-step affordances. Reobserve
        // without issuing movement, spending model quota, or weakening guards.
        // Keep one deadline across intervening lost-contact observations.
        if (v.on_ground === true) delete o.progress.landing_recovery;
        if (
          o.progress.landing_recovery &&
          (Date.now() >= o.progress.landing_recovery.deadline ||
            o.progress.landing_recovery.attempts >= 12)
        )
          return finish("needs_plan", "LANDING_RECOVERY_EXHAUSTED");
        if (
          ["PROTECTOR_HEALTH_LOW", "NO_SAFE_STEP"].includes(
            plan.reason ?? ""
          ) &&
          v.on_ground === false
        ) {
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
        if (plan.reason === "TARGET_NOT_VISIBLE") {
          lostAt ||= Date.now();
          report("search");
          if (Date.now() - lostAt >= goal.lost_contact_timeout_ms)
            return finish("needs_plan", "TARGET_LOST");
          // Native idle tracking scans every tick. Do not overwrite its gaze
          // with stale bridge-level turn commands during reacquisition.
          await wait(200, o.signal);
          continue;
        }
        lostAt = 0;
        if (plan.reason) return finish("needs_plan", plan.reason);
        const only =
          Object.keys(plan.branches).length === 1 &&
          plan.branches["escort"]?.["watch"];
        if (only) {
          delete o.progress.reassessment;
          delete o.progress.combat_recovery;
          failures = 0;
          report("watch");
          await wait(500, o.signal);
          continue;
        }
        let batch: DecisionBatch;
        let selected: ReturnType<typeof resolveProtect>;
        try {
          const previous = previousDecision;
          previousDecision = {
            at: Date.now(),
            ...(v.self.health !== undefined ? { health: v.self.health } : {}),
            damage: v.protection!.observed_damage,
          };
          batch = await o.evaluate(
            {
              observation: plan.state,
              feedback: {
                last_action: o.progress.last_action,
                last_behavior: o.progress.last_behavior,
                recent_combat: o.progress.recent_combat,
                combat_outcome_note:
                  "Recent measured intervals within this goal only. Damage is not causally attributed to a maneuver; commanded steps are not successful dodges. No persistent training.",
                reassessment: o.progress.reassessment,
                combat_recovery: o.progress.combat_recovery,
                landing_waits: o.progress.landing_waits,
                observed_changes: previous
                  ? {
                      elapsed_ms: Date.now() - previous.at,
                      ...(v.self.health !== undefined &&
                      previous.health !== undefined
                        ? {
                            protector_health_delta:
                              v.self.health - previous.health,
                          }
                        : {}),
                      protected_player_damage_delta:
                        v.protection!.observed_damage - previous.damage,
                    }
                  : undefined,
                selected_item: o.progress.selected_item,
                decision_error: o.progress.decision_error,
              },
            },
            plan.questions,
            o.signal
          );
          decisions++;
          inputTokens += batch.inputTokens;
          o.progress.questions += Object.keys(plan.questions).length;
          const activity = batch.answers["activity"];
          if (activity)
            o.progress.decision = {
              activity,
              ...(batch.answers[activity.choice]
                ? { action: batch.answers[activity.choice]! }
                : {}),
            };
          o.progress.decision_source = "jev";
          if (
            o.progress.reassessment &&
            Date.now() >= o.progress.reassessment.deadline
          )
            return finish("needs_plan", "REASSESSMENT_EXHAUSTED");
          selected = resolveProtect(plan, batch);
          delete o.progress.reassessment;
          delete o.progress.decision_error;
          decisionFailures = 0;
        } catch (e) {
          if (o.signal.aborted) break;
          const reason = e instanceof Error ? e.message : "JEV_UNAVAILABLE";
          if (reason === "REASSESS_REQUESTED") {
            delete o.progress.decision_error;
            decisionFailures = 0;
            const retry = (o.progress.reassessment ??= {
              attempts: 0,
              started_at: Date.now(),
              deadline: Date.now() + 2500,
            });
            retry.attempts++;
            o.progress.reassessments = (o.progress.reassessments ?? 0) + 1;
            report("reassessing");
            if (retry.attempts >= 3 || Date.now() >= retry.deadline)
              return finish("needs_plan", "REASSESSMENT_EXHAUSTED");
            await wait(
              Math.min(
                150 * retry.attempts,
                Math.max(0, retry.deadline - Date.now()),
                Math.max(0, o.expiresAt - Date.now())
              ),
              o.signal
            );
            continue;
          }
          if (
            !["JEV_UNAVAILABLE", "JEV_CAPACITY", "INVALID_DECISION"].includes(
              reason
            )
          )
            throw e;
          o.progress.decision_error = reason;
          o.progress.decision_failures =
            (o.progress.decision_failures ?? 0) + 1;
          report("waiting_for_jev");
          if (++decisionFailures >= 3) throw e;
          await wait(
            Math.min(
              250 * decisionFailures,
              Math.max(0, o.expiresAt - Date.now())
            ),
            o.signal
          );
          // Reobserve and ask Jev again. Never execute an unchosen branch.
          continue;
        }
        if (o.signal.aborted) break;
        if (Date.now() - observedAt > 1500) continue;
        {
          const fresh = await observe();
          if (
            selected.evidence &&
            !fresh.protection?.events.some(
              (e) => e.event_id === selected.evidence!.event_id
            )
          )
            continue;
          if (
            !fresh.visible.some(
              (e) => e.entity_id === registration.player_entity_id
            )
          )
            continue;
          if (
            selected.evidence &&
            !fresh.visible.some(
              (e) => e.entity_id === selected.evidence!.attacker_id
            )
          ) {
            visibilityFailure("DEFENSE_ATTACKER_NOT_VISIBLE");
            await wait(100, o.signal);
            continue;
          }
          const refreshed = refreshProtectOption(
            protectPlan(goal, fresh),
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
        // The window bounds more combat attempts, not a newly chosen recovery
        // or escort. Do not discard a valid healing choice because aim failed.
        if (selected.input?.behavior?.kind === "engage" && visibilityExpired())
          return finish("needs_plan", "COMBAT_VISIBILITY_EXHAUSTED");
        report(selected.phase);
        if (!selected.input) {
          delete o.progress.combat_recovery;
          failures = 0;
          await wait(500, o.signal);
          continue;
        }
        const input = { ...selected.input };
        if (selected.item) {
          const slot = selected.item.slot;
          o.progress.selected_item = selected.item.type;
          input.guard = {
            generation: v.generation,
            agent_id: v.self.agent_id!,
            tick: v.tick,
            max_age_ticks: 40,
            item: { slot, fingerprint: selected.item.fingerprint! },
          };
        }
        if (selected.evidence)
          input.guard = {
            generation: v.generation,
            agent_id: v.self.agent_id!,
            tick: v.tick,
            max_age_ticks: 40,
            ...input.guard,
            defense: {
              registration: registration.registration,
              event_id: selected.evidence.event_id,
              attacker_id: selected.evidence.attacker_id!,
            },
          };
        const completed = await act(input, v);
        if (completed) report(selected.phase);
        await wait(o.progress.combat_recovery ? 100 : 200, o.signal);
      }
      return finish(
        o.signal.aborted ? "cancelled" : "limit",
        o.signal.aborted ? "CANCELLED" : "CONTROL_LIMIT"
      );
    } catch (e) {
      return finish(
        unknown
          ? "needs_plan"
          : o.signal.aborted
            ? "cancelled"
            : String(e).includes("LIMIT")
              ? "limit"
              : "needs_plan",
        unknown
          ? "RESULT_UNKNOWN"
          : e instanceof Error
            ? e.message
            : "CONTROLLER_UNAVAILABLE"
      );
    }
  }
}
