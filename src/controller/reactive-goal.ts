import { ReactiveController } from "./controller.js";
import type { GoalKind } from "./goal-kind.js";
import type { DecisionProvider } from "./jev.js";
import type { ControlGoal } from "./policy.js";

/** follow, farm and retreat: one-action rules, optional Jev for ambiguity. */
export const reactiveGoal: GoalKind<ControlGoal> = {
  defaultDecision: "auto",
  decisions: ["auto", "rules", "jev"],
  batch: false,
  persistent: () => false,
  validate: (goal, behavior) =>
    goal.type === "farm" && !behavior.allow_block_breaking
      ? "FARM_REQUIRES_BLOCK_BREAKING"
      : undefined,
  run(goal, run) {
    const { status, base } = run;
    const provider: DecisionProvider = {
      choose: async (state, choices, signal, context) => {
        const eligible = Object.keys(choices).filter(
          (k) => k !== "request_plan"
        );
        if (status.decision !== "jev" && eligible.length === 1)
          return { choice: eligible[0]!, confidence: 1 };
        if (status.decision === "rules" || !run.provider)
          return { choice: "request_plan", confidence: 1 };
        if (status.model_calls >= status.limits.max_model_calls) {
          status.reason = "MODEL_CALL_LIMIT";
          return { choice: "request_plan", confidence: 1 };
        }
        status.model_calls++;
        return run.provider.choose(state, choices, signal, {
          ...context,
          agentId: status.agent_id,
        });
      },
    };
    return new ReactiveController(run.transport, provider).run(goal, {
      signal: run.signal,
      maxActions: status.limits.max_actions - base.actions,
      maxDurationMs: Math.max(100, status.expires_at - Date.now()),
      expectedGeneration: status.generation,
      progress: run.progress,
      behavior: status.behavior,
      behaviorProgress: run.behaviorProgress,
      onProgress: (p) => {
        status.actions = base.actions + p.actions;
        status.decisions = base.decisions + p.decisions;
        status.input_tokens = base.tokens + p.inputTokens;
        status.phase = p.phase;
      },
    });
  },
};
