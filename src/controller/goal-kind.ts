import type { AgentService } from "../agent/service.js";
import type { Behavior, BehaviorProgress } from "./behavior.js";
import type { ControlResult, ControlTransport } from "./controller.js";
import type { GoalStatus } from "./goals.js";
import type { DecisionProvider } from "./jev.js";
import type { PolicyState } from "./policy.js";

export type DecisionMode = "auto" | "rules" | "jev";
/** One launch of a goal, as its kind sees it. Runs inside the goal's own
 * controller context. */
export interface GoalRun {
  status: GoalStatus;
  signal: AbortSignal;
  transport: ControlTransport;
  /** Totals before this launch; a resumed goal continues from them. */
  base: { actions: number; decisions: number; tokens: number };
  agents: AgentService;
  provider: DecisionProvider | undefined;
  /** Reactive policy memory, kept across pause and resume. */
  progress: PolicyState;
  behaviorProgress: BehaviorProgress;
}
/** What distinguishes one goal type inside GoalService: decisions, limits,
 * validation, the run loop, and cleanup. */
export interface GoalKind<G extends { type: string }> {
  readonly defaultDecision: DecisionMode;
  readonly decisions: readonly DecisionMode[];
  /** Jev answers batched questions, which needs DecisionProvider.evaluate. */
  readonly batch: boolean;
  /** Runs until its limit: allows extended limits and revives the character
   * before starting. */
  persistent(goal: G): boolean;
  /** An error code when behavior settings cannot run this goal. */
  validate(goal: G, behavior: Behavior): string | undefined;
  run(goal: G, run: GoalRun): Promise<ControlResult>;
  /** Revoke native registrations when the goal stops. */
  readonly release?: (
    status: GoalStatus,
    agents: AgentService
  ) => Promise<unknown>;
  /** Shape a needs_plan status before it is reported. */
  escalated?(status: GoalStatus): void;
}
