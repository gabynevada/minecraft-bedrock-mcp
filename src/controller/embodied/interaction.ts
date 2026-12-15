import type { Plan, Skill } from "./skills.js";
import type { Frame } from "./transport.js";

// Operate only from a current sighting. Never supply an absolute target or
// use an inventory item as a substitute for an empty-hand interaction.
const door = /^minecraft:(?!iron_door$)(?:\w+_door|(?:\w+_)?fence_gate)$/;
const controls =
  /^minecraft:(?:lever|\w+_button|chest|barrel|crafting_table|furnace)$/;
const passive =
  /^(?:villager(?:_v2)?|wandering_trader|cow|sheep|pig|horse|donkey|llama|cat|wolf)$/;

export function interactionChoices(
  plan: Plan,
  { view: v, inventory: i }: Frame
): Record<string, Skill> {
  const offers: Record<string, Skill> = {};
  if ((!plan.allow_doors && !plan.allow_interact) || !v.on_ground)
    return offers;
  const entity = v.crosshair_entity;
  const empty = !i.slots.some((s) => s.slot === i.selected_slot);
  function freeHand(target: string, passage = false) {
    const slot = Array.from({ length: 9 }, (_, n) => n).find(
      (n) => !i.slots.some((s) => s.slot === n)
    );
    if (slot !== undefined)
      offers["free_hand"] = {
        passage,
        description:
          "Select an empty hotbar slot now so you can " +
          target +
          " on the next step.",
        command: { tool: "equip", args: { slot, hotbar_slot: slot } },
      };
    return offers;
  }
  if (entity) {
    if (plan.allow_interact && entity.in_reach && passive.test(entity.type)) {
      if (!empty) return freeHand("interact with the " + entity.type);
      offers["interact"] = {
        description:
          "Interact once with the visible " +
          entity.type +
          " using your empty hand if the intent calls for it.",
        command: { tool: "interact", args: { if_entity: entity.type } },
      };
    }
    return offers;
  }
  const isTarget = (b: Frame["view"]["blocks"][number]) =>
    (plan.allow_doors &&
      door.test(b.block) &&
      b.open === false &&
      Math.abs(b.panel_turn ?? 90) > 15) ||
    (plan.allow_interact && controls.test(b.block));
  const hit = v.crosshair;
  if (hit?.in_range && isTarget(hit)) {
    const passage = door.test(hit.block);
    if (!empty)
      return freeHand(
        passage
          ? "open the closed door or gate blocking the path"
          : "operate the " + hit.block,
        passage
      );
    offers[passage ? "open_door" : "interact"] = {
      passage,
      description: passage
        ? "Open the closed door or gate under the crosshair to continue through it."
        : "Operate the targeted " +
          hit.block +
          " once if required by the intent. This does not transfer items.",
      command: {
        tool: "interact",
        args: { if_block: hit.block, ...(passage ? { if_open: false } : {}) },
      },
    };
    return offers;
  }
  const target = v.blocks
    .filter((b) => b.distance <= 4 && isTarget(b) && Math.abs(b.yaw) < 40)
    .sort((a, b) => Math.abs(a.yaw) - Math.abs(b.yaw))[0];
  if (target && (Math.abs(target.yaw) > 1 || Math.abs(target.pitch) > 1))
    offers["aim_interaction"] = {
      passage: door.test(target.block),
      description:
        "Look directly at the visible " +
        target.block +
        " before interacting. Skip if the passage is already clear.",
      command: { tool: "look", args: { yaw: target.yaw, pitch: target.pitch } },
    };
  else if (
    plan.allow_doors &&
    hit?.in_range &&
    door.test(hit.block) &&
    hit.open === undefined &&
    Math.abs(hit.panel_turn ?? 90) > 15 &&
    v.pitch < 70
  ) {
    // At close range the lower half can be entirely below the view.
    offers["aim_interaction"] = {
      passage: true,
      description: "Look down to check the door state before opening it.",
      command: {
        tool: "look",
        args: { yaw: 0, pitch: Math.min(70 - v.pitch, 35) },
      },
    };
  }
  return offers;
}
