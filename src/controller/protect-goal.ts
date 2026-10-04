import { randomUUID } from "node:crypto";
import type { ProtectionView } from "../agent/protocol.js";
import type { ControlResult } from "./controller.js";
import type { GoalKind, GoalRun } from "./goal-kind.js";
import {
  freshRecovery,
  prepareCombatant,
  restockWanted,
  runSessions,
} from "./persistent.js";
import {
  ProtectController,
  type ProtectProgress,
} from "./protect-controller.js";
import type { ProtectGoal } from "./protect-policy.js";

/** Jev-directed escort and retaliation for one player. */
export const protectGoal: GoalKind<ProtectGoal> = {
  defaultDecision: "jev",
  decisions: ["jev"],
  batch: true,
  persistent: (goal) => goal.persistent,
  validate: (_goal, behavior) =>
    behavior.threat_response !== "ignore"
      ? "PROTECT_REQUIRES_RETALIATION_POLICY"
      : undefined,
  run: runProtect,
  release: (status, agents) => agents.protection(status.agent_id, null),
  escalated(status) {
    const progress = (status.protection ??= {
      phase: "escalated",
      observed_damage: 0,
      questions: 0,
    });
    progress.escalation ??= {
      reason: status.reason,
      created_at: Date.now(),
      required_action: "inspect_and_replan",
    };
    progress.coverage = "impaired";
    progress.phase = status.phase = "escalated";
  },
};
/** One protect session; persistent goals loop sessions, recovering from
 * escalations by rejoining, respawning and resupplying until the limit. */
function runProtect(goal: ProtectGoal, run: GoalRun): Promise<ControlResult> {
  const { status, base } = run;
  const progress = (status.protection ??= {
    phase: "starting",
    observed_damage: 0,
    questions: 0,
  });
  return runSessions(run, {
    persistent: goal.persistent,
    unavailable: "PROTECTION_UNAVAILABLE",
    settling: "REJOIN_PENDING",
    session: async (total) => {
      if (goal.persistent)
        await prepareCombatant(
          run,
          (progress.guardian ??= freshRecovery()),
          goal.resupply
        );
      const registration = await registerProtection(goal, run, progress);
      try {
        return await new ProtectController(run.transport).run(
          goal,
          registration,
          {
            signal: run.signal,
            maxActions:
              status.limits.max_actions - base.actions - total.actions,
            expiresAt: status.expires_at,
            generation: status.generation,
            progress,
            ...(goal.persistent && goal.resupply
              ? { resupplyWanted: (v) => restockWanted(progress.guardian, v) }
              : {}),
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
          }
        );
      } finally {
        await run.agents.protection(status.agent_id, null);
      }
    },
    recovering: (result) => {
      const guardian = (progress.guardian ??= freshRecovery());
      guardian.recoveries++;
      guardian.last_reason = result.reason;
      guardian.last_at = Date.now();
      delete progress.escalation;
      status.phase = progress.phase = "recovering";
      progress.coverage = "impaired";
    },
  });
}
async function registerProtection(
  goal: ProtectGoal,
  run: GoalRun,
  progress: ProtectProgress
): Promise<ProtectionView> {
  const registered = await run.agents.protection(run.status.agent_id, {
    registration: randomUUID(),
    // A persistent ward is found by name: its entity ID changes on relog.
    ...(goal.persistent && goal.player
      ? { player: goal.player }
      : progress.player_entity_id
        ? { player_entity_id: progress.player_entity_id }
        : goal.player_entity_id
          ? { player_entity_id: goal.player_entity_id }
          : { player: goal.player! }),
    max_chase_distance: goal.max_chase_distance,
    aggression_ttl_ms: goal.aggression_ttl_ms,
    allow_player_retaliation: goal.allow_player_retaliation,
    expires_at: run.status.expires_at,
    ...(goal.engage_hostiles
      ? { engage_hostiles: true, hostile_radius: goal.hostile_radius }
      : {}),
    ...(goal.persistent ? { rejoin: true } : {}),
    navigation_recovery:
      goal.navigation?.recovery ??
      (goal.persistent ? "walk_then_teleport" : "never"),
  });
  if (!registered.success)
    throw new Error(registered.message ?? "PROTECTION_UNAVAILABLE");
  const registration = registered.data as ProtectionView;
  progress.player_entity_id = registration.player_entity_id;
  progress.player_name = registration.player_name;
  return registration;
}
