import { randomUUID } from "node:crypto";
import { observationFailureReason } from "../agent/service.js";
import { ShieldFollowup } from "./shield-followup.js";
import type {
  AgentAction,
  AgentInput,
  AgentObservation,
  ObservedItem,
  ObservationProfile,
} from "../agent/protocol.js";
import type { ControlResult, ControlTransport } from "./controller.js";
import type {
  ChoiceQuestion,
  Decision,
  DecisionBatch,
  DecisionContext,
} from "./jev.js";

/** Shared mechanics of Jev-directed combat goals (protect today): guarded
 * action receipts, measured engagement outcomes, the batched decision with
 * bounded retries and reassessment, and escalation. Each goal keeps its own
 * plan, eligibility refresh and main loop. */

/** One engagement's measured interval. Measures M are observed during the
 * action and the following readback, not causal attribution. */
export type CombatOutcome<M extends string = never> = {
  action_id: string;
  maneuver: string;
  state: AgentAction["state"];
  reason: string | null;
  elapsed_ticks: number;
  strikes: number;
  defensive_steps: number;
  blocked: boolean;
  observed_target_damage: number;
} & Record<M, number>;
export interface RetryWindow {
  attempts: number;
  started_at: number;
  deadline: number;
}
/** Small bounded breadcrumbs, never full prompts, inventories or credentials. */
export interface TacticalEvent {
  event_id: string;
  kind: string;
  bridge_wall_ms: number;
  bridge_monotonic_ms: number;
  observation_id?: string;
  decision_id?: string;
  action_id?: string;
  native_tick?: number;
  native_captured_at?: number;
  health?: number;
  lifecycle?: string;
  visible_entities?: number;
  ward_visible?: boolean;
  /** Native and bridge wall clocks are not assumed synchronized. */
  clock_skew?: boolean;
  elapsed_ms?: number;
  reason?: string;
  details?: Record<string, string | number | boolean | undefined>;
}
export interface ShieldMetrics {
  offered: number;
  selected: number;
  started: number;
  completed: number;
  /** Melee receipts reporting a measured raised-shield interval, in either arm. */
  native_shield_started: number;
  native_shield_completed: number;
  gaps: number;
  valid_windows: number;
  dispatched: number;
  results: number;
  discards: Record<string, number>;
}
/** Terminal escalation with the latest observation, plus goal context E. */
export interface Escalation<E = unknown> {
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
    inventory: Array<
      Pick<
        AgentObservation["inventory"]["slots"][number],
        "slot" | "type" | "count" | "capability"
      >
    >;
  } & E;
}
export interface TacticalProgress<M extends string = never, E = unknown> {
  phase: string;
  questions: number;
  selected_item?: string;
  last_action?: unknown;
  last_behavior?: AgentAction;
  reassessments?: number;
  reassessment?: RetryWindow;
  visibility_failures?: number;
  combat_reacquisitions?: number;
  stale_decisions?: number;
  landing_waits?: number;
  landing_recovery?: RetryWindow;
  combat_recovery?: RetryWindow & { reason: string };
  escalation?: Escalation<E>;
  decision_source?: "jev" | "routine";
  /** Calm-moment choices made by rule, without a model call. */
  routine_decisions?: number;
  decision?: { activity: Decision; action?: Decision };
  decision_error?: string;
  decision_failures?: number;
  /** Round trip of the latest Jev request, in milliseconds. */
  decision_latency_ms?: number;
  observation_failures?: number;
  observation_retries?: number;
  observation_error?: string;
  recent_events?: TacticalEvent[];
  shield_metrics?: ShieldMetrics;
  strikes?: number;
  observed_target_damage?: number;
  shots_released?: number;
  recoveries?: number;
  escapes?: number;
  regroups?: number;
  bow_interruptions?: number;
  defensive_steps?: number;
  threat_triggers?: number;
  defensive_blocks?: number;
  recent_combat?: CombatOutcome<M>[];
  shield_followup_opportunities?: number;
  shield_followups?: number;
  last_shield_followup?: {
    source_action_id: string;
    action_id: string;
    kind: string;
    style?: string;
    state: AgentAction["state"];
    outcome?: unknown;
  };
}
export interface TacticalOptions<M extends string, E> {
  signal: AbortSignal;
  maxActions: number;
  expiresAt: number;
  progress: TacticalProgress<M, E>;
  /** Record a phase change and publish counters. */
  report: (phase: string) => void;
  /** Native failures meaning a combat target or beneficiary left view. */
  visibilityReasons: readonly string[];
  /** Totals compared before and after each engagement. */
  combatMeasures: (v: AgentObservation) => Record<M, number>;
  /** Goal context kept in an escalation's observation. */
  escalationContext: (v: AgentObservation) => E;
  evaluate: (
    state: unknown,
    questions: Record<string, ChoiceQuestion>,
    signal: AbortSignal,
    context?: DecisionContext
  ) => Promise<DecisionBatch>;
}
export type Decided<T> =
  | { selected: T }
  /** Reobserve and ask again. */
  | { retry: true }
  | { done: ControlResult }
  | { aborted: true };
/** Recoverable decision faults: reobserve and ask Jev again. */
const DECISION_FAULTS = [
  "JEV_TIMEOUT",
  "JEV_TRANSPORT_ERROR",
  "JEV_RATE_LIMITED",
  "JEV_OVERLOADED",
  "JEV_UNAVAILABLE",
  "JEV_CAPACITY",
  "JEV_STALE",
  "JEV_SUPERSEDED",
  "INVALID_DECISION",
];
/** Read-only observations can be repeated; unknown/native policy failures cannot. */
const OBSERVATION_TRANSIENTS = new Set([
  "PACK_TASK_TIMEOUT",
  "OBSERVATION_TIMEOUT",
  "PACK_DISCONNECTED",
  "PACK_NOT_CONNECTED",
  "WORLD_UNAVAILABLE",
  "BRIDGE_BACKPRESSURE",
]);
export const wait = (ms: number, signal: AbortSignal) =>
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
/** A complete action-item bundle offered to Jev. */
export interface TacticalOption {
  description: string;
  input?: AgentInput;
  item?: ObservedItem;
  phase: string;
}
/** Questions with an "activity" choice and one question per activity, whose
 * options are the bundles in branches. */
export interface TacticalPlan<O extends TacticalOption> {
  questions: Record<string, ChoiceQuestion>;
  branches: Record<string, Record<string, O>>;
  reason?: string;
}
/** Keep the chosen intent, but reject it if current eligibility has changed.
 * Branch indices can reorder between observations, so match target and item
 * identity rather than replaying the model's old branch index. */
export function refreshOption<O extends TacticalOption>(
  plan: TacticalPlan<O>,
  selected: O
): O | undefined {
  if (plan.reason) return undefined;
  for (const branch of Object.keys(plan.questions["activity"]?.options ?? {}))
    for (const option of Object.values(plan.branches[branch] ?? {}))
      if (
        option.phase === selected.phase &&
        option.input?.action === selected.input?.action &&
        option.input?.entity_id === selected.input?.entity_id &&
        option.input?.behavior?.kind === selected.input?.behavior?.kind &&
        option.input?.behavior?.style === selected.input?.behavior?.style &&
        option.input?.behavior?.maneuver ===
          selected.input?.behavior?.maneuver &&
        option.input?.behavior?.escape_direction ===
          selected.input?.behavior?.escape_direction &&
        option.item?.slot === selected.item?.slot &&
        option.item?.fingerprint === selected.item?.fingerprint
      )
        return option;
  return undefined;
}
/** The bundle Jev chose: an offered activity and one of its offered options.
 * Throws REASSESS_REQUESTED or INVALID_DECISION. */
export function resolveOption<O extends TacticalOption>(
  plan: TacticalPlan<O>,
  batch: DecisionBatch
): O {
  const activity = batch.answers["activity"];
  if (!activity) throw new Error("INVALID_DECISION");
  if (
    !Object.prototype.hasOwnProperty.call(
      plan.questions["activity"]?.options ?? {},
      activity.choice
    )
  )
    throw new Error("INVALID_DECISION");
  const action = batch.answers[activity.choice];
  if (
    !action ||
    !Object.prototype.hasOwnProperty.call(
      plan.questions[activity.choice]?.options ?? {},
      action.choice
    ) ||
    [activity, action].some(
      (a) =>
        !Number.isFinite(a.confidence) || a.confidence < 0 || a.confidence > 1
    )
  )
    throw new Error("INVALID_DECISION");
  if (action.choice === "reassess") throw new Error("REASSESS_REQUESTED");
  const options = plan.branches[activity.choice];
  if (!options || !Object.prototype.hasOwnProperty.call(options, action.choice))
    throw new Error("INVALID_DECISION");
  // Confidence measures preference concentration, not permission or safety.
  // Every offered bundle is bounded and rechecked by native guards. Execute
  // Jev's chosen bundle even when several permitted responses are competitive.
  return options[action.choice]!;
}
/** Whether a completed native behavior made measurable progress. */
export function behaviorProgressed(
  kind: string | undefined,
  e: Record<string, unknown>
): boolean {
  return kind === "engage"
    ? Number(e["strikes"] ?? 0) > 0 ||
        Number(e["shots_released"] ?? 0) > 0 ||
        Number(e["distance_moved"] ?? 0) > 0.1 ||
        e["outcome"] === "target_dead" ||
        e["outcome"] === "ward_attacker_changed" ||
        e["outcome"] === "shield_gap_reconsider" ||
        e["outcome"] === "bow_interrupted_by_melee"
    : kind === "brace"
      ? Number(e["shield_hold_ticks"] ?? 0) >= 5
      : kind === "guard"
        ? e["outcome"] === "threat_watch_complete" ||
          e["outcome"] === "threat_watch_interrupted" ||
          e["outcome"] === "threat_response_complete"
        : kind === "escape"
          ? e["escape_completed"] === true || e["outcome"] === "consumed"
          : kind === "recover"
            ? e["outcome"] === "consumed"
            : Number(e["distance_moved"] ?? 0) > 0.1 ||
              e["outcome"] === "escort_intent_accepted" ||
              e["outcome"] === "escort_distance_reached" ||
              e["outcome"] === "regroup_distance_reached" ||
              (typeof e["outcome"] === "string" &&
                /_interrupted_by_(attack|threat)$/.test(e["outcome"])) ||
              e["outcome"] === "ward_reacquired" ||
              e["outcome"] === "quarry_sighted" ||
              e["outcome"] === "quarry_in_reach" ||
              e["outcome"] === "search_point_reached";
}
export class Tactics<M extends string = never, E = unknown> {
  private readonly shieldWindow = new ShieldFollowup((reason) =>
    this.recordShieldDiscard(reason)
  );
  private observationId: string | undefined;
  private decisionId: string | undefined;
  private readonly validShieldWindows = new Set<string>();

  private get shieldMetrics(): ShieldMetrics {
    return (this.progress.shield_metrics ??= {
      offered: 0,
      selected: 0,
      started: 0,
      completed: 0,
      native_shield_started: 0,
      native_shield_completed: 0,
      gaps: 0,
      valid_windows: 0,
      dispatched: 0,
      results: 0,
      discards: {},
    });
  }

  event(
    kind: string,
    fields: Pick<
      TacticalEvent,
      "action_id" | "elapsed_ms" | "reason" | "details"
    > = {},
    view: AgentObservation | null | undefined = this.latest
  ) {
    const wall = Date.now();
    const ward = view?.protection?.player_entity_id;
    const age = view ? wall - view.captured_at : 0;
    this.progress.recent_events = [
      ...(this.progress.recent_events ?? []),
      {
        event_id: randomUUID(),
        kind,
        bridge_wall_ms: wall,
        bridge_monotonic_ms: performance.now(),
        ...(this.observationId ? { observation_id: this.observationId } : {}),
        ...(this.decisionId ? { decision_id: this.decisionId } : {}),
        ...(view
          ? {
              native_tick: view.tick,
              native_captured_at: view.captured_at,
              lifecycle: view.self.lifecycle,
              ...(view.self.health !== undefined
                ? { health: view.self.health }
                : {}),
              visible_entities: view.visible.length,
              ...(ward
                ? {
                    ward_visible: view.visible.some(
                      (e) => e.entity_id === ward
                    ),
                  }
                : {}),
              ...(age < 0 || age > 60000 || !Number.isFinite(age)
                ? { clock_skew: true }
                : {}),
            }
          : {}),
        ...fields,
      },
    ].slice(-64);
  }

  /** Record shield offer/selection exposure without choosing the policy. */
  offered(plan: TacticalPlan<TacticalOption>) {
    if (
      Object.values(plan.branches).some((branch) =>
        Object.values(branch).some(
          (option) => option.input?.behavior?.kind === "brace"
        )
      )
    ) {
      this.shieldMetrics.offered++;
      this.event("shield_offered");
    }
  }

  selected(option: TacticalOption) {
    if (option.input?.behavior?.kind === "brace") {
      this.shieldMetrics.selected++;
      this.event("shield_selected");
    }
  }

  discardShield(reason: string) {
    this.shieldWindow.invalidate(reason);
  }

  private recordShieldDiscard(reason: string) {
    const discards = this.shieldMetrics.discards;
    discards[reason] = (discards[reason] ?? 0) + 1;
    this.event("shield_discarded", { reason });
  }

  shieldFollowup(v: AgentObservation) {
    const facts = this.shieldWindow.facts(v);
    if (facts && !this.validShieldWindows.has(facts.source_action_id)) {
      this.validShieldWindows.add(facts.source_action_id);
      // Only one window is retained; keep bookkeeping bounded too.
      if (this.validShieldWindows.size > 8)
        this.validShieldWindows.delete(
          this.validShieldWindows.values().next().value!
        );
      this.shieldMetrics.valid_windows++;
      this.event(
        "shield_window_valid",
        { action_id: facts.source_action_id },
        v
      );
    }
    return v.protection ? facts : undefined;
  }
  actions = 0;
  decisions = 0;
  inputTokens = 0;
  /** An action was sent and its receipt is not yet known. */
  unknown = false;
  /** Consecutive failed or ineffective actions. */
  failures = 0;
  latest: AgentObservation | undefined;
  private stagnant = 0;
  private decisionFailures = 0;
  private pending:
    | { outcome: CombatOutcome<M>; baseline: Record<M, number> }
    | undefined;
  private readonly start = performance.now();
  /** A new session starts without a previous session's retry windows. */
  constructor(
    private readonly transport: ControlTransport,
    private readonly o: TacticalOptions<M, E>
  ) {
    delete o.progress.escalation;
    delete o.progress.reassessment;
    delete o.progress.combat_recovery;
    delete o.progress.landing_recovery;
  }
  private get progress() {
    return this.o.progress;
  }
  /** A fresh observation of the same world and living character. */
  async observe(
    generation: string,
    profile: ObservationProfile = "combat"
  ): Promise<AgentObservation> {
    const recoveryStart = performance.now();
    for (let attempt = 1; ; attempt++) {
      if (this.o.signal.aborted) throw new Error("REQUEST_CANCELLED");
      if (Date.now() >= this.o.expiresAt) throw new Error("CONTROL_LIMIT");
      const started = performance.now();
      this.observationId = randomUUID();
      this.event(
        "observation_started",
        { details: { attempt, profile } },
        null
      );
      const timeout = AbortSignal.timeout(
        Math.max(
          1,
          Math.min(
            5000,
            this.o.expiresAt - Date.now(),
            15000 - (started - recoveryStart)
          )
        )
      );
      const signal = AbortSignal.any([this.o.signal, timeout]);
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(new Error("REQUEST_CANCELLED"));
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        const v = await Promise.race([
          this.transport.observe(signal, profile),
          cancelled,
        ]);
        if (this.o.signal.aborted) throw new Error("REQUEST_CANCELLED");
        this.event(
          "observation_result",
          { elapsed_ms: performance.now() - started },
          v
        );
        if (v.generation !== generation || v.self.lifecycle !== "alive")
          throw new Error("WORLD_OR_CHARACTER_CHANGED");
        delete this.progress.observation_error;
        return v;
      } catch (error) {
        const reason = this.o.signal.aborted
          ? "REQUEST_CANCELLED"
          : timeout.aborted
            ? "OBSERVATION_TIMEOUT"
            : observationFailureReason(error);
        this.progress.observation_error = reason;
        this.progress.observation_failures =
          (this.progress.observation_failures ?? 0) + 1;
        this.event("observation_failed", {
          reason,
          elapsed_ms: performance.now() - started,
        });
        if (
          !OBSERVATION_TRANSIENTS.has(reason) ||
          attempt >= 3 ||
          performance.now() - recoveryStart >= 15000 ||
          Date.now() >= this.o.expiresAt
        )
          throw new Error(reason, { cause: error });
        this.progress.observation_retries =
          (this.progress.observation_retries ?? 0) + 1;
        this.event("observation_retry", { reason, details: { attempt } });
        this.o.report("reobserving");
        await wait(
          Math.min(100 * attempt, Math.max(0, this.o.expiresAt - Date.now())),
          this.o.signal
        );
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
  }
  /** Accept a validated observation; completes a pending engagement outcome. */
  observed(v: AgentObservation) {
    this.latest = v;
    if (!this.pending) return;
    const now = this.o.combatMeasures(v),
      { outcome, baseline } = this.pending;
    for (const key of Object.keys(baseline) as M[])
      (outcome as Record<M, number>)[key] = Math.max(
        0,
        now[key] - baseline[key]
      );
    this.progress.recent_combat = [
      ...(this.progress.recent_combat ?? []),
      outcome,
    ].slice(-8);
    this.pending = undefined;
  }
  finish(state: ControlResult["state"], reason: string): ControlResult {
    if (state === "needs_plan") {
      this.event("escalation", { reason });
      const latest = this.latest;
      this.progress.escalation = {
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
                ...this.o.escalationContext(latest),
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
      this.o.report("escalated");
    }
    return {
      state,
      reason,
      actions: this.actions,
      decisions: this.decisions,
      inputTokens: this.inputTokens,
      elapsedMs: performance.now() - this.start,
    };
  }
  /** The loop ran out of time or actions, or was cancelled. */
  ended(): ControlResult {
    return this.o.signal.aborted
      ? this.finish("cancelled", "CANCELLED")
      : this.finish("limit", "CONTROL_LIMIT");
  }
  /** The loop stopped on an error; an unknown receipt always escalates. */
  failed(e: unknown): ControlResult {
    return this.finish(
      this.unknown
        ? "needs_plan"
        : this.o.signal.aborted
          ? "cancelled"
          : e instanceof Error &&
              ["ACTION_LIMIT", "CONTROL_LIMIT", "MODEL_CALL_LIMIT"].includes(
                e.message
              )
            ? "limit"
            : "needs_plan",
      this.unknown
        ? "RESULT_UNKNOWN"
        : e instanceof Error
          ? e.message
          : "CONTROLLER_UNAVAILABLE"
    );
  }
  visibilityFailure(reason: string) {
    const retry = (this.progress.combat_recovery ??= {
      attempts: 0,
      started_at: Date.now(),
      deadline: Date.now() + 5000,
      reason,
    });
    retry.reason = reason;
    retry.attempts++;
    this.progress.visibility_failures =
      (this.progress.visibility_failures ?? 0) + 1;
    this.o.report("reacquiring");
  }
  visibilityExpired(): boolean {
    const retry = this.progress.combat_recovery;
    return !!retry && (retry.attempts >= 12 || Date.now() >= retry.deadline);
  }
  /** The option's input, guarding its chosen item against inventory changes. */
  inputFor(
    option: { input?: AgentInput; item?: ObservedItem },
    v: AgentObservation
  ): AgentInput {
    const input = { ...option.input! };
    if (option.item) {
      this.progress.selected_item = option.item.type;
      input.guard = {
        generation: v.generation,
        agent_id: v.self.agent_id!,
        tick: v.tick,
        max_age_ticks: 40,
        item: {
          slot: option.item.slot,
          fingerprint: option.item.fingerprint!,
        },
      };
    }
    return input;
  }
  /** Send one guarded action and account for its receipt. Returns whether it
   * completed; throws after repeated failures or an unknown result. */
  async act(input: AgentInput, v: AgentObservation): Promise<boolean> {
    const o = this.o,
      progress = this.progress;
    if (o.signal.aborted || Date.now() >= o.expiresAt) return false;
    if (this.actions >= o.maxActions) throw new Error("ACTION_LIMIT");
    const id = randomUUID();
    const followup = this.shieldWindow.consume(v);
    const started = performance.now();
    if (followup) this.shieldMetrics.dispatched++;
    this.actions++;
    this.unknown = true;
    this.event(
      "action_dispatched",
      {
        action_id: id,
        details: {
          kind: input.behavior?.kind ?? input.action,
          target_id: input.entity_id,
          shield_followup: !!followup,
          ...(followup ? { source_action_id: followup.source_action_id } : {}),
        },
      },
      v
    );
    let result;
    try {
      result = await this.transport.act({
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
    } catch (error) {
      this.event(
        "action_result_unknown",
        {
          action_id: id,
          reason: "RESULT_UNKNOWN",
          elapsed_ms: performance.now() - started,
        },
        v
      );
      throw error;
    }
    if (
      result.action?.action_id !== id ||
      ["running", "queued"].includes(result.action.state)
    ) {
      this.event(
        "action_result_unknown",
        {
          action_id: id,
          reason: "RESULT_UNKNOWN",
          elapsed_ms: performance.now() - started,
        },
        v
      );
      throw new Error("RESULT_UNKNOWN");
    }
    this.unknown = false;
    this.event(
      "action_result",
      {
        action_id: id,
        elapsed_ms: performance.now() - started,
        ...(result.action.reason ? { reason: result.action.reason } : {}),
        details: {
          state: result.action.state,
          elapsed_ticks: result.action.elapsed_ticks,
          started_tick:
            typeof result.action.evidence["started_tick"] === "number"
              ? result.action.evidence["started_tick"]
              : undefined,
          completed_tick:
            typeof result.action.evidence["completed_tick"] === "number"
              ? result.action.evidence["completed_tick"]
              : undefined,
          kind: input.behavior?.kind ?? input.action,
          outcome:
            typeof result.action.evidence["outcome"] === "string"
              ? result.action.evidence["outcome"]
              : undefined,
        },
      },
      v
    );
    if (followup) this.shieldMetrics.results++;
    if (
      input.behavior?.kind === "engage" &&
      Number(result.action.evidence["shield_raised_ticks"] ?? 0) > 0
    ) {
      this.shieldMetrics.native_shield_started++;
      if (result.action.state === "completed")
        this.shieldMetrics.native_shield_completed++;
    }
    if (input.behavior?.kind === "brace") {
      // A dispatch is not proof the native hold began: require a measured tick.
      if (Number(result.action.evidence["shield_hold_ticks"] ?? 0) > 0)
        this.shieldMetrics.started++;
      if (result.action.state === "completed") this.shieldMetrics.completed++;
    }
    progress.last_action = result.action;
    if (followup && input.action === "behavior") {
      progress.shield_followups = (progress.shield_followups ?? 0) + 1;
      progress.last_shield_followup = {
        source_action_id: followup.source_action_id,
        action_id: id,
        kind: input.behavior?.kind ?? input.action,
        ...(input.behavior?.style ? { style: input.behavior.style } : {}),
        state: result.action.state,
        outcome: result.action.evidence["outcome"],
      };
    }
    if (this.shieldWindow.capture(input, v, result.action)) {
      this.shieldMetrics.gaps++;
      this.event("shield_gap_observed", { action_id: id }, v);
      progress.shield_followup_opportunities =
        (progress.shield_followup_opportunities ?? 0) + 1;
    }
    if (input.action === "behavior") {
      progress.last_behavior = result.action;
      const e = result.action.evidence;
      progress.strikes = (progress.strikes ?? 0) + Number(e["strikes"] ?? 0);
      progress.observed_target_damage =
        (progress.observed_target_damage ?? 0) +
        Number(e["observed_target_damage"] ?? 0);
      progress.shots_released =
        (progress.shots_released ?? 0) + Number(e["shots_released"] ?? 0);
      progress.combat_reacquisitions =
        (progress.combat_reacquisitions ?? 0) +
        Number(e["visibility_reacquisitions"] ?? 0);
      progress.threat_triggers =
        (progress.threat_triggers ?? 0) + Number(e["threat_triggers"] ?? 0);
      const defensiveSteps = Number(e["defensive_steps"] ?? 0);
      progress.defensive_steps =
        (progress.defensive_steps ?? 0) + defensiveSteps;
      if (e["defensive_blocked"] === true)
        progress.defensive_blocks = (progress.defensive_blocks ?? 0) + 1;
      if (input.behavior?.kind === "engage") {
        const baseline = o.combatMeasures(v);
        this.pending = {
          baseline,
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
            ...(Object.fromEntries(
              Object.keys(baseline).map((key) => [key, 0])
            ) as Record<M, number>),
          } as CombatOutcome<M>,
        };
      }
      if (
        input.behavior?.kind === "regroup" &&
        Number(e["distance_moved"] ?? 0) > 0.1
      )
        progress.regroups = (progress.regroups ?? 0) + 1;
      if (e["outcome"] === "bow_interrupted_by_melee")
        progress.bow_interruptions = (progress.bow_interruptions ?? 0) + 1;
      if (e["escape_completed"] === true)
        progress.escapes = (progress.escapes ?? 0) + 1;
      if (e["outcome"] === "consumed")
        progress.recoveries = (progress.recoveries ?? 0) + 1;
    }
    if (result.action.state !== "completed") {
      if (o.visibilityReasons.includes(result.action.reason ?? "")) {
        this.visibilityFailure(result.action.reason!);
        return false;
      }
      if (++this.failures >= 3)
        throw new Error(result.action.reason ?? "REPEATED_ACTION_FAILURE");
      return false;
    }
    if (input.action === "behavior") {
      if (behaviorProgressed(input.behavior?.kind, result.action.evidence)) {
        this.failures = 0;
        delete progress.combat_recovery;
        delete progress.landing_recovery;
      } else if (++this.failures >= 3) throw new Error("NO_BEHAVIOR_PROGRESS");
    }
    if (input.action === "move" && result.position && v.self.position) {
      const d = Math.hypot(
        result.position.x - v.self.position.x,
        result.position.z - v.self.position.z
      );
      this.stagnant = d < 0.05 ? this.stagnant + 1 : 0;
      if (this.stagnant >= 3) throw new Error("NO_MOVEMENT_PROGRESS");
    }
    return true;
  }
  /** One batched Jev decision. questions holds an "activity" choice and one
   * question per activity; resolve maps the batch to an option and throws
   * REASSESS_REQUESTED or INVALID_DECISION. Faults and reassessment retry
   * with a fresh observation within bounded windows; anything else throws. */
  async decide<T>(
    state: unknown,
    questions: Record<string, ChoiceQuestion>,
    resolve: (batch: DecisionBatch) => T,
    context?: DecisionContext
  ): Promise<Decided<T>> {
    const o = this.o,
      progress = this.progress;
    this.decisionId = randomUUID();
    const asked = performance.now();
    this.event("decision_started", {
      details: { questions: Object.keys(questions).length },
    });
    try {
      const batch = await o.evaluate(state, questions, o.signal, context);
      progress.decision_latency_ms = performance.now() - asked;
      this.event("decision_result", {
        elapsed_ms: progress.decision_latency_ms,
        details: {
          input_tokens: batch.inputTokens,
          activity: batch.answers["activity"]?.choice,
          model: batch.model,
          phase: progress.phase,
        },
      });
      this.decisions++;
      this.inputTokens += batch.inputTokens;
      progress.questions += Object.keys(questions).length;
      const activity = batch.answers["activity"];
      if (activity)
        progress.decision = {
          activity,
          ...(batch.answers[activity.choice]
            ? { action: batch.answers[activity.choice]! }
            : {}),
        };
      progress.decision_source = "jev";
      if (progress.reassessment && Date.now() >= progress.reassessment.deadline)
        return { done: this.finish("needs_plan", "REASSESSMENT_EXHAUSTED") };
      const selected = resolve(batch);
      delete progress.reassessment;
      delete progress.decision_error;
      this.decisionFailures = 0;
      return { selected };
    } catch (e) {
      if (o.signal.aborted) {
        this.event("decision_cancelled", {
          reason: "REQUEST_CANCELLED",
          elapsed_ms: performance.now() - asked,
        });
        return { aborted: true };
      }
      const reason = e instanceof Error ? e.message : "JEV_UNAVAILABLE";
      this.event("decision_failed", {
        reason: observationFailureReason(reason),
        elapsed_ms: performance.now() - asked,
      });
      if (reason === "REASSESS_REQUESTED") {
        delete progress.decision_error;
        this.decisionFailures = 0;
        const retry = (progress.reassessment ??= {
          attempts: 0,
          started_at: Date.now(),
          deadline: Date.now() + 2500,
        });
        retry.attempts++;
        progress.reassessments = (progress.reassessments ?? 0) + 1;
        o.report("reassessing");
        if (retry.attempts >= 3 || Date.now() >= retry.deadline)
          return { done: this.finish("needs_plan", "REASSESSMENT_EXHAUSTED") };
        await wait(
          Math.min(
            150 * retry.attempts,
            Math.max(0, retry.deadline - Date.now()),
            Math.max(0, o.expiresAt - Date.now())
          ),
          o.signal
        );
        return { retry: true };
      }
      if (!DECISION_FAULTS.includes(reason)) throw e;
      progress.decision_error = reason;
      progress.decision_failures = (progress.decision_failures ?? 0) + 1;
      o.report("waiting_for_jev");
      if (++this.decisionFailures >= 3) throw e;
      await wait(
        Math.min(
          250 * this.decisionFailures,
          Math.max(0, o.expiresAt - Date.now())
        ),
        o.signal
      );
      // Reobserve and ask Jev again. Never execute an unchosen branch.
      return { retry: true };
    }
  }
}
