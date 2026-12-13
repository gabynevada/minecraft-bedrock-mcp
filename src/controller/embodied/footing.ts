import type { Frame } from "./transport.js";

// A top can support a player and still be dangerous to stand on.
const hazard =
  /lava|water|fire|magma|cactus|powder_snow|sweet_berry_bush|wither_rose/;

export function sprintFooting({ view }: Frame) {
  // The bridge requires continuous, visible, solid tops at foot level.
  const floor = view.visible_floor_ahead;
  return (
    !!floor?.length &&
    floor.every(
      (block) =>
        !hazard.test(block) &&
        !/(?:^|:|_)ice$|slime|honey_block|soul_sand/.test(block)
    )
  );
}

export function clearStep({ view }: Frame) {
  if (
    !view.on_ground ||
    (view.crosshair_entity && view.crosshair_entity.type !== "item")
  )
    return false;

  let supported = false;
  for (const b of view.blocks) {
    if (b.distance < 4 && hazard.test(b.block)) return false;
    const yaw = Math.abs(b.yaw);
    if (b.face !== "Up") {
      if (b.distance >= 2 || yaw >= 20) continue;
      // The nearest cell can show only a riser. Require a matching
      // visible low tread in line with it before stepping closer.
      if (
        b.face === "Down" ||
        view.pitch + b.pitch < 20 ||
        !view.blocks.some(
          (top) =>
            top.face === "Up" &&
            top.block === b.block &&
            top.step_height !== undefined &&
            top.step_height > 0 &&
            top.step_height <= 0.6 &&
            Math.abs(top.yaw - b.yaw) < 10 &&
            top.distance < 3.5
        )
      )
        return false;
      continue;
    }
    const rise = b.step_height;
    if (yaw >= 25 || rise === undefined || rise > 0.6 || rise < -1) continue;
    // Look down toward a lower landing before taking a step onto it.
    if (rise < -0.6 && (view.pitch < 30 || yaw >= 15)) continue;
    if (b.distance < 3.5) supported = true;
  }
  return supported;
}
