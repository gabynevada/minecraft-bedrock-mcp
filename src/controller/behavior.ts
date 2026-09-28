import { z } from "zod";
import {
  candidates,
  targetDistance,
  type ControlGoal,
  type PolicyResult,
  type PolicyState,
} from "./policy.js";
import type { AgentObservation } from "../agent/protocol.js";

export const behaviorSchema = z
  .object({
    // Movement is conservatively dry-ground-only until swimming has its own policy.
    avoid_water: z.literal(true).default(true),
    allow_block_breaking: z.boolean().default(false),
    threat_response: z.enum(["ignore", "retreat"]).default("ignore"),
    threat_distance: z.number().min(3).max(16).default(6),
    threat_types: z
      .array(z.string().regex(/^[a-z_]+$/))
      .min(1)
      .max(16)
      .default(["zombie", "husk", "skeleton", "creeper"]),
  })
  .strict();
export type Behavior = z.infer<typeof behaviorSchema>;
export interface BehaviorProgress {
  retreating: boolean;
  retreat: PolicyState;
}
export function planBehavior(
  goal: ControlGoal,
  view: AgentObservation,
  progress: PolicyState,
  behavior: Behavior,
  state: BehaviorProgress
): {
  goal: ControlGoal;
  plan: PolicyResult;
  progress: PolicyState;
  phase: string;
} {
  if (goal.type !== "retreat" && behavior.threat_response === "retreat") {
    const threats = view.visible.filter((e) =>
      behavior.threat_types.includes(e.type)
    );
    const close = threats.some(
      (e) => targetDistance(view, e) < behavior.threat_distance
    );
    if (close || state.retreating) {
      state.retreating = true;
      const retreat: ControlGoal = {
        type: "retreat",
        entity_types: behavior.threat_types,
        distance: behavior.threat_distance,
      };
      const plan = candidates(retreat, view, state.retreat);
      if (!plan.complete)
        return {
          goal: retreat,
          plan,
          progress: state.retreat,
          phase: "retreat",
        };
      state.retreating = false;
      state.retreat = { harvested: false, failures: 0, searches: 0 };
    }
  }
  const plan = candidates(goal, view, progress);
  if (
    !behavior.allow_block_breaking &&
    Object.values(plan.candidates).some((c) => c.input?.action === "mine")
  )
    return {
      goal,
      progress,
      phase: goal.type,
      plan: { reason: "BLOCK_BREAKING_DISABLED", candidates: {} },
    };
  return { goal, plan, progress, phase: goal.type };
}
