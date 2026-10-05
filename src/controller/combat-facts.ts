import type { AgentObservation, ObservedItem } from "../agent/protocol.js";

/** Eligibility, not a ranking: apples are delayed recovery, not instant healing. */
export function usefulRecovery(item: ObservedItem, view: AgentObservation) {
  const health = view.self.health ?? 20;
  if (item.capability === "healing") return health < 16;
  if (item.capability === "food") return (view.hunger ?? 20) < 16;
  return (
    item.capability === "regeneration" &&
    health < 16 &&
    !view.effects?.some(
      (e) => e.id.replace("minecraft:", "") === "regeneration" && e.duration > 0
    )
  );
}

export const recoveryTiming = (item: ObservedItem) =>
  item.capability === "regeneration"
    ? "Golden apple: consume first, then gain absorption and gradual regeneration; not an instant health potion. Avoid eating another while regeneration is active."
    : item.capability === "food"
      ? "Ordinary food restores hunger, not immediate combat health."
      : "Healing takes effect after verified consumption.";

/** Facts computed from witnessed state; neither reach nor a lane estimate grants a strike. */
export function combatFacts(
  view: AgentObservation,
  target: AgentObservation["visible"][number],
  clearLane: boolean
) {
  const self = view.self.position!;
  const distance = Math.hypot(
    target.position.x - self.x,
    target.position.y - self.y,
    target.position.z - self.z
  );
  const dx = target.position.x - self.x,
    dz = target.position.z - self.z,
    horizontal = Math.hypot(dx, dz);
  return {
    melee_requires_approach: distance > 2.6,
    approach_distance: Math.max(0, distance - 2.6),
    approach_band:
      distance <= 2.6 ? "in_reach" : distance <= 6 ? "near" : "far",
    target_motion: !target.velocity
      ? "unknown"
      : horizontal < 0.01
        ? "at_same_horizontal_position"
        : (target.velocity.x * dx + target.velocity.z * dz) / horizontal < -0.03
          ? "closing"
          : (target.velocity.x * dx + target.velocity.z * dz) / horizontal >
              0.03
            ? "moving_away"
            : "little_radial_motion",
    bow_charge_ticks: 20,
    clear_firing_lane_estimate: clearLane,
    target_health_known: target.health !== undefined,
  };
}

/** Choose only a witnessed source for a stationary, non-attacking defense. */
export function shieldThreat(view: AgentObservation) {
  if (!view.inventory.shield_equipped) return undefined;
  const assignment = view.protection ?? view.hunt;
  const events = assignment?.events ?? [];
  return view.visible
    .filter(
      (target) =>
        assignment?.incoming?.threats.some(
          (t) =>
            t.source_id === target.entity_id &&
            t.threatened_actor === "guardian" &&
            t.urgency === "high" &&
            t.expires_tick >= view.tick
        ) ||
        events.some(
          (e) =>
            e.attacker_id === target.entity_id &&
            e.victim_id === view.self.entity_id &&
            e.damage > 0 &&
            e.expires_at > Date.now() &&
            view.tick >= e.tick &&
            view.tick - e.tick <= 40
        )
    )
    .sort((a, b) => a.distance - b.distance)[0];
}

export const shieldDescription =
  "Face the witnessed threat and hold an equipped offhand shield for at most one second, without attacking or pursuing. Native Bedrock blocking may knock a melee attacker back and create space; neither blocking nor knockback is guaranteed. Reassess after observed separation. This protects only yourself and consumes time while the ward or quarry can move.";
