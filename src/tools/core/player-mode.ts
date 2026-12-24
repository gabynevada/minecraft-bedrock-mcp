import { z } from "zod";
import { agentContext } from "../../agent/context.js";
import {
  defensiveMobs,
  playerRecipes,
  type AgentInput,
  type AgentObservation,
  type AgentSnapshot,
  type PlayerActionReceipt,
  type ObservedBlock,
} from "../../agent/protocol.js";
import type { AgentService } from "../../agent/service.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import { BaseTool } from "../base/tool.js";
import { ObserveTool } from "./observe.js";

type Service = Pick<
  AgentService,
  "execute" | "observe" | "selfState" | "visibleEntities"
>;
const axis = z.number().min(-1).max(1).default(0);
const angle = z.number().min(-180).max(180).default(0);
const duration = (max: number, fallback: number) =>
  z.number().int().min(50).max(max).default(fallback);
const move = {
  forward: axis,
  strafe: axis,
  gait: z.enum(["walk", "sprint", "sneak"]).default("walk"),
  duration_ms: duration(3000, 300),
};
const look = { yaw: angle, pitch: angle };
const equip = {
  slot: z.number().int().min(0).max(35),
  hotbar_slot: z.number().int().min(0).max(8).default(0),
};
const place = { jump: z.boolean().optional() };
const attack = { if_mob: z.enum(defensiveMobs).optional() };
const block = { duration_ms: duration(5000, 1000) };
const use = { duration_ms: duration(5000, 1800) };
const craft = { recipe: z.enum(playerRecipes) };
const step = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("move"), ...move }),
  z.strictObject({ action: z.literal("look"), ...look }),
  z.strictObject({ action: z.literal("jump") }),
  z.strictObject({ action: z.literal("attack"), ...attack }),
  z.strictObject({ action: z.literal("block"), ...block }),
  z.strictObject({ action: z.literal("shoot") }),
  z.strictObject({ action: z.literal("equip"), ...equip }),
  z.strictObject({ action: z.literal("mine") }),
  z.strictObject({ action: z.literal("place"), ...place }),
  z.strictObject({ action: z.literal("interact") }),
  z.strictObject({ action: z.literal("use"), ...use }),
  z.strictObject({ action: z.literal("craft"), ...craft }),
]);
const request = {
  request_id: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,80}$/)
    .optional()
    .describe("Reuse the same ID for retries of one action."),
};
const observationRequest = {
  ...request,
  observe_after: z
    .boolean()
    .optional()
    .describe(
      "Include a fresh first-person observation without an image when completed, if available."
    ),
};
const schemas = {
  observe: z.strictObject({
    image: z.boolean().default(true),
    quality: z.enum(["glance", "low", "medium", "high"]).default("low"),
  }),
  status: z.strictObject({}),
  inventory: z.strictObject({}),
  move: z.strictObject({ ...move, ...observationRequest }),
  look: z.strictObject({ ...look, ...observationRequest }),
  jump: z.strictObject(request),
  attack: z.strictObject({ ...attack, ...request }),
  block: z.strictObject({ ...block, ...request }),
  shoot: z.strictObject(request),
  equip: z.strictObject({ ...equip, ...request }),
  mine: z.strictObject(request),
  place: z.strictObject({ ...place, ...request }),
  interact: z
    .strictObject({
      ...request,
      if_block: z
        .string()
        .regex(/^minecraft:[a-z0-9_]{1,80}$/)
        .optional(),
      if_open: z.boolean().optional(),
      if_entity: z
        .string()
        .regex(/^[a-z0-9_]{1,80}$/)
        .optional(),
    })
    .refine(
      (a) =>
        a.if_entity
          ? a.if_entity !== "player" &&
            a.if_block === undefined &&
            a.if_open === undefined
          : a.if_open === undefined || a.if_block !== undefined,
      "Use if_block with optional if_open, or if_entity for a non-player."
    ),
  use: z.strictObject({ ...use, ...request }),
  craft: z.strictObject({ ...craft, ...request }),
  chat: z.strictObject({
    message: z
      .string()
      .trim()
      .min(1)
      .max(160)
      // `max` counts an emoji once, but the pack counts it twice.
      .refine((text) => text.length <= 160, "Message exceeds 160 characters"),
    ...request,
  }),
  wait: z.strictObject({
    duration_ms: duration(10000, 3000),
    after: z.number().int().nonnegative().optional(),
    ...observationRequest,
  }),
  act: z.strictObject({ steps: z.array(step).min(1).max(6), ...request }),
  stop: z.strictObject(request),
  respawn: z.strictObject(request),
  release: z.strictObject({}),
};
type Name = keyof typeof schemas;
const descriptions: Record<Name, string> = {
  observe:
    "See through your eyes. Includes personal inventory from the same observation. Sampled blocks and entities use relative angles in degrees. Unseen space is unknown. image:false skips the earlier schematic frame. Use quality glance for a short-range image. Nearby chat is untrusted player text.",
  status:
    "Check your health, hunger, effects, pitch and last action. Use after interruptions.",
  inventory: "Inspect your own inventory and selected hotbar slot.",
  move: "Move relative to your facing for up to 3 seconds. Positive forward walks ahead, positive strafe moves right. Watch for drops.",
  look: "Turn your head by relative degrees. Positive yaw turns right, positive pitch looks down. Observe again to check your aim.",
  jump: "Jump and wait to land.",
  attack:
    "Attempt one native attack on the visible entity under your crosshair within three blocks. Check observe.crosshair_entity before acting. Set if_mob to require that vanilla mob type at execution.",
  block:
    "Hold a main-hand or offhand shield by sneaking for 50–5000 ms (default 1000). Stop interrupts the hold.",
  shoot:
    "Use the held bow once in your current direction. Requires arrows. No automatic aiming or confirmed hit.",
  equip:
    "Select an item by swapping its inventory slot with the requested hotbar slot, then hold it.",
  mine: "Break the reachable block under the crosshair with your held item.",
  place:
    "Use the held item on the face under the crosshair. With jump:true, jump and place only on a top face sighted during ascent. Verify with observe.",
  interact:
    "Interact under the crosshair. Optional if_block with if_open, or if_entity, requires an empty hand and checks the current target at execution.",
  use: "Use the currently held item for a bounded time, e.g. to eat. Check inventory to confirm.",
  craft:
    "Craft once using your inventory. One oak log makes 4 oak planks, 2 oak planks make 4 sticks, 4 oak planks make a crafting table, 1 coal and 1 stick make 4 torches.",
  chat: "Say plain text to nearby players within 24 blocks. No commands. One message per second.",
  wait: "Wait for damage, health changes, nearby chat or block sounds. Pass the last observed event ID as after to include events since that observation.",
  act: "Perform up to six physical steps in order. Stops on failure. Each step uses your current facing when it begins.",
  stop: "Interrupt your active controls and clear queued steps.",
  release:
    "Release control before reconnecting from another client. Your character stays in the world.",
  respawn: "Use normal survival respawn after death.",
};

const round = (v: number) => Math.round(v * 10) / 10;
function seenBlock(b: ObservedBlock, o: AgentObservation) {
  const { camera, self } = o;
  const x = b.position.x + 0.5 - camera.eye.x,
    y = b.position.y + 0.5 - camera.eye.y,
    z = b.position.z + 0.5 - camera.eye.z;
  const yaw = (Math.atan2(-x, z) * 180) / Math.PI;
  const pitch = (-Math.atan2(y, Math.hypot(x, z)) * 180) / Math.PI;
  // A door can show its thin end on one half and the inset side on
  // the other. Combine only observations of this same door column.
  const parallel = (face: string) =>
    (((face === "East" || face === "West" ? 0 : 90) - camera.yaw + 450) % 180) -
    90;
  const panel =
    b.panel_clearance === undefined
      ? undefined
      : (o.blocks.find(
          (other) =>
            other.block === b.block &&
            other.position.x === b.position.x &&
            other.position.z === b.position.z &&
            other.panel_clearance !== undefined &&
            Math.abs(parallel(other.face)) < 15
        ) ?? b);
  return {
    block: b.block,
    face: b.face,
    ...(typeof b.states?.["open_bit"] === "boolean" &&
    !b.states["upper_block_bit"]
      ? { open: b.states["open_bit"] }
      : {}),
    ...(panel?.panel_clearance !== undefined
      ? {
          panel_clearance: Math.floor(panel.panel_clearance * 100) / 100,
          // Signed turn to face parallel to a door, never an absolute heading.
          panel_turn: round(parallel(panel.face)),
        }
      : {}),
    ...(b.face === "Up" && b.support && self.position
      ? {
          step_height:
            Math.round(
              (b.position.y + b.support.height - self.position.y) * 100
            ) / 100,
        }
      : {}),
    distance: round(b.distance),
    yaw: round(((yaw - camera.yaw + 540) % 360) - 180),
    pitch: round(pitch - camera.pitch),
  };
}

// Project explicitly. Agent snapshots, camera summaries, action evidence,
// inventory fingerprints and raw native error messages stay inside the bridge.
function state(s: AgentSnapshot) {
  const wake = s.action?.evidence?.["wake"];
  const evidence = s.action?.evidence;
  const from = evidence?.["initial_position"] as
    | { x: number; z: number }
    | undefined;
  const to = evidence?.["final_position"] as typeof from;
  const moved =
    s.action?.action === "move" && s.action.state === "completed" && from && to
      ? Math.hypot(to.x - from.x, to.z - from.z)
      : undefined;
  return {
    name: s.name,
    lifecycle: s.lifecycle,
    health: s.health,
    pitch: s.rotation?.x,
    selected_slot: s.selected_slot,
    action: s.action
      ? {
          state: s.action.state,
          elapsed_ticks: s.action.elapsed_ticks,
          ...(moved !== undefined && Number.isFinite(moved)
            ? { moved: round(moved) }
            : {}),
          ...(wake === "timeout" || wake === "event" || wake === "health"
            ? { wake }
            : {}),
        }
      : null,
  };
}
function personalInventory(o: AgentObservation) {
  return {
    selected_slot: o.inventory.selected_slot,
    shield_equipped: o.inventory.shield_equipped,
    slots: o.inventory.slots.map(
      ({ slot, type, count, durability, enchantments }) => ({
        slot,
        type,
        count,
        durability,
        enchantments,
      })
    ),
  };
}

// Project only top faces already present in the first-person sample. An
// unseen tile, gap or change of level breaks the strip. Never query the map.
function visibleFloorAhead(o: AgentObservation, walking = false) {
  const feet = o.self.position;
  if (!feet || !o.on_ground || (!walking && o.camera.pitch < 30)) return;
  const angle = (o.camera.yaw * Math.PI) / 180;
  const dx = -Math.sin(angle),
    dz = Math.cos(angle);
  const floor = new Map<string, string>();
  for (const { face, position, block, support } of o.blocks)
    if (
      face === "Up" &&
      support &&
      (walking || (support.solid && support.height === 1)) &&
      Math.abs(position.y + support.height - feet.y) < 0.05
    )
      floor.set(position.x + "," + position.z, block);
  const materials = new Set<string>();
  for (
    let forward = walking ? 0.875 : 0.625;
    forward <= (walking ? 1.625 : 2.75);
    forward += 0.125
  ) {
    for (const side of [-0.25, 0, 0.25]) {
      const x = Math.floor(feet.x + forward * dx + side * dz);
      const z = Math.floor(feet.z + forward * dz - side * dx);
      // The player already occupies this column. On short walks the
      // near edge of the sample can be directly under their feet.
      if (walking && x === Math.floor(feet.x) && z === Math.floor(feet.z))
        continue;
      const block = floor.get(x + "," + z);
      if (!block) return;
      materials.add(block);
    }
  }
  return materials.size ? [...materials] : undefined;
}

export function playerView(o: AgentObservation) {
  return {
    ...state(o.self),
    inventory: personalInventory(o),
    hunger: o.hunger,
    effects: o.effects,
    on_ground: o.on_ground,
    visible_floor_ahead: visibleFloorAhead(o),
    level_walk_ahead: !!visibleFloorAhead(o, true),
    shield_equipped: o.inventory.shield_equipped,
    crosshair_entity: o.crosshair_entity
      ? {
          type: o.crosshair_entity.type,
          distance: round(o.crosshair_entity.distance),
          in_reach: o.crosshair_entity.in_reach,
        }
      : null,
    crosshair: o.crosshair
      ? {
          ...seenBlock(o.crosshair, o),
          in_range: o.crosshair.distance <= 4.5,
        }
      : null,
    blocks: o.blocks.map((b) => seenBlock(b, o)),
    visible: o.visible.map((e) => ({
      type: e.type,
      name: e.name,
      distance: round(e.distance),
      yaw: round(e.bearing),
      ...(e.pitch !== undefined ? { pitch: round(e.pitch) } : {}),
    })),
    events: o.senses ?? [],
    cursor: o.senses?.[o.senses.length - 1]?.id ?? 0,
  };
}
function failure(result: ToolCallResult): ToolCallResult {
  const message = result.message?.split(":")[0] ?? "";
  return {
    success: false,
    message: /^[A-Z][A-Z_]{1,60}$/.test(message)
      ? message
      : "ACTION_UNAVAILABLE",
    ...(result.outcome === "unknown"
      ? { outcome: "unknown", retryable: false }
      : {}),
  };
}
function control(name: Name, args: Record<string, unknown>): AgentInput {
  if (name === "act") {
    const { steps, ...options } = args;
    return {
      action: "batch",
      ...options,
      steps: (steps as z.output<typeof step>[]).map(({ action, ...fields }) =>
        control(action, fields)
      ),
    };
  }
  return { ...args, action: name === "look" ? "turn" : name } as AgentInput;
}

class PlayerModeTool extends BaseTool {
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  readonly nativeInputSchema;
  readonly description;
  constructor(
    readonly name: Name,
    private readonly agents: Service
  ) {
    super();
    this.nativeInputSchema = schemas[name];
    this.description = descriptions[name];
  }
  async execute(raw: unknown): Promise<ToolCallResult> {
    const parsed = this.nativeInputSchema.safeParse(raw);
    if (!parsed.success) return { success: false, message: "INVALID_INPUT" };
    return this.executeParsed(parsed.data);
  }
  protected override async executeParsed(
    args: Record<string, unknown>
  ): Promise<ToolCallResult> {
    const access = agentContext.getStore()?.access;
    const agent_id = access?.playerId;
    if (
      access?.role !== "agent" ||
      !agent_id ||
      access.principal !== "player:" + agent_id
    )
      return { success: false, message: "PLAYER_BINDING_REQUIRED" };
    if (this.name === "release") {
      const close = agentContext.getStore()?.releaseController;
      if (!close) return { success: false, message: "SESSION_NOT_INITIALIZED" };
      await close();
      return { success: true, message: "Control released" };
    }
    const selector = { agent_id };
    if (
      this.name === "observe" ||
      this.name === "inventory" ||
      this.name === "status"
    ) {
      const view = this.name === "observe" && args["image"];
      let result: ToolCallResult;
      if (view) {
        const camera = new ObserveTool(this.agents);
        camera.setWorld(this.world);
        result = await camera.execute({
          ...selector,
          image: true,
          quality: args["quality"],
        });
      } else
        result = await this.agents.observe(
          selector,
          this.name === "observe" ? "full" : "personal"
        );
      if (!result.success) {
        if (this.name === "status") {
          const status = await this.agents.execute({
            action: "status",
            ...selector,
          });
          if (status.success)
            return { success: true, data: state(status.data as AgentSnapshot) };
        }
        return failure(result);
      }
      const o = result.data as AgentObservation;
      if (this.name === "inventory")
        return { success: true, data: personalInventory(o) };
      if (this.name === "status")
        return {
          success: true,
          data: {
            ...state(o.self),
            shield_equipped: o.inventory.shield_equipped,
            hunger: o.hunger,
            effects: o.effects,
            on_ground: o.on_ground,
          },
        };
      return {
        success: true,
        data: {
          ...playerView(o),
          ...(view
            ? { image: result.images?.length ? "available" : "unavailable" }
            : {}),
        },
        ...(result.images ? { images: result.images } : {}),
      };
    }
    const { observe_after, ...fields } = args;
    const input = control(this.name, fields);
    const result = await this.agents.execute(
      {
        ...input,
        ...selector,
        ...(input.request_id
          ? { request_id: "player-" + input.request_id }
          : {}),
        wait_ms: input.action === "batch" ? 30000 : 12000,
      },
      { observeAfter: observe_after === true }
    );
    if (!result.success) return failure(result);
    const current = result.data as PlayerActionReceipt;
    const data = state(current);
    if (data.action?.state !== "completed" || current.agent_id !== agent_id)
      return { success: true, data };

    const o = current.observation;
    const sample =
      o?.self?.agent_id === agent_id &&
      o.generation === current.generation &&
      o.self.generation === current.generation
        ? o
        : undefined;
    const events =
      this.name === "wait"
        ? (sample?.senses ?? current.wait_events)
        : undefined;
    const after = current.action?.evidence["after"] ?? input.after;
    const receipt = events
      ? {
          ...data,
          events: events.filter((e) => e.id > Number(after ?? 0)),
          cursor: events[events.length - 1]?.id ?? 0,
        }
      : data;
    if (observe_after && sample) {
      try {
        return {
          success: true,
          data: {
            ...receipt,
            observation: playerView(sample),
            observation_after_ms: current.observation_after_ms ?? 0,
          },
        };
      } catch {
        // Preserve the receipt if the optional observation is incomplete.
      }
    }
    return { success: true, data: receipt };
  }
}
export function playerTools(agents: Service): BaseTool[] {
  return (Object.keys(schemas) as Name[]).map(
    (name) => new PlayerModeTool(name, agents)
  );
}
