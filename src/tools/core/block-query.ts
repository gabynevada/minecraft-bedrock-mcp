import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import type { Vector3 } from "../../types/minecraft.js";

const SCAN_BATCH = 64;
const MAX_FIND_VOLUME = 4096;

interface ScannedBlock {
  x: number;
  y: number;
  z: number;
  block: string;
  states: Record<string, string | number | boolean>;
}

/**
 * Read the actual block type + permutation state at coordinates via
 * Dimension.getBlock (the only structural block-read available). Fills the
 * gap where build tools can place but not read blocks/states.
 */
export class BlockQueryTool extends BaseTool {
  readonly name = "block_query";
  readonly description =
    "Read the real block type and state at coordinates (scripting API). Ops: get(one block: type id + all permutation states at x,y,z), scan(blocks at a list of coordinates; auto-batched 64/call), find(search a from→to box, volume ≤4096, for a blockType; returns all matching coordinates). Unloaded chunks read as air.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation to perform",
        enum: ["get", "scan", "find"],
      },
      x: { type: "number", description: "X coordinate (get)" },
      y: { type: "number", description: "Y coordinate (get)" },
      z: { type: "number", description: "Z coordinate (get)" },
      locations: {
        type: "array",
        description: "List of {x,y,z} to read (scan)",
        items: {
          type: "object",
          description: "{x,y,z}",
          properties: {
            x: { type: "number", description: "X" },
            y: { type: "number", description: "Y" },
            z: { type: "number", description: "Z" },
          },
          required: ["x", "y", "z"],
        },
      },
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
    locations?: Vector3[];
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
      const op = args.op as "get" | "scan" | "find";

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
        return {
          success: true,
          message: `Block at ${args.x},${args.y},${args.z}: ${String(data["block"])}`,
          data: { op, ...data, timestamp: Date.now() },
        };
      }

      if (op === "scan") {
        if (!args.locations || args.locations.length === 0) {
          return this.createErrorResponse("scan requires a locations array");
        }
        const blocks: ScannedBlock[] = [];
        for (let i = 0; i < args.locations.length; i += SCAN_BATCH) {
          const batch = args.locations.slice(i, i + SCAN_BATCH);
          const r = await this.world.blockQueryOp({
            op: "scan",
            locations: batch,
          });
          if (r.statusCode < 0) {
            return this.createErrorResponse(
              r.statusMessage || "block_query scan failed"
            );
          }
          const data = (r.data ?? {}) as { blocks?: ScannedBlock[] };
          if (data.blocks) blocks.push(...data.blocks);
        }
        return {
          success: true,
          message: `Scanned ${blocks.length} block(s)`,
          data: { op, blocks, timestamp: Date.now() },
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
          blockType: args.blockType,
        });
        if (r.statusCode < 0) {
          return this.createErrorResponse(
            r.statusMessage || "block_query find failed"
          );
        }
        const data = (r.data ?? {}) as Record<string, unknown>;
        return {
          success: true,
          message: `Found ${Number(data["count"] ?? 0)} ${args.blockType} block(s)`,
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
