import { observationWindowMs } from "./runtime.js";
import type {
  AgentObservation,
  ObservationProfile,
  ProtectionView,
} from "../agent/protocol.js";
import type { ControlResult, ControlTransport } from "./controller.js";
import type { ChoiceQuestion, DecisionBatch, DecisionContext } from "./jev.js";
import { quietEscortObservation } from "./observation-policy.js";
import type { PersistentRecovery } from "./persistent.js";
import {
  Tactics,
  wait,
  type CombatOutcome as Outcome,
  type TacticalProgress,
} from "./tactical.js";
import {
  distance,
  protectPlan,
  resolveProtect,
  refreshProtectOption,
  type ProtectGoal,
} from "./protect-policy.js";
type Measure = "protector_damage" | "ward_damage";
/** Damage to the guardian and its ward measured around one engagement. */
export type CombatOutcome = Outcome<Measure>;
export interface ProtectProgress extends TacticalProgress<
  Measure,
  { protected_player_visible: boolean; observed_damage: number }
> {
  player_entity_id?: string;
  player_name?: string;
  observed_damage: number;
  observed_self_damage?: number;
  aggression?: import("../agent/protocol.js").CombatEvidence[];
  coverage?: "watching" | "responding" | "lost_contact" | "impaired";
  tracking?: ProtectionView["tracking"];
  last_seen?: { position: { x: number; y: number; z: number }; tick: number };
  /** Persistent protection: automatic recoveries instead of escalation. */
  guardian?: PersistentRecovery;
  incoming?: ProtectionView["incoming"];
  navigation?: import("../agent/protocol.js").NavigationView;
}
/** Native failures meaning the attacker or ward briefly left view. */
const VISIBILITY_FAILURES = [
  "DEFENSE_ATTACKER_NOT_VISIBLE",
  "DEFENSE_PLAYER_NOT_RECENTLY_SEEN",
  "DEFENSE_PLAYER_OCCLUDED",
  "BOW_AIM_LOST",
];
export interface ProtectOptions {
  signal: AbortSignal;
  maxActions: number;
  expiresAt: number;
  generation: string;
  progress: ProtectProgress;
  /** Persistent guardians end a calm session to restock when this is true. */
  resupplyWanted?: (v: AgentObservation) => boolean;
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
/** Pause between calm watch checks, which make no model call. */
const CALM_WATCH_MS = 100;
/** A decision made within this long of its observation skips reobserving. */
const QUICK_DECISION_MS = 350;
export class ProtectController {
  constructor(private readonly transport: ControlTransport) {}
  async run(
    goal: ProtectGoal,
    registration: ProtectionView,
    o: ProtectOptions
  ): Promise<ControlResult> {
    let lostAt = 0,
      lastSearch = 0;
    let previousDecision:
      | { at: number; health?: number; damage: number }
      | undefined;
    const damageBase = o.progress.observed_damage,
      selfDamageBase = o.progress.observed_self_damage ?? 0;
    // The first calm check-in comes one interval into the session.
    let lastJevAt = Date.now();
    let quiet = false;
    let lastCombatObservation = 0;
    const waitForChange = () =>
      this.transport.waitForChange
        ? this.transport.waitForChange(
            Math.min(1000, Math.max(0, o.expiresAt - Date.now())),
            o.signal
          )
        : wait(CALM_WATCH_MS, o.signal);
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
                phase === "reobserving" ||
                phase === "waiting_for_landing" ||
                phase === "escalated"
              ? "impaired"
              : "responding";
      o.onProgress({
        actions: t.actions,
        decisions: t.decisions,
        inputTokens: t.inputTokens,
        phase,
      });
    };
    const t = new Tactics(this.transport, {
      signal: o.signal,
      maxActions: o.maxActions,
      expiresAt: o.expiresAt,
      progress: o.progress,
      report,
      visibilityReasons: VISIBILITY_FAILURES,
      combatMeasures: (v): Record<Measure, number> => ({
        protector_damage: v.protection!.observed_self_damage ?? 0,
        ward_damage: v.protection!.observed_damage,
      }),
      escalationContext: (v) => ({
        protected_player_visible: v.visible.some(
          (e) => e.entity_id === registration.player_entity_id
        ),
        observed_damage: v.protection?.observed_damage ?? 0,
      }),
      evaluate: o.evaluate,
    });
    const observe = async (profile: ObservationProfile = "combat") => {
      const v = await t.observe(o.generation, profile);
      if (profile === "combat" || v.sampling.profile === "combat")
        lastCombatObservation = Date.now();
      if (v.protection?.registration !== registration.registration)
        throw new Error("PROTECTION_UNAVAILABLE");
      if (v.protection?.tracking) o.progress.tracking = v.protection.tracking;
      o.progress.observed_damage = damageBase + v.protection.observed_damage;
      o.progress.observed_self_damage =
        selfDamageBase + (v.protection.observed_self_damage ?? 0);
      o.progress.aggression = v.protection.events.slice(-8);
      if (v.protection.incoming) o.progress.incoming = v.protection.incoming;
      if (v.self.navigation) o.progress.navigation = v.self.navigation;
      else delete o.progress.navigation;
      t.observed(v);
      return v;
    };
    try {
      while (
        !o.signal.aborted &&
        Date.now() < o.expiresAt &&
        t.actions < o.maxActions
      ) {
        let v = await observe(quiet ? "escort" : "combat");
        if (quiet && v.sampling.profile === "escort") {
          const refreshMs = Math.min(5000, goal.calm_check_ms || 5000);
          if (
            Date.now() - lastCombatObservation < refreshMs &&
            quietEscortObservation(v, registration.registration)
          ) {
            lostAt = 0;
            delete o.progress.reassessment;
            delete o.progress.combat_recovery;
            if (v.self.navigation!.expires_tick! - v.tick <= 40) {
              o.progress.routine_decisions =
                (o.progress.routine_decisions ?? 0) + 1;
              await t.act(
                {
                  action: "behavior",
                  behavior: {
                    kind: "escort",
                    registration: registration.registration,
                    follow_distance: goal.follow_distance,
                    continuous: true,
                  },
                },
                v
              );
            }
            o.progress.decision_source = "routine";
            report(v.self.navigation!.state === "holding" ? "watch" : "escort");
            await waitForChange();
            continue;
          }
          v = await observe();
        }
        quiet = false;
        const observedAt = Date.now();
        const observedMonotonic = performance.now();
        if (
          o.progress.reassessment &&
          Date.now() >= o.progress.reassessment.deadline
        )
          return t.finish("needs_plan", "REASSESSMENT_EXHAUSTED");
        const player = v.visible.find(
          (e) => e.entity_id === registration.player_entity_id
        );
        if (player)
          o.progress.last_seen = {
            position: { ...player.position },
            tick: v.tick,
          };
        const shieldFollowup = t.shieldFollowup(v);
        const plan = protectPlan(goal, v, shieldFollowup);
        t.offered(plan);
        const navigation = v.self.navigation;
        const moving =
          navigation?.registration === registration.registration &&
          (navigation.expires_tick ?? 0) > v.tick &&
          !["interrupted", "expired"].includes(navigation.state);
        const keepEscort = async () => {
          if (!moving || (navigation!.expires_tick ?? 0) - v.tick <= 40) {
            o.progress.routine_decisions =
              (o.progress.routine_decisions ?? 0) + 1;
            await t.act(
              {
                action: "behavior",
                behavior: {
                  kind: "escort",
                  registration: registration.registration,
                  follow_distance: goal.follow_distance,
                  continuous: true,
                },
              },
              v
            );
          }
          report(
            navigation?.state === "blocked"
              ? "impaired"
              : navigation?.state === "holding" ||
                  (!navigation && plan.routine === null)
                ? "watch"
                : navigation?.state === "searching"
                  ? "search"
                  : "escort"
          );
          quiet = !recentThreat;
          await waitForChange();
        };
        const recentThreat =
          v.protection!.events.some((e) => v.tick - e.tick <= 200) ||
          v.protection!.incoming?.threats.some(
            (threat) => threat.expires_tick >= v.tick
          );
        const missing = [
          "TARGET_NOT_VISIBLE",
          "TARGET_DIMENSION_CHANGED",
          "TARGET_UNAVAILABLE",
        ].includes(plan.reason ?? "");
        if (missing && !recentThreat) {
          lostAt ||= Date.now();
          if (
            !goal.persistent &&
            Date.now() - lostAt >= goal.lost_contact_timeout_ms
          )
            return t.finish("needs_plan", "TARGET_LOST");
          await keepEscort();
          continue;
        }
        // Knockback temporarily removes ground-step affordances. Reobserve
        // without issuing movement, spending model quota, or weakening guards.
        // Keep one deadline across intervening lost-contact observations.
        if (v.on_ground === true) delete o.progress.landing_recovery;
        if (
          o.progress.landing_recovery &&
          (Date.now() >= o.progress.landing_recovery.deadline ||
            o.progress.landing_recovery.attempts >= 12)
        )
          return t.finish("needs_plan", "LANDING_RECOVERY_EXHAUSTED");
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
            return t.finish("needs_plan", "TARGET_LOST");
          // Native idle tracking scans every tick. Do not overwrite its gaze
          // with stale bridge-level turn commands during reacquisition. After
          // a second of scanning, walk to where the ward was last witnessed.
          const seen = v.protection?.tracking?.last_seen_position;
          if (
            seen &&
            v.self.position &&
            Date.now() - lostAt >= 1000 &&
            Date.now() - lastSearch >= 1500 &&
            distance(v.self.position, seen) > goal.follow_distance
          ) {
            lastSearch = Date.now();
            await t.act(
              {
                action: "behavior",
                behavior: {
                  kind: "search",
                  registration: registration.registration,
                  follow_distance: goal.follow_distance,
                },
              },
              v
            );
            continue;
          }
          await wait(200, o.signal);
          continue;
        }
        lostAt = 0;
        if (plan.reason) return t.finish("needs_plan", plan.reason);
        // Calm moments follow rules, with an occasional Jev check-in when
        // there is more than one real option to weigh.
        const checkIn =
          (!moving || navigation!.state === "holding") &&
          plan.routine !== undefined &&
          goal.calm_check_ms > 0 &&
          Date.now() - lastJevAt >= goal.calm_check_ms &&
          Object.values(plan.branches).reduce(
            (n, options) => n + Object.keys(options).length,
            0
          ) > 1;
        const routine = checkIn ? undefined : plan.routine;
        if (
          !checkIn &&
          ((routine === null && moving) ||
            ["escort", "regroup"].includes(
              routine?.input?.behavior?.kind ?? ""
            ))
        ) {
          delete o.progress.reassessment;
          delete o.progress.combat_recovery;
          o.progress.decision_source = "routine";
          if (o.resupplyWanted?.(v) && routine === null)
            return t.finish("needs_plan", "RESUPPLY_NEEDED");
          await keepEscort();
          continue;
        }
        // Tactical decisions and other actions take exclusive ownership. Stop
        // the previous escort before awaiting inference, even if it returns late.
        if (moving) await t.act({ action: "stop" }, v);
        const only =
          routine === null ||
          (Object.keys(plan.branches).length === 1 &&
            plan.branches["escort"]?.["watch"]);
        if (routine) {
          // Nothing is happening: act on the rule-based choice, no model call.
          delete o.progress.reassessment;
          delete o.progress.combat_recovery;
          o.progress.decision_source = "routine";
          o.progress.routine_decisions =
            (o.progress.routine_decisions ?? 0) + 1;
          report(routine.phase);
          if (await t.act(t.inputFor(routine, v), v)) report(routine.phase);
          await wait(200, o.signal);
          continue;
        }
        if (only) {
          if (o.resupplyWanted?.(v))
            return t.finish("needs_plan", "RESUPPLY_NEEDED");
          delete o.progress.reassessment;
          delete o.progress.combat_recovery;
          t.failures = 0;
          report("watch");
          // Event-capable transports keep local following armed even at rest;
          // a later ward movement needs no bridge observation to begin following.
          if (this.transport.waitForChange) {
            await keepEscort();
            continue;
          }
          // Calm checks call no model, so look again soon.
          await waitForChange();
          continue;
        }
        const previous = previousDecision;
        lastJevAt = Date.now();
        previousDecision = {
          at: Date.now(),
          ...(v.self.health !== undefined ? { health: v.self.health } : {}),
          damage: v.protection!.observed_damage,
        };
        const decided = await t.decide(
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
          (batch) => resolveProtect(plan, batch),
          {
            agentId: v.self.agent_id!,
            priority: checkIn ? "routine" : "combat",
            deadline: Math.min(o.expiresAt, observedAt + observationWindowMs),
          }
        );
        if ("aborted" in decided) break;
        if ("done" in decided) return decided.done;
        if ("retry" in decided) continue;
        let selected = decided.selected;
        t.selected(selected);
        if (o.signal.aborted) break;
        if (performance.now() - observedMonotonic > observationWindowMs) {
          t.event("decision_discarded", { reason: "DECISION_EXPIRED" });
          continue;
        }
        // A quick decision acts on its own observation: native guards recheck
        // evidence, sight, leash and items every tick. A slower one reobserves.
        if (
          shieldFollowup ||
          performance.now() - observedMonotonic > QUICK_DECISION_MS
        ) {
          const fresh = await observe();
          const freshFollowup = t.shieldFollowup(fresh);
          // The choice depended on a short-lived gap. Reconsider if it closed,
          // expired or disappeared during inference, even for quick decisions.
          if (shieldFollowup && !freshFollowup) continue;
          if (
            shieldFollowup &&
            (fresh.protection!.observed_damage >
              v.protection!.observed_damage ||
              (fresh.self.health ?? 20) < (v.self.health ?? 20))
          ) {
            t.discardShield("damage_changed");
            continue;
          }
          if (
            selected.evidence &&
            !fresh.protection?.events.some(
              (e) => e.event_id === selected.evidence!.event_id
            )
          )
            continue;
          // Self-defense may face away from the ward; the refreshed plan
          // bounds how long ago the ward was witnessed.
          if (
            selected.evidence &&
            selected.evidence?.victim_id !== fresh.self.entity_id &&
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
            t.visibilityFailure("DEFENSE_ATTACKER_NOT_VISIBLE");
            await wait(100, o.signal);
            continue;
          }
          const refreshed = refreshProtectOption(
            protectPlan(goal, fresh, freshFollowup),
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
        if (
          selected.input?.behavior?.kind === "engage" &&
          t.visibilityExpired()
        )
          return t.finish("needs_plan", "COMBAT_VISIBILITY_EXHAUSTED");
        report(selected.phase);
        if (!selected.input) {
          delete o.progress.combat_recovery;
          t.failures = 0;
          await wait(500, o.signal);
          continue;
        }
        const input = t.inputFor(selected, v);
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
        const completed = await t.act(input, v);
        if (completed) report(selected.phase);
        // Every behavior ends with a fresh observation; only pace quiet escorts.
        const inCombat = v.protection!.events.some(
          (e) => !!e.attacker_id && e.expires_at > Date.now()
        );
        await wait(
          inCombat ? 0 : o.progress.combat_recovery ? 100 : 200,
          o.signal
        );
      }
      return t.ended();
    } catch (e) {
      return t.failed(e);
    }
  }
}
