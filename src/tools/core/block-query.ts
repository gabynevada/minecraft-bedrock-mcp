import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import type { Vector3 } from "../../types/minecraft.js";

const MAX_FIND_VOLUME = 4096;

/**
 * Read the actual block type + permutation state at coordinates via
 * Dimension.getBlock (the only structural block-read available). Fills the
 * gap where build tools can place but not read blocks/states.
 */
export class BlockQueryTool extends BaseTool {
  readonly name = "block_query";
  readonly description =
    "Read the real block type and state at coordinates (scripting API). Ops: get(one block: type id + all permutation states at x,y,z — use it to confirm orientation/state, which images can't show), find(search a from→to box, volume ≤4096, for a blockType; returns matching coordinates and whether the search is complete). To read or see a whole area use `scan`. Unloaded chunks are unknown, never air; load the region before retrying.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation to perform",
        enum: ["get", "find"],
      },
      x: { type: "number", description: "X coordinate (get)" },
      y: { type: "number", description: "Y coordinate (get)" },
      z: { type: "number", description: "Z coordinate (get)" },
      from: {
        type: "object",
        description: "Bounding-box corner {x,y,z} (find)",
        properties: {
          x: { type: "number", description: "X" },
          y: { type: "number", description: "Y" },
          z: { type: "number", description: "Z" },
        },
        required: ["x", "y", "z"],
      },
      to: {
        type: "object",
        description: "Bounding-box corner {x,y,z} (find)",
        properties: {
          x: { type: "number", description: "X" },
          y: { type: "number", description: "Y" },
          z: { type: "number", description: "Z" },
        },
        required: ["x", "y", "z"],
      },
      blockType: {
        type: "string",
        description: "Block type id to search for (find), e.g. minecraft:chest",
      },
    },
    required: ["op"],
  };

  async execute(args: {
    op: string;
    x?: number;
    y?: number;
    z?: number;
    from?: Vector3;
    to?: Vector3;
    blockType?: string;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    try {
      const op = args.op as "get" | "find";

      if (op === "get") {
        if (
          args.x === undefined ||
          args.y === undefined ||
          args.z === undefined
        ) {
          return this.createErrorResponse("get requires x, y, z");
        }
        const r = await this.world.blockQueryOp({
          op: "get",
          x: args.x,
          y: args.y,
          z: args.z,
        });
        if (r.statusCode < 0) {
          return this.createErrorResponse(
            r.statusMessage || "block_query get failed"
          );
        }
        const data = (r.data ?? {}) as Record<string, unknown>;
        const loaded =
          data["loaded"] !== false &&
          data["unloaded"] !== true &&
          typeof data["block"] === "string";
        return {
          success: loaded,
          message: loaded
            ? `Block at ${args.x},${args.y},${args.z}: ${String(data["block"])}`
            : `Block at ${args.x},${args.y},${args.z}: unknown (chunk unloaded). Load this region and retry.`,
          data: {
            op,
            ...data,
            block: loaded ? data["block"] : null,
            loaded,
            timestamp: Date.now(),
          },
        };
      }

      if (op === "find") {
        if (!args.from || !args.to || !args.blockType) {
          return this.createErrorResponse(
            "find requires from, to, and blockType"
          );
        }
        const volume =
          (Math.abs(args.to.x - args.from.x) + 1) *
          (Math.abs(args.to.y - args.from.y) + 1) *
          (Math.abs(args.to.z - args.from.z) + 1);
        if (volume > MAX_FIND_VOLUME) {
          return this.createErrorResponse(
            `find volume ${volume} exceeds ${MAX_FIND_VOLUME}. Shrink the box.`
          );
        }
        const r = await this.world.blockQueryOp({
          op: "find",
          from: args.from,
          to: args.to,
          blockType: this.normalizeBlockId(args.blockType),
        });
        if (r.statusCode < 0) {
          return this.createErrorResponse(
            r.statusMessage || "block_query find failed"
          );
        }
        const data = (r.data ?? {}) as Record<string, unknown>;
        const unknown = Number(data["unknown"] ?? 0);
        return {
          success: unknown === 0,
          message:
            `Found ${Number(data["count"] ?? 0)} ${args.blockType} block(s)` +
            (unknown > 0
              ? `; incomplete search: ${unknown} unloaded blocks are unknown. Load the region and retry.`
              : ""),
          data: { op, ...data, timestamp: Date.now() },
        };
      }

      return { success: false, message: `Unknown op: ${args.op}` };
    } catch (error) {
      return {
        success: false,
        message: `Block query error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
