import {
  planBehavior,
  type Behavior,
  type BehaviorProgress,
} from "./behavior.js";
import { randomUUID } from "node:crypto";
import type {
  AgentInput,
  AgentObservation,
  AgentSnapshot,
  ObservationProfile,
} from "../agent/protocol.js";
import type { Decision, DecisionProvider } from "./jev.js";
import {
  candidates,
  decisionState,
  goalSchema,
  recordAction,
  type ControlGoal,
  type PolicyState,
} from "./policy.js";
export interface ControlTransport {
  observe(
    signal?: AbortSignal,
    profile?: ObservationProfile
  ): Promise<AgentObservation>;
  act(input: AgentInput, signal?: AbortSignal): Promise<AgentSnapshot>;
  /** Wait from the cursor captured before the last observation, or heartbeat. */
  waitForChange?(timeoutMs: number, signal?: AbortSignal): Promise<void>;
}
export interface ControlResult {
  state: "completed" | "needs_plan" | "cancelled" | "limit";
  reason: string;
  actions: number;
  decisions: number;
  inputTokens: number;
  elapsedMs: number;
}
/** One bounded loop per instance. Use a dedicated authenticated MCP controller. */
export class ReactiveController {
  private running = false;
  constructor(
    private readonly transport: ControlTransport,
    private readonly provider: DecisionProvider
  ) {}
  async run(
    goalInput: ControlGoal,
    options: {
      signal?: AbortSignal;
      maxActions?: number;
      maxDurationMs?: number;
      confidence?: number;
      progress?: PolicyState;
      behavior?: Behavior;
      behaviorProgress?: BehaviorProgress;
      expectedGeneration?: string;
      onProgress?: (value: {
        actions: number;
        decisions: number;
        inputTokens: number;
        phase: string;
      }) => void;
    } = {}
  ): Promise<ControlResult> {
    if (this.running) throw new Error("CONTROLLER_ALREADY_RUNNING");
    const goal = goalSchema.parse(goalInput);
    const maxActions = options.maxActions ?? 64,
      duration = options.maxDurationMs ?? 60000,
      threshold = options.confidence ?? 0.7;
    if (
      !Number.isInteger(maxActions) ||
      maxActions < 1 ||
      maxActions > 1000 ||
      !Number.isFinite(duration) ||
      duration < 100 ||
      duration > 300000 ||
      !Number.isFinite(threshold) ||
      threshold < 0 ||
      threshold > 1
    )
      throw new Error("INVALID_CONTROL_LIMITS");
    this.running = true;
    const abort = new AbortController(),
      onAbort = () => abort.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) abort.abort();
    const timer = setTimeout(onAbort, duration);
    const start = Date.now();
    let actions = 0,
      decisions = 0,
      inputTokens = 0;
    const progress: PolicyState = options.progress ?? {
      harvested: false,
      failures: 0,
      searches: 0,
    };
    const behaviorProgress = options.behaviorProgress ?? {
      retreating: false,
      retreat: { harvested: false, failures: 0, searches: 0 },
    };
    let generation: string | undefined = options.expectedGeneration;
    let identity: string | undefined;
    let pendingMutation = false;
    let decisionWaits = 0;
    const finish = (
      state: ControlResult["state"],
      reason: string
    ): ControlResult => ({
      state,
      reason,
      actions,
      decisions,
      inputTokens,
      elapsedMs: Date.now() - start,
    });
    try {
      while (actions < maxActions && !abort.signal.aborted) {
        const observedStart = performance.now();
        const observation = await this.transport.observe(
          abort.signal,
          goal.type === "farm" ? "full" : "combat"
        );
        if (
          generation &&
          (generation !== observation.generation ||
            (identity !== undefined && identity !== observation.self.agent_id))
        )
          return finish("needs_plan", "WORLD_OR_CHARACTER_CHANGED");
        generation = observation.generation;
        identity = observation.self.agent_id;
        if (!identity || !Number.isInteger(observation.tick))
          return finish("needs_plan", "INVALID_OBSERVATION");
        if (
          observation.self.action &&
          ["running", "queued"].includes(observation.self.action.state)
        )
          return finish("needs_plan", "CONTROL_BUSY");
        const selected = options.behavior
          ? planBehavior(
              goal,
              observation,
              progress,
              options.behavior,
              behaviorProgress
            )
          : {
              goal,
              plan: candidates(goal, observation, progress),
              progress,
              phase: goal.type,
            };
        const plan = selected.plan;
        options.onProgress?.({
          actions,
          decisions,
          inputTokens,
          phase: selected.phase,
        });
        if (plan.complete) return finish("completed", "GOAL_REACHED");
        if (plan.reason) return finish("needs_plan", plan.reason);
        if (abort.signal.aborted) break;
        let decision: Decision;
        try {
          decision = await this.provider.choose(
            decisionState(selected.goal, observation, selected.progress),
            Object.fromEntries(
              Object.entries(plan.candidates).map(([id, c]) => [
                id,
                c.description,
              ])
            ),
            abort.signal,
            {
              agentId: identity,
              priority: "routine",
              deadline:
                Date.now() +
                Math.max(0, 1500 - (performance.now() - observedStart)),
            }
          );
          decisionWaits = 0;
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          if (!["JEV_STALE", "JEV_SUPERSEDED", "JEV_CAPACITY"].includes(reason))
            throw error;
          if (++decisionWaits >= 3) return finish("needs_plan", reason);
          // A waiting decision cannot authorize an action. Reobserve on retry.
          continue;
        }
        decisions++;
        inputTokens += decision.inputTokens ?? 0;
        if (abort.signal.aborted) break;
        if (performance.now() - observedStart > 1500)
          return finish("needs_plan", "STALE_OBSERVATION");
        if (
          !Number.isFinite(decision.confidence) ||
          decision.confidence < threshold ||
          decision.confidence > 1
        )
          return finish("needs_plan", "LOW_CONFIDENCE");
        const candidate = plan.candidates[decision.choice];
        if (!candidate) return finish("needs_plan", "INVALID_DECISION");
        if (!candidate.input) return finish("needs_plan", "PLANNER_REQUESTED");
        const input: AgentInput = {
          ...candidate.input,
          request_id: randomUUID(),
          wait_ms: 3000,
          guard: {
            generation,
            agent_id: identity,
            tick: observation.tick,
            max_age_ticks: 40,
            ...(candidate.blocks ? { blocks: candidate.blocks } : {}),
            ...(candidate.input.action === "move" ? { safe_move: true } : {}),
          },
        };
        actions++;
        pendingMutation = true;
        const result = await this.transport.act(input, abort.signal);
        if (!result.action || result.action.action_id !== input.request_id)
          return finish("needs_plan", "RESULT_UNKNOWN");
        if (["running", "queued"].includes(result.action.state))
          return finish("needs_plan", "ACTION_PENDING");
        pendingMutation = false;
        const completed = recordAction(
          selected.progress,
          selected.goal,
          input,
          result.action
        );
        options.onProgress?.({
          actions,
          decisions,
          inputTokens,
          phase: selected.phase,
        });
        if (completed && selected.goal === goal)
          return finish("completed", "VERIFIED_PLANTING");
      }
      return options.signal?.aborted
        ? finish("cancelled", "CANCELLED")
        : finish("limit", "CONTROL_LIMIT");
    } catch {
      if (pendingMutation) return finish("needs_plan", "RESULT_UNKNOWN");
      return options.signal?.aborted
        ? finish("cancelled", "CANCELLED")
        : abort.signal.aborted
          ? finish("limit", "CONTROL_LIMIT")
          : finish("needs_plan", "CONTROLLER_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      // Stop is idempotent in effect; no action is retried after an unknown result.
      if (actions > 0)
        try {
          await this.transport.act({
            action: "stop",
            request_id: randomUUID(),
            wait_ms: 1000,
          });
        } catch {
          /* Native action duration and lease watchdog bound disconnected work. */
        }
      this.running = false;
    }
  }
}
