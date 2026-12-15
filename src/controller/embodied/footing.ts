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

// A thin panel can return hits on its end and broad face. Only disregard
// the end when the same door is seen edge-on with room for a 0.6-wide body
// and the center ray actually goes through to visible support.
export function passageTurn(view: Frame["view"]) {
  const hit = view.crosshair;
  if (
    !hit ||
    hit.face !== "Up" ||
    hit.step_height === undefined ||
    Math.abs(hit.step_height) > 0.1
  )
    return;
  return view.blocks.find(
    (b) =>
      b.block.endsWith("_door") &&
      b.distance < 2.5 &&
      b.distance < hit.distance &&
      Math.abs(b.yaw) < 25 &&
      (b.panel_clearance ?? 0) >= 0.3 &&
      Math.abs(b.panel_turn ?? 90) <= 15
  )?.panel_turn;
}

export function levelStep({ view }: Frame) {
  return view.level_walk_ahead === true;
}

export function clearStep({ view }: Frame, following = false) {
  const aimed = view.crosshair_entity;
  if (
    !view.on_ground ||
    (aimed &&
      aimed.type !== "item" &&
      !(
        following &&
        aimed.type === "player" &&
        !aimed.in_reach &&
        aimed.distance >= 3
      ))
  )
    return false;

  if (
    view.crosshair &&
    view.crosshair.distance < 2.5 &&
    /_door$|fence_gate$/.test(view.crosshair.block)
  )
    return false;
  const passage = passageTurn(view);
  let supported = false;
  for (const b of view.blocks) {
    if (b.distance < 4 && hazard.test(b.block)) return false;
    const yaw = Math.abs(b.yaw);
    if (b.face !== "Up") {
      if (b.distance >= 2 || yaw >= 20) continue;
      if (
        passage !== undefined &&
        Math.abs(passage) < 1 &&
        b.block.endsWith("_door") &&
        Math.abs(b.panel_turn ?? 90) < 1 &&
        b.panel_clearance !== undefined &&
        b.panel_clearance >= 0.3 &&
        b.distance < view.crosshair!.distance
      )
        continue;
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
