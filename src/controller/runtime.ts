import type {
  AgentInput,
  AgentObservation,
  ActionGuard,
} from "../agent/protocol.js";
import type { DecisionContext } from "./decision-scheduler.js";
import type { DecisionProvider } from "./jev.js";

export interface ModelBudget {
  model_calls: number;
  model_attempts: number;
  limits: { max_model_calls: number };
  reason: string;
}

/** One budget per actor, retained across sessions. Providers without a scheduler
 * dispatch at invocation. Jev signals dispatch only after local admission. */
export function budgetedProvider(
  provider: DecisionProvider,
  agentId: string,
  budget: ModelBudget
): DecisionProvider {
  const check = () => {
    if (budget.model_calls >= budget.limits.max_model_calls) {
      budget.reason = "MODEL_CALL_LIMIT";
      throw new Error(budget.reason);
    }
  };
  const context = (request?: DecisionContext) => {
    check();
    budget.model_attempts++;
    const onDispatch = () => {
      check();
      budget.model_calls++;
      request?.onDispatch?.();
    };
    if (!provider.reportsDispatch) onDispatch();
    return { ...request, agentId, onDispatch };
  };
  return {
    choose: async (state, choices, signal, request) =>
      provider.choose(state, choices, signal, context(request)),
    ...(provider.evaluate
      ? {
          evaluate: async (state, questions, signal, request) =>
            provider.evaluate!(state, questions, signal, context(request)),
        }
      : {}),
  };
}

export const observationWindowMs = 1500;

/** A new observation can resolve a transient delay, never a missing receipt
 * or invalid deployment. Keep this distinction across persistent restarts. */
export function requiresIntervention(reason: string) {
  return [
    "RESULT_UNKNOWN",
    "ACTION_PENDING",
    "JEV_AUTH_ERROR",
    "JEV_REQUEST_REJECTED",
    "DECISION_INPUT_TOO_LARGE",
    "INVALID_QUESTIONS",
    "JEV_INVALID_RESPONSE",
    "JEV_INVALID_DECISION",
    "BATCH_PROVIDER_UNAVAILABLE",
  ].includes(reason);
}

/** Shared cancellation/deadline ownership. Cleanup and receipt reconciliation
 * may outlive the window, but no new action can start after it closes. */
export class ControlWindow {
  readonly started = Date.now();
  readonly expiresAt: number;
  private readonly abort = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly stop = () => this.abort.abort();
  constructor(
    duration: number,
    private readonly parent?: AbortSignal
  ) {
    this.expiresAt = this.started + duration;
    this.timer = setTimeout(this.stop, duration);
    parent?.addEventListener("abort", this.stop, { once: true });
    if (parent?.aborted) this.stop();
  }
  get signal() {
    return this.abort.signal;
  }
  get closed() {
    return this.signal.aborted || Date.now() >= this.expiresAt;
  }
  close() {
    clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.stop);
  }
}

/** Managed controllers share the same native preconditions. Player clients
 * have no access to these fields or this transport. */
export function guardedAction(
  input: AgentInput,
  view: AgentObservation,
  requestId: string,
  waitMs: number,
  blocks?: ActionGuard["blocks"]
): AgentInput {
  return {
    ...input,
    request_id: requestId,
    wait_ms: waitMs,
    guard: {
      generation: view.generation,
      agent_id: view.self.agent_id!,
      tick: view.tick,
      max_age_ticks: 40,
      ...(input.action === "move" ? { safe_move: true } : {}),
      ...(blocks ? { blocks } : {}),
      ...input.guard,
    },
  };
}
