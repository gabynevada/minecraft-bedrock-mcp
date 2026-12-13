import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { defensiveMobs } from "../../agent/protocol.js";
import { MinecraftClient } from "../../client/minecraft-client.js";
import { sdkEnvelope } from "../../client/mcp-result.js";
import type { Envelope } from "../../contracts/tool-result.js";

// Parse only the first-person projection. Never feed raw MCP data to a model.
const sight = z.object({
  block: z.string(),
  face: z.string(),
  step_height: z.number().optional(),
  open: z.boolean().optional(),
  panel_clearance: z.number().nonnegative().optional(),
  panel_turn: z.number().min(-90).max(90).optional(),
  distance: z.number().nonnegative(),
  yaw: z.number().min(-180).max(180),
  pitch: z.number().min(-180).max(180),
});
const id = z.number().int().nonnegative();
const event = z.discriminatedUnion("kind", [
  z.object({
    id,
    kind: z.literal("chat"),
    from: z.string().max(160),
    message: z.string().max(160),
  }),
  z.object({
    id,
    kind: z.literal("damage"),
    amount: z.number(),
    cause: z.string(),
    push_yaw: z.number().min(-180).max(180).multipleOf(45).optional(),
  }),
  z.object({
    id,
    kind: z.enum(["block_place", "block_break"]),
    direction: z.enum(["front", "back", "left", "right"]),
  }),
]);
const receipt = z.object({
  action: z
    .object({
      moved: z.number().nonnegative().optional(),
      state: z.enum(["completed", "failed", "cancelled", "running", "queued"]),
    })
    .nullable(),
});
export const viewSchema = receipt.extend({
  name: z.string().min(1),
  lifecycle: z.enum(["alive", "dead", "absent"]),
  health: z.number().optional(),
  hunger: z.number().optional(),
  pitch: z.number().min(-90).max(90),
  on_ground: z.boolean().optional(),
  level_walk_ahead: z.boolean().optional(),
  visible_floor_ahead: z.array(z.string()).optional(),
  shield_equipped: z.boolean().optional(),
  crosshair: sight.extend({ in_range: z.boolean() }).nullable(),
  crosshair_entity: z
    .object({ type: z.string(), distance: z.number(), in_reach: z.boolean() })
    .nullable(),
  blocks: z.array(sight),
  visible: z.array(
    z.object({
      type: z.string(),
      name: z.string().optional(),
      distance: z.number(),
      yaw: z.number().min(-180).max(180),
      pitch: z.number().min(-180).max(180).optional(),
    })
  ),
  events: z.array(event).max(12),
  cursor: id,
});
export const inventorySchema = z.object({
  selected_slot: id.max(8),
  slots: z
    .array(z.object({ slot: id.max(35), type: z.string(), count: id }))
    .max(36),
});
const actionReceipt = receipt.extend({
  observation: z.unknown().optional(),
  observation_after_ms: z.number().int().nonnegative().catch(0),
});
const observation = viewSchema.extend({
  inventory: inventorySchema,
});
export type Frame = {
  view: z.output<typeof viewSchema>;
  inventory: z.output<typeof inventorySchema>;
};
export type Command =
  | { tool: "look"; args: { yaw: number; pitch: number } }
  | {
      tool: "move";
      args: {
        forward: number;
        strafe?: number;
        gait: "walk" | "sneak" | "sprint";
        duration_ms: number;
      };
    }
  | {
      tool: "craft";
      args: { recipe: "oak_planks" | "stick" | "crafting_table" | "torch" };
    }
  | { tool: "equip"; args: { slot: number; hotbar_slot?: number } }
  | { tool: "chat"; args: { message: string } }
  | { tool: "wait"; args: { after: number; duration_ms: number } }
  | { tool: "place"; args?: { jump: true } }
  | { tool: "attack"; args: { if_mob: (typeof defensiveMobs)[number] } }
  | { tool: "block"; args: { duration_ms: number } }
  | {
      tool: "interact";
      args: { if_block: string; if_open?: boolean } | { if_entity: string };
    }
  | { tool: "mine" | "use" | "jump"; args?: never };

export function canObserveAfter(command: Command) {
  return (
    command.tool === "look" ||
    command.tool === "move" ||
    command.tool === "wait"
  );
}
type ReceiveObservation = (frame: Frame, afterMs?: number) => void;
type ActionResult = "completed" | "failed" | "NO_TARGET" | "ACTION_REJECTED";

export interface PlayerTransport {
  observe(signal: AbortSignal): Promise<Frame>;
  glance?(signal: AbortSignal): Promise<{ frame: Frame; png?: string }>;
  act(
    command: Command,
    onObservation?: ReceiveObservation
  ): Promise<ActionResult>;
}

type Invoke = (
  name: Command["tool"] | "observe",
  args: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<
  Pick<Envelope, "success" | "message" | "outcome" | "data"> & {
    images?: { mimeType: string; data: string }[];
  }
>;

/** Hosted and remote controllers consume exactly the same Player Mode receipts. */
export class PlayerToolTransport implements PlayerTransport {
  readonly #invoke: Invoke;
  constructor(invoke: Invoke) {
    this.#invoke = invoke;
  }
  private async call(...args: Parameters<Invoke>) {
    const result = await this.#invoke(...args);
    if (result.outcome === "unknown") throw new Error("RESULT_UNKNOWN");
    if (!result.success) {
      if (result.message === "DEAD" || result.message === "NOT_JOINED")
        throw new Error("CHARACTER_NOT_ALIVE");
      if (
        [
          "NO_TARGET",
          "NO_ITEM",
          "SHIELD_REQUIRED",
          "BLOCK_INTERRUPTED",
          "ACTION_REJECTED",
          "MISSING_INGREDIENTS",
          "CHAT_COOLDOWN",
          "PLACE_REJECTED",
          "FACE_NOT_VISIBLE",
          "NO_BLOCK_CHANGE",
          "JUMP_REJECTED",
          "JUMP_INTERRUPTED",
          "MINE_REJECTED",
          "OUT_OF_REACH",
        ].includes(result.message ?? "")
      )
        return { failed: true, reason: result.message } as const;
      throw new Error("PLAYER_OPERATION_FAILED");
    }
    return { failed: false, data: result.data } as const;
  }
  async glance(signal: AbortSignal) {
    const result = await this.#invoke(
      "observe",
      { image: true, quality: "glance" },
      signal
    );
    const image = result.images?.[0];
    if (!result.success) throw new Error("CAMERA_UNAVAILABLE");
    const { inventory, ...view } = observation.parse(result.data);
    return {
      frame: { view, inventory },
      ...(image?.mimeType === "image/png" ? { png: image.data } : {}),
    };
  }
  async observe(signal: AbortSignal) {
    const result = await this.call("observe", { image: false }, signal);
    if (result.failed) throw new Error("PLAYER_OPERATION_FAILED");
    const { inventory, ...view } = observation.parse(result.data);
    return { view, inventory };
  }
  async act(
    command: Command,
    onObservation?: ReceiveObservation
  ): Promise<ActionResult> {
    const include = onObservation && canObserveAfter(command);
    // Drain the receipt even if cancellation arrives during a mutation.
    const reply = await this.call(command.tool, {
      ...command.args,
      request_id: randomUUID(),
      ...(include ? { observe_after: true } : {}),
    });
    if (reply.failed) {
      if (
        command.tool === "attack" &&
        (reply.reason === "NO_TARGET" || reply.reason === "ACTION_REJECTED")
      )
        return reply.reason;
      return "failed";
    }
    const result = actionReceipt.parse(reply.data);
    const state = result.action?.state;
    if (state === "completed") {
      if (include && result.observation) {
        const parsed = observation.safeParse(result.observation);
        if (parsed.success) {
          const { inventory, ...view } = parsed.data;
          onObservation({ view, inventory }, result.observation_after_ms);
        }
      }
      return "completed";
    }
    if (state === "failed" || state === "cancelled") return "failed";
    throw new Error("RESULT_UNKNOWN");
  }
}

export class PlayerClient extends PlayerToolTransport {
  private readonly client: MinecraftClient;
  constructor(url: string, token: string) {
    const endpoint = new URL(url);
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.pathname !== "/mcp/player" ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password ||
      !token.trim()
    )
      throw new Error("PLAYER_ENDPOINT_AND_TOKEN_REQUIRED");
    const client = new MinecraftClient({ url, token });
    super(async (name, args, signal) => {
      const sdk = client.sdk;
      const response = await sdk.callTool(
        { name, arguments: args },
        { timeout: 15000, ...(signal ? { signal } : {}) }
      );
      const result = await sdkEnvelope(sdk, response, name, signal);
      if (response.isError) return { ...result, success: false };
      if (args["image"] === true) {
        const image = response.content.find((part) => part.type === "image");
        if (image?.type === "image") return { ...result, images: [image] };
      }
      return result;
    });
    this.client = client;
  }
  connect() {
    return this.client.connect();
  }
  close() {
    return this.client.close();
  }
}
