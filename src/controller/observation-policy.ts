import type { AgentObservation } from "../agent/protocol.js";

/** A cheap escort frame may renew an already running native intent. It never
 * selects a tactical action from omitted inventory, geometry or visibility. */
export function quietEscortObservation(
  v: AgentObservation,
  registration: string
): boolean {
  const p = v.protection,
    n = v.self.navigation;
  return (
    v.sampling.profile === "escort" &&
    v.self.lifecycle === "alive" &&
    v.self.health !== undefined &&
    v.self.health > 10 &&
    p?.registration === registration &&
    !p.reason &&
    !p.incomplete &&
    p.incoming?.tick === v.tick &&
    p.tracking?.state === "tracking" &&
    !p.events.some((e) => v.tick - e.tick <= 200) &&
    !p.incoming?.threats.some((t) => t.expires_tick >= v.tick) &&
    n?.registration === registration &&
    (n.expires_tick ?? 0) > v.tick &&
    ["holding", "walking", "routing", "airborne"].includes(n.state)
  );
}
