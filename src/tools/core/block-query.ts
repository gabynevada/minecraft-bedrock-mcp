import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema, type Property } from "../../types.js";
import { z } from "zod";
import type { Vector3 } from "../../types/minecraft.js";
import type { Bounds3 } from "../../scan/types.js";
import { readVolume } from "../../scan/reader.js";
import { exportSchematic, validatePalette } from "../../scan/export.js";
import { bounds3Schema } from "../../scan/schema.js";

const MAX_FIND_VOLUME = 4096;

/**
 * Read the actual block type + permutation state at coordinates via
 * Dimension.getBlock (the only structural block-read available). Fills the
 * gap where build tools can place but not read blocks/states.
 */
export class BlockQueryTool extends BaseTool {
  readonly name = "block_query";
  readonly description =
    "Read exact block types and permutation states. Ops: get(one block at x,y,z), find(search from→to, volume ≤4096, for blockType), read(exact inclusive bounds {min,max}, volume ≤32768; returns state-preserving grouped cells and RLE under data.result). read automatically retries unknown cells with temporary chunk loading; unknown stays skip, known air is explicit. Optional palette filters read output. For spatial summaries and building-site checks use scan.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation to perform",
        enum: ["get", "find", "read"],
      },
      bounds: {
        ...z.toJSONSchema(bounds3Schema),
        description:
          "Exact inclusive integer min/max corners (read). Y -64..319.",
      } as unknown as Property,
      palette: {
        type: "array",
        description:
          "Optional block-ID output filter for read (at most 24 IDs). Omit to retain every known block including air.",
        items: { type: "string", description: "Block ID" },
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

  override readonly nativeInputSchema = z.union([
    z
      .object({
        op: z.literal("read"),
        bounds: bounds3Schema,
        palette: z
          .array(z.string().regex(/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/))
          .max(24)
          .optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal("get"),
        x: z.number().int(),
        y: z.number().int().min(-64).max(319),
        z: z.number().int(),
      })
      .strict(),
    z
      .object({
        op: z.literal("find"),
        from: z
          .object({
            x: z.number().int(),
            y: z.number().int().min(-64).max(319),
            z: z.number().int(),
          })
          .strict(),
        to: z
          .object({
            x: z.number().int(),
            y: z.number().int().min(-64).max(319),
            z: z.number().int(),
          })
          .strict(),
        blockType: z.string().regex(/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/),
      })
      .strict()
      .refine(
        (args) =>
          (Math.abs(args.to.x - args.from.x) + 1) *
            (Math.abs(args.to.y - args.from.y) + 1) *
            (Math.abs(args.to.z - args.from.z) + 1) <=
          MAX_FIND_VOLUME,
        `find volume exceeds ${MAX_FIND_VOLUME}. Shrink the box.`
      ),
  ]);

  async execute(args: {
    op: string;
    x?: number;
    y?: number;
    z?: number;
    from?: Vector3;
    to?: Vector3;
    blockType?: string;
    bounds?: Bounds3;
    palette?: string[];
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    try {
      if (!["get", "find", "read"].includes(args.op))
        return this.createErrorResponse(`Unknown op: ${args.op}`);
      const validated = this.nativeInputSchema.safeParse(args);
      if (!validated.success)
        return this.createErrorResponse(validated.error.message);
      const op = args.op;

      if (op === "read") {
        const parsed = this.nativeInputSchema.safeParse(args);
        if (!parsed.success)
          return this.createErrorResponse(parsed.error.message);
        if (!args.bounds)
          return this.createErrorResponse(
            "read requires bounds {min:{x,y,z},max:{x,y,z}}"
          );
        if (
          [args.x, args.y, args.z, args.from, args.to, args.blockType].some(
            (value) => value !== undefined
          )
        )
          return this.createErrorResponse(
            "read accepts bounds and optional palette; do not mix get/find coordinates."
          );
        validatePalette(args.palette);
        const observation = await readVolume(this.world, args.bounds);
        return {
          success: observation.coverage.complete,
          message: `Read ${observation.coverage.observed}/${observation.coverage.requested} cells${observation.coverage.complete ? "." : `; ${observation.coverage.unknown} unknown cells remain skip.`}`,
          data: {
            op,
            result: exportSchematic(observation, args.palette),
            coverage: observation.coverage,
            capture: observation.capture,
            bounds: observation.bounds,
          },
        };
      }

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
