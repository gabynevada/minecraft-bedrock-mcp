import { z } from "zod";
import { inputContract, toolInputMetadata } from "../schema-helpers.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";

/** Known Bedrock status-effect ids (mob effects accepted by `addEffect`). */
const KNOWN_EFFECTS = new Set([
  "speed",
  "slowness",
  "haste",
  "mining_fatigue",
  "strength",
  "instant_health",
  "instant_damage",
  "jump_boost",
  "nausea",
  "regeneration",
  "resistance",
  "fire_resistance",
  "water_breathing",
  "invisibility",
  "blindness",
  "night_vision",
  "hunger",
  "weakness",
  "poison",
  "wither",
  "health_boost",
  "absorption",
  "saturation",
  "levitation",
  "fatal_poison",
  "conduit_power",
  "slow_falling",
  "bad_omen",
  "village_hero",
  "darkness",
]);

const inputFields = {
  op: z
    .enum(["add", "list", "remove", "clear"])
    .describe("Operation to perform"),
  player: z.string().describe("Target player name"),
  effect: z
    .string()
    .describe(
      "Effect id (e.g. speed, regeneration, night_vision) — required for add/remove"
    )
    .optional(),
  duration: z
    .number()
    .min(0)
    .describe("Effect duration in seconds (add only, default 30)")
    .optional(),
  amplifier: z
    .number()
    .min(0)
    .max(255)
    .describe("Effect level (add only, 0-255, default 0)")
    .optional(),
  particles: z
    .boolean()
    .describe("Show effect particles (add only, default true)")
    .optional(),
};

function createInputSchema() {
  const { branch } = inputContract("effects", inputFields, "op");
  return z.union([
    branch("add", ["duration", "amplifier", "particles"], ["player", "effect"]),
    branch("remove", [], ["player", "effect"]),
    branch("list", [], ["player"]),
    branch("clear", [], ["player"]),
  ]);
}

/**
 * Status-effect control for a named player via the scripting API
 * (Player.addEffect / getEffects / removeEffect). No command round-trip.
 */
export class EffectsTool extends BaseTool {
  readonly name = "effects";
  readonly description =
    "Apply/query/remove Minecraft status effects on a named player. Ops: add(effect,duration seconds,amplifier 0-255,particles), list(active effects: type/duration/amplifier), remove(one effect type), clear(all effects). Effect names are validated; an invalid name returns the valid list.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  async execute(args: {
    op: string;
    player: string;
    effect?: string;
    duration?: number;
    amplifier?: number;
    particles?: boolean;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    const op = args.op as "add" | "list" | "remove" | "clear";

    if ((op === "add" || op === "remove") && !args.effect) {
      return this.createErrorResponse(`effect is required for op '${op}'`);
    }
    if (
      (op === "add" || op === "remove") &&
      args.effect &&
      !KNOWN_EFFECTS.has(args.effect.replace(/^minecraft:/, ""))
    ) {
      return this.createErrorResponse(
        `Unknown effect '${args.effect}'. Valid: ${[...KNOWN_EFFECTS].join(", ")}`
      );
    }

    try {
      const r = await this.world.effectOp({
        op,
        playerName: args.player,
        ...(args.effect
          ? { effect: args.effect.replace(/^minecraft:/, "") }
          : {}),
        ...(args.duration !== undefined ? { duration: args.duration } : {}),
        ...(args.amplifier !== undefined ? { amplifier: args.amplifier } : {}),
        ...(args.particles !== undefined
          ? { showParticles: args.particles }
          : {}),
      });

      if (r.statusCode < 0) {
        return this.createErrorResponse(
          r.statusMessage || "Effect operation failed"
        );
      }

      const data = (r.data ?? {}) as Record<string, unknown>;
      let message: string;
      switch (op) {
        case "add":
          message = `Applied ${args.effect} to ${args.player}`;
          break;
        case "list":
          message = `${args.player} has ${
            (data["effects"] as unknown[] | undefined)?.length ?? 0
          } active effect(s)`;
          break;
        case "remove":
          message = data["removed"]
            ? `Removed ${args.effect} from ${args.player}`
            : `${args.player} did not have ${args.effect}`;
          break;
        case "clear":
          message = `Cleared ${Number(data["cleared"] ?? 0)} effect(s) from ${args.player}`;
          break;
      }

      return {
        success: true,
        message,
        data: { op, player: args.player, ...data, timestamp: Date.now() },
      };
    } catch (error) {
      return this.createErrorResponse(
        `Effects error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
