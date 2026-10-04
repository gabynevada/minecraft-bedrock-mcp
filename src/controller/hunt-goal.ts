import { randomUUID } from "node:crypto";
import type { HuntView } from "../agent/protocol.js";
import type { ControlResult } from "./controller.js";
import type { GoalKind, GoalRun } from "./goal-kind.js";
import {
  HuntController,
  freshHuntProgress,
  huntComplete,
  type HuntProgress,
} from "./hunt-controller.js";
import type { HuntGoal } from "./hunt-policy.js";
import { runSessions } from "./persistent.js";

/** Jev-directed pursuit and combat against named players. */
export const huntGoal: GoalKind<HuntGoal> = {
  defaultDecision: "jev",
  decisions: ["jev"],
  batch: true,
  persistent: () => false,
  validate: (_goal, behavior) =>
    behavior.threat_response !== "ignore"
      ? "HUNT_REQUIRES_COMBAT_POLICY"
      : undefined,
  run: runHunt,
  release: (status, agents) => agents.hunt(status.agent_id, null),
  escalated(status) {
    const progress = (status.hunt ??= freshHuntProgress());
    progress.escalation ??= {
      reason: status.reason,
      created_at: Date.now(),
      required_action: "inspect_and_replan",
    };
    progress.phase = status.phase = "escalated";
  },
};
function runHunt(goal: HuntGoal, run: GoalRun): Promise<ControlResult> {
  const { status, base } = run;
  const progress = (status.hunt ??= freshHuntProgress());
  return runSessions(run, {
    persistent: false,
    unavailable: "HUNT_UNAVAILABLE",
    recovering: () => {},
    session: async (total) => {
      // Resumed after its last kill: nothing left to hunt.
      if (huntComplete(goal, progress))
        return {
          state: "completed",
          reason: goal.until === "first_kill" ? "FIRST_KILL" : "ALL_KILLED",
          actions: 0,
          decisions: 0,
          inputTokens: 0,
          elapsedMs: 0,
        };
      const registration = await registerHunt(goal, run, progress);
      try {
        return await new HuntController(run.transport).run(goal, registration, {
          signal: run.signal,
          maxActions: status.limits.max_actions - base.actions - total.actions,
          expiresAt: status.expires_at,
          generation: status.generation,
          progress,
          evaluate: async (state, questions, signal, context) => {
            if (status.model_calls >= status.limits.max_model_calls) {
              status.reason = "MODEL_CALL_LIMIT";
              throw new Error("MODEL_CALL_LIMIT");
            }
            if (!run.provider?.evaluate)
              throw new Error("BATCH_PROVIDER_UNAVAILABLE");
            status.model_calls++;
            return run.provider.evaluate(state, questions, signal, {
              ...context,
              agentId: status.agent_id,
            });
          },
          onProgress: (p) => {
            status.actions = base.actions + total.actions + p.actions;
            status.decisions = base.decisions + total.decisions + p.decisions;
            status.input_tokens =
              base.tokens + total.inputTokens + p.inputTokens;
            status.phase = p.phase;
          },
        });
      } finally {
        await run.agents.hunt(status.agent_id, null);
      }
    },
  });
}
async function registerHunt(
  goal: HuntGoal,
  run: GoalRun,
  progress: HuntProgress
): Promise<HuntView> {
  const registered = await run.agents.hunt(run.status.agent_id, {
    registration: randomUUID(),
    // A quarry killed before a pause stays out of the hunt.
    players: goal.players.filter((name) => !progress.killed.includes(name)),
    tracking: goal.tracking,
    hunting_from: run.status.created_at + goal.head_start_ms,
    respawn_grace_ms: goal.respawn_grace_ms,
    until: goal.until,
    ...(goal.arena ? { arena: goal.arena } : {}),
    allow_retaliation: goal.allow_retaliation,
    aggression_ttl_ms: goal.aggression_ttl_ms,
    expires_at: run.status.expires_at,
    announce: goal.announce,
  });
  if (!registered.success)
    throw new Error(registered.message ?? "HUNT_UNAVAILABLE");
  return registered.data as HuntView;
}
