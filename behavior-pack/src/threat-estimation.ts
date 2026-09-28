import type { Point } from "./agent-protocol.js";
const finite = (p: Point) => [p.x, p.y, p.z].every(Number.isFinite);
/** Short linear prediction in ticks; not an attack timer or a ballistic guarantee. */
export function projectileContact(
  position: Point,
  velocity: Point,
  feet: Point,
  actorVelocity: Point
): number | undefined {
  if (
    ![position, velocity, feet, actorVelocity].every(finite) ||
    Math.hypot(velocity.x, velocity.y, velocity.z) < 0.05
  )
    return;
  let enter = 0,
    exit = 12;
  const min = { x: feet.x - 0.45, y: feet.y - 0.15, z: feet.z - 0.45 };
  const max = { x: feet.x + 0.45, y: feet.y + 1.95, z: feet.z + 0.45 };
  for (const axis of ["x", "y", "z"] as const) {
    const speed = velocity[axis] - actorVelocity[axis];
    if (Math.abs(speed) < 1e-6) {
      if (position[axis] < min[axis] || position[axis] > max[axis]) return;
    } else {
      const a = (min[axis] - position[axis]) / speed,
        b = (max[axis] - position[axis]) / speed;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
      if (enter > exit) return;
    }
  }
  if (exit <= 0) return;
  return enter;
}
/** Confirmed melee aggressors only. Reach is conservative and approximate. */
export function meleeContact(
  position: Point,
  velocity: Point,
  facing: Point,
  feet: Point,
  actorVelocity: Point
): number | undefined {
  if (![position, velocity, facing, feet, actorVelocity].every(finite)) return;
  const dx = feet.x - position.x,
    dz = feet.z - position.z,
    d = Math.hypot(dx, dz);
  if (d < 0.05 || d > 6 || Math.abs(feet.y - position.y) > 1.5) return;
  const heading = Math.hypot(facing.x, facing.z);
  if (heading < 0.01 || (dx * facing.x + dz * facing.z) / (d * heading) < 0.7)
    return;
  if (d <= 3) return 0;
  const closing =
    ((velocity.x - actorVelocity.x) * dx +
      (velocity.z - actorVelocity.z) * dz) /
    d;
  if (closing <= 0.01) return;
  const ticks = (d - 3) / closing;
  return ticks <= 16 ? ticks : undefined;
}
