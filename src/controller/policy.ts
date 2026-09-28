import { z } from "zod";
import type {
  AgentInput,
  AgentObservation,
  AgentAction,
  Point,
  ActionGuard,
} from "../agent/protocol.js";
const position = z
  .object({ x: z.number().int(), y: z.number().int(), z: z.number().int() })
  .strict();
export const goalSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("follow"),
      entity_id: z.string().min(1),
      distance: z.number().min(2).max(8).default(3),
    })
    .strict(),
  z.object({ type: z.literal("farm"), position }).strict(),
  z
    .object({
      type: z.literal("retreat"),
      entity_types: z
        .array(z.string().regex(/^[a-z_]+$/))
        .min(1)
        .max(16)
        .default(["zombie", "husk", "skeleton", "creeper"]),
      distance: z.number().min(3).max(16).default(6),
    })
    .strict(),
]);
export type ControlGoal = z.infer<typeof goalSchema>;
export interface Candidate {
  description: string;
  input?: AgentInput;
  blocks?: ActionGuard["blocks"];
}
export interface PolicyState {
  harvested: boolean;
  failures: number;
  searches: number;
}
export interface PolicyResult {
  complete?: boolean;
  reason?: string;
  candidates: Record<string, Candidate>;
}
/** Resolve IDs and discard unrelated samples before asking a narrow decision. */
export function decisionState(
  goal: ControlGoal,
  view: AgentObservation,
  progress: PolicyState
): unknown {
  if (goal.type === "farm") {
    const crop = view.blocks.find((b) => same(b.position, goal.position));
    const support = view.blocks.find((b) =>
      same(b.position, { ...goal.position, y: goal.position.y - 1 })
    );
    return {
      goal: "Harvest the mature wheat, then replant seeds. Preserve immature crops. Inspect the goal location if the current phase lacks visible evidence.",
      phase: progress.harvested ? "replant" : "harvest",
      ...(progress.harvested
        ? {
            farmland_visible_and_in_reach:
              support?.block === "minecraft:farmland" &&
              support.distance <= 4.5,
          }
        : {
            wheat_visible: crop?.block === "minecraft:wheat",
            crop_mature: crop?.states["growth"] === 7,
            crop_in_reach: crop !== undefined && crop.distance <= 4.5,
          }),
      seeds_available: view.inventory.slots.some(
        (s) => s.type === "minecraft:wheat_seeds" && s.count > 0
      ),
      seeds_equipped: view.inventory.slots.some(
        (s) =>
          s.type === "minecraft:wheat_seeds" &&
          s.slot === view.inventory.selected_slot &&
          s.slot <= 8
      ),
      verified_progress: progress,
    };
  }
  const target =
    goal.type === "follow"
      ? view.visible.find((e) => e.entity_id === goal.entity_id)
      : view.visible
          .filter((e) => goal.entity_types.includes(e.type))
          .sort((a, b) => targetDistance(view, a) - targetDistance(view, b))[0];
  return {
    goal:
      goal.type === "follow"
        ? `Approach this guide until within ${goal.distance} blocks, then stop.`
        : `Avoid combat and back away from the visible threat until at least ${goal.distance} blocks away.`,
    target: target
      ? {
          type: target.type,
          distance: targetDistance(view, target),
          goal_distance_reached:
            goal.type === "follow"
              ? targetDistance(view, target) <= goal.distance
              : targetDistance(view, target) >= goal.distance,
          bearing: target.bearing,
        }
      : "Not visible; search is needed",
    facing_pitch: view.camera.pitch,
    safe_short_steps: view.movement,
    prior_action_failures: progress.failures,
  };
}
export function targetDistance(
  view: AgentObservation,
  target: AgentObservation["visible"][number]
): number {
  const p = view.self.position;
  return p
    ? Math.hypot(
        target.position.x - p.x,
        target.position.y - p.y,
        target.position.z - p.z
      )
    : target.distance;
}
const wrap = (n: number) => ((n + 540) % 360) - 180;
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y && a.z === b.z;
function look(p: Point): Candidate {
  return {
    description: "Look at the goal location to gather current visible evidence",
    input: {
      action: "turn",
      position: { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 },
    },
  };
}
function move(forward: number): Candidate {
  return {
    description:
      forward > 0
        ? "Take a short safe step forward"
        : "Take a short safe step backward away from the threat",
    input: { action: "move", forward, duration_ms: 250, speed: 1 },
  };
}
/** Geometry, eligibility and completion stay deterministic. Jev selects only legal candidates. */
export function candidates(
  goal: ControlGoal,
  view: AgentObservation,
  state: PolicyState
): PolicyResult {
  const choices: Record<string, Candidate> = {};
  if (state.failures >= 2)
    return { reason: "REPEATED_ACTION_FAILURE", candidates: choices };
  if (view.self.lifecycle !== "alive")
    return { reason: "CHARACTER_NOT_ALIVE", candidates: choices };
  if (goal.type === "farm") {
    const block = view.blocks.find((b) => same(b.position, goal.position));
    const supportPos = { ...goal.position, y: goal.position.y - 1 };
    if (!state.harvested) {
      if (block?.block === "minecraft:wheat") {
        if (typeof block.states["growth"] !== "number")
          return { reason: "UNKNOWN_CROP_MATURITY", candidates: choices };
        if (block.states["growth"] !== 7)
          return { reason: "CROP_NOT_MATURE", candidates: choices };
        if (block.distance > 4.5)
          return { reason: "TARGET_OUT_OF_REACH", candidates: choices };
        choices["harvest"] = {
          description: "Harvest the observed mature wheat",
          input: { action: "mine", position: goal.position, timeout_ms: 2000 },
          blocks: [
            {
              position: goal.position,
              block: block.block,
              states: block.states,
            },
          ],
        };
      } else if (!block && state.searches < 2)
        choices["inspect"] = look(goal.position);
      else
        return {
          reason: "TARGET_NOT_VISIBLE_OR_NOT_WHEAT",
          candidates: choices,
        };
    } else {
      const seeds = view.inventory.slots.find(
        (s) => s.type === "minecraft:wheat_seeds" && s.count > 0
      );
      if (!seeds) return { reason: "SEEDS_REQUIRED", candidates: choices };
      if (view.inventory.selected_slot !== seeds.slot || seeds.slot > 8)
        choices["equip"] = {
          description: "Equip available wheat seeds",
          input: { action: "equip", slot: seeds.slot, hotbar_slot: 0 },
        };
      else {
        const support = view.blocks.find((b) => same(b.position, supportPos));
        if (support?.block === "minecraft:farmland" && support.distance <= 4.5)
          choices["replant"] = {
            description: "Replant seeds on the observed farmland",
            input: {
              action: "place",
              position: supportPos,
              face: "Up",
              slot: seeds.slot,
            },
            blocks: [
              { position: goal.position, block: "minecraft:air" },
              { position: supportPos, block: support.block },
            ],
          };
        else if (state.searches < 4) choices["inspect"] = look(supportPos);
        else return { reason: "FARMLAND_NOT_VISIBLE", candidates: choices };
      }
    }
  } else {
    const target =
      goal.type === "follow"
        ? view.visible.find((e) => e.entity_id === goal.entity_id)
        : view.visible
            .filter((e) => goal.entity_types.includes(e.type))
            .sort(
              (a, b) => targetDistance(view, a) - targetDistance(view, b)
            )[0];
    if (!target) {
      // Absence from sampled vision never proves a threat is gone or a goal complete.
      if (state.searches >= 8)
        return { reason: "TARGET_NOT_VISIBLE", candidates: choices };
      choices["search"] = {
        description: "Turn to search for the target or threat",
        input: { action: "turn", yaw: wrap(view.camera.yaw + 45), pitch: 0 },
      };
    } else {
      if (
        goal.type === "follow" &&
        targetDistance(view, target) <= goal.distance
      )
        return { complete: true, candidates: choices };
      if (
        goal.type === "retreat" &&
        targetDistance(view, target) >= goal.distance
      )
        return { complete: true, candidates: choices };
      if (Math.abs(target.bearing) > 8 || Math.abs(view.camera.pitch) > 10)
        choices["face"] = {
          description: "Face the visible target before moving",
          input: {
            action: "turn",
            yaw: wrap(view.camera.yaw + target.bearing),
            pitch: 0,
          },
        };
      else if (goal.type === "follow" && view.movement.forward)
        choices["approach"] = move(1);
      else if (goal.type === "retreat" && view.movement.backward)
        choices["retreat"] = move(-1);
      else return { reason: "NO_SAFE_STEP", candidates: choices };
    }
  }
  choices["request_plan"] = {
    description: "Stop and ask the main planner for a revised goal or help",
  };
  return { candidates: choices };
}
export function recordAction(
  state: PolicyState,
  goal: ControlGoal,
  input: AgentInput,
  action: AgentAction
): boolean {
  if (action.state !== "completed") {
    state.failures++;
    return false;
  }
  if (input.action === "turn") state.searches++;
  else state.searches = 0;
  if (goal.type !== "farm") return false;
  const parse = (
    v: unknown
  ): { type?: string; states?: Record<string, unknown> } => {
    try {
      return JSON.parse(String(v)) as {
        type?: string;
        states?: Record<string, unknown>;
      };
    } catch {
      return {};
    }
  };
  const before = parse(action.evidence["before"]),
    after = parse(action.evidence["after"]);
  if (
    input.action === "mine" &&
    before.type === "minecraft:wheat" &&
    before.states?.["growth"] === 7 &&
    after.type === "minecraft:air"
  )
    state.harvested = true;
  return (
    state.harvested &&
    input.action === "place" &&
    after.type === "minecraft:wheat" &&
    after.states?.["growth"] === 0
  );
}
