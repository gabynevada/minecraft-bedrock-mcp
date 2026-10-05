import type {
  AgentAction,
  AgentInput,
  AgentObservation,
} from "../agent/protocol.js";

/** A measured gap is a brief opportunity to reconsider, never attack authority
 * or proof that blocking caused knockback. No action is queued here. */
export class ShieldFollowup {
  constructor(private readonly onDiscard?: (reason: string) => void) {}

  private discard(reason: string) {
    if (this.pending) this.onDiscard?.(reason);
    this.pending = undefined;
  }

  invalidate(reason: string) {
    this.discard(reason);
  }
  private pending:
    | {
        action_id: string;
        threat_id: string;
        generation: string;
        registration: string;
        after_tick: number;
        expires_at: number;
        expires_monotonic: number;
      }
    | undefined;

  capture(input: AgentInput, view: AgentObservation, receipt: AgentAction) {
    const gap = receipt.evidence["shield_gap"] as
      | Record<string, unknown>
      | undefined;
    const nativeGap =
      input.behavior?.kind === "engage" &&
      input.behavior.style === "melee" &&
      receipt.evidence["outcome"] === "shield_gap_reconsider" &&
      gap &&
      typeof gap["source_id"] === "string" &&
      Number.isFinite(gap["observed_tick"]) &&
      Number(gap["observed_tick"]) >= view.tick &&
      Number.isFinite(gap["separation_gain"]) &&
      Number.isFinite(gap["distance"]) &&
      Number(gap["separation_gain"]) >= 1 &&
      Number(gap["distance"]) > 3 &&
      Number(gap["shield_raised_ticks"]) > 0;
    const braceGap =
      input.behavior?.kind === "brace" &&
      receipt.evidence["outcome"] === "shield_spacing_observed" &&
      Number.isFinite(receipt.evidence["observed_separation_gain"]) &&
      Number(receipt.evidence["observed_separation_gain"]) >= 1;
    if (
      !view.protection ||
      input.action !== "behavior" ||
      (!braceGap && !nativeGap) ||
      !input.entity_id ||
      !input.behavior?.registration ||
      receipt.state !== "completed"
    )
      return false;
    this.pending = {
      action_id: receipt.action_id,
      threat_id: nativeGap ? String(gap!["source_id"]) : input.entity_id,
      generation: view.generation,
      registration: input.behavior.registration,
      after_tick: Math.max(
        nativeGap
          ? Number(gap!["observed_tick"])
          : view.tick + Math.max(1, receipt.elapsed_ticks),
        Number.isFinite(receipt.evidence["completed_tick"])
          ? Number(receipt.evidence["completed_tick"])
          : 0
      ),
      expires_at: Date.now() + 1500,
      expires_monotonic: performance.now() + 1500,
    };
    return true;
  }

  facts(view: AgentObservation) {
    const p = this.pending;
    if (!p) return undefined;
    const invalid =
      Date.now() >= p.expires_at || performance.now() >= p.expires_monotonic
        ? "expired"
        : view.generation !== p.generation
          ? "generation_changed"
          : (view.protection ?? view.hunt)?.registration !== p.registration
            ? "assignment_changed"
            : view.self.lifecycle !== "alive"
              ? "not_alive"
              : undefined;
    if (invalid) {
      this.discard(invalid);
      return undefined;
    }
    // Never evaluate the gap using the observation that started the hold.
    if (view.tick < p.after_tick) return undefined;
    const threat = view.visible.find((e) => e.entity_id === p.threat_id);
    const self = view.self.position;
    const assignment = view.protection ?? view.hunt;
    const newCloseThreat = view.visible.some(
      (e) =>
        e.entity_id !== p.threat_id &&
        self &&
        Math.hypot(
          e.position.x - self.x,
          e.position.y - self.y,
          e.position.z - self.z
        ) <= 3 &&
        (assignment?.events.some(
          (hit) =>
            hit.attacker_id === e.entity_id && hit.expires_at > Date.now()
        ) ||
          assignment?.incoming?.threats.some(
            (t) =>
              t.source_id === e.entity_id &&
              t.threatened_actor === "guardian" &&
              t.urgency === "high" &&
              t.expires_tick >= view.tick
          ))
    );
    const distance =
      threat && self
        ? Math.hypot(
            threat.position.x - self.x,
            threat.position.y - self.y,
            threat.position.z - self.z
          )
        : 0;
    if (!Number.isFinite(distance) || distance <= 3 || newCloseThreat) {
      this.discard(
        !threat
          ? "threat_not_visible"
          : newCloseThreat
            ? "new_close_threat"
            : "gap_closed"
      );
      return undefined;
    }
    return {
      source_action_id: p.action_id,
      threat_id: p.threat_id,
      current_distance: distance,
      remaining_window_ms: Math.max(
        0,
        Math.min(
          p.expires_at - Date.now(),
          p.expires_monotonic - performance.now()
        )
      ),
      observed_tick: view.tick,
    };
  }

  /** Every dispatched action consumes the opportunity, even if it fails. */
  consume(view: AgentObservation) {
    const facts = this.facts(view);
    this.pending = undefined;
    return facts;
  }
}

export type ShieldFollowupFacts = NonNullable<
  ReturnType<ShieldFollowup["facts"]>
>;

export const shieldFollowupInstructions =
  " A shield defense just ended with observed separation; use the fresh shield_followup facts to choose one useful next action now. If badly hurt, prefer supported healing when current nearby threats allow consumption. Consider a bow shot only at a permitted visible target with enough distance, a clear lane and no incoming melee pressure. If an attacker threatens the ward, prioritize the offered response to that attacker or restoring ward proximity. The gap can close during healing or bow charging. Do not repeat the shield hold merely because it was the previous action; block again if fresh danger requires it. Separation is not proof of knockback and grants no permission to attack. Never precommit a second action.";
