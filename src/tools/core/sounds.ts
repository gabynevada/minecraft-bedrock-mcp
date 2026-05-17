import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";

/**
 * Play a Minecraft sound to one player (client-side) or at a world location
 * (heard by nearby players) via the scripting playSound API. Unknown sound
 * ids no-op silently in Bedrock — there is no server-side sound list to
 * validate against.
 */
export class SoundsTool extends BaseTool {
  readonly name = "sounds";
  readonly description =
    "Play a Minecraft sound. Ops: play_player(sound for one named player only, client-side), play_world(sound at a world location, heard by nearby players). Params: sound id (e.g. random.levelup, mob.ghast.scream), volume (0-1+, default 1), pitch (0.5-2, default 1), location (required for play_world). Unknown sound ids silently no-op.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation to perform",
        enum: ["play_player", "play_world"],
      },
      player: {
        type: "string",
        description: "Target player name (required for play_player)",
      },
      sound: {
        type: "string",
        description: "Minecraft sound id, e.g. random.levelup",
      },
      volume: {
        type: "number",
        description: "Volume (default 1.0; >1 increases audible range)",
        minimum: 0,
      },
      pitch: {
        type: "number",
        description: "Pitch (0.5-2.0, default 1.0)",
        minimum: 0,
      },
      x: { type: "number", description: "Sound X (required for play_world)" },
      y: { type: "number", description: "Sound Y (required for play_world)" },
      z: { type: "number", description: "Sound Z (required for play_world)" },
    },
    required: ["op", "sound"],
  };

  async execute(args: {
    op: string;
    player?: string;
    sound: string;
    volume?: number;
    pitch?: number;
    x?: number;
    y?: number;
    z?: number;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    const op = args.op as "play_player" | "play_world";

    if (op === "play_player" && !args.player) {
      return this.createErrorResponse("player is required for play_player");
    }
    const location =
      args.x !== undefined && args.y !== undefined && args.z !== undefined
        ? { x: args.x, y: args.y, z: args.z }
        : undefined;
    if (op === "play_world" && !location) {
      return this.createErrorResponse(
        "x, y, z are required for play_world"
      );
    }

    try {
      const r = await this.world.soundOp({
        op,
        sound: args.sound,
        ...(args.player ? { playerName: args.player } : {}),
        ...(args.volume !== undefined ? { volume: args.volume } : {}),
        ...(args.pitch !== undefined ? { pitch: args.pitch } : {}),
        ...(location ? { location } : {}),
      });

      if (r.statusCode < 0) {
        return this.createErrorResponse(
          r.statusMessage || "Sound operation failed"
        );
      }

      const message =
        op === "play_player"
          ? `Played '${args.sound}' for ${args.player}`
          : `Played '${args.sound}' at ${args.x},${args.y},${args.z}`;
      return {
        success: true,
        message,
        data: { op, sound: args.sound, timestamp: Date.now() },
      };
    } catch (error) {
      return {
        success: false,
        message: `Sounds error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
