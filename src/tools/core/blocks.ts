import { z } from "zod";
import { BaseTool, type SequenceStep } from "../base/tool.js";
import type { ToolCallResult, InputSchema } from "../../types.js";
import { withLoadedRegion } from "../../utils/integration/ensure-loaded.js";
import { PackTaskError } from "../../transport/pack-bridge.js";

const coordinate = z.number().int();
const blockY = coordinate.min(-64).max(319);
const position = { x: coordinate, y: blockY, z: coordinate };
const states = z.record(
  z.string().min(1),
  z.union([z.string(), z.number().finite(), z.boolean()])
);
const block = {
  block_id: z.string().regex(/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/),
  states: states.optional(),
};
const setFields = {
  ...position,
  ...block,
  mode: z.enum(["replace", "keep", "destroy"]).optional(),
};
const fillFields = {
  ...position,
  x2: coordinate,
  y2: blockY,
  z2: coordinate,
  ...block,
  mode: z.enum(["replace", "keep", "destroy", "hollow", "outline"]).optional(),
};
const topFields = {
  x: coordinate.optional(),
  y: blockY.optional(),
  z: coordinate.optional(),
};
const controls = {
  wait_time: z.number().min(0).max(60).optional(),
  on_error: z.enum(["stop", "continue", "retry"]).optional(),
  retry_count: z.number().int().min(1).max(10).optional(),
};
const stepSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("set_block"), ...setFields, ...controls })
    .strict(),
  z
    .object({ type: z.literal("fill_area"), ...fillFields, ...controls })
    .strict(),
  z
    .object({
      type: z.literal("get_top_solid_block"),
      ...topFields,
      ...controls,
    })
    .strict(),
  z.object({ type: z.literal("wait"), ...controls }).strict(),
]);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set_block"), ...setFields }).strict(),
  z.object({ action: z.literal("fill_area"), ...fillFields }).strict(),
  z.object({ action: z.literal("get_top_solid_block"), ...topFields }).strict(),
  z
    .object({
      action: z.literal("sequence"),
      steps: z.array(stepSchema).min(1).max(100),
    })
    .strict(),
]);

/** Validate every embedded operation before any sequence can mutate the world. */
const blocksSchema = actionSchema.superRefine((args, context) => {
  const actions =
    args.action === "sequence"
      ? args.steps.map(({ type, ...params }, index) => ({
          action: type,
          params,
          path: ["steps", index],
        }))
      : [{ action: args.action, params: args, path: [] }];
  for (const { action, params, path } of actions) {
    if (action === "fill_area" && "x2" in params && "x" in params) {
      const volume =
        (Math.abs(params.x2 - params.x) + 1) *
        (Math.abs(params.y2 - params.y) + 1) *
        (Math.abs(params.z2 - params.z) + 1);
      if (volume > 32768)
        context.addIssue({
          code: "custom",
          path,
          message: `Area too large (${volume} blocks). Maximum is 32768 blocks.`,
        });
    }
    if (action === "get_top_solid_block") {
      const p = params as { x?: number; z?: number; y?: number };
      if (
        (p.x === undefined) !== (p.z === undefined) ||
        (p.y !== undefined && p.x === undefined)
      ) {
        context.addIssue({
          code: "custom",
          path,
          message:
            "Provide both x and z, with optional y, or omit all coordinates.",
        });
      }
    }
  }
});

/** Typed block edits in the overworld, with explicit placement semantics. */
export class BlocksTool extends BaseTool {
  readonly name = "blocks";
  readonly description =
    "Edit overworld blocks: set_block(x,y,z,block_id,states?,mode?), fill_area(x,y,z,x2,y2,z2,block_id,states?,mode?), get_top_solid_block(x?,z?,y?). Coordinates are integers; Y -64..319, fills at most 32768 inclusive cells, either corner order. states is a typed map (string/number/boolean), never inline in block_id. keep preserves non-air; destroy drops replaced blocks; hollow clears the interior; outline preserves it. For reads use block_query or scan. sequence accepts 1-100 typed steps, preflighted before edits.";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Block operation",
        enum: ["set_block", "fill_area", "get_top_solid_block", "sequence"],
      },
    },
    required: ["action"],
  };
  override readonly nativeInputSchema = blocksSchema;

  async execute(input: unknown): Promise<ToolCallResult> {
    const parsed = blocksSchema.safeParse(input);
    if (!parsed.success) return this.createErrorResponse(parsed.error.message);
    return this.executeParsed(parsed.data);
  }

  protected override async executeParsed(
    args: z.infer<typeof blocksSchema>
  ): Promise<ToolCallResult> {
    if (!this.world)
      return this.createErrorResponse(
        "World not available. Ensure Minecraft is connected."
      );
    try {
      if (args.action === "sequence")
        return await this.executeSequence(args.steps as SequenceStep[]);
      if (args.action === "get_top_solid_block") {
        const location =
          args.x !== undefined && args.z !== undefined
            ? { x: args.x, y: args.y ?? 319, z: args.z }
            : undefined;
        const result = await this.world.getTopSolidBlock(location);
        return {
          success: true,
          message: "Top solid block query completed",
          data: { action: args.action, result, timestamp: Date.now() },
        };
      }
      const blockId = this.normalizeBlockId(args.block_id);
      const options = {
        ...(args.states ? { states: args.states } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
      };
      if (args.action === "set_block") {
        const location = { x: args.x, y: args.y, z: args.z };
        await withLoadedRegion(
          this.world,
          {
            minX: args.x,
            minY: args.y,
            minZ: args.z,
            maxX: args.x,
            maxY: args.y,
            maxZ: args.z,
          },
          () => this.world!.setBlock(location, blockId, options)
        );
        return {
          success: true,
          message: `Processed ${blockId} at (${args.x}, ${args.y}, ${args.z}) with mode ${args.mode ?? "replace"}${args.mode === "keep" ? "; existing non-air blocks preserved" : ""}`,
          data: { action: args.action, timestamp: Date.now() },
        };
      }
      const from = {
        x: Math.min(args.x, args.x2),
        y: Math.min(args.y, args.y2),
        z: Math.min(args.z, args.z2),
      };
      const to = {
        x: Math.max(args.x, args.x2),
        y: Math.max(args.y, args.y2),
        z: Math.max(args.z, args.z2),
      };
      const placed = await withLoadedRegion(
        this.world,
        {
          minX: from.x,
          minY: from.y,
          minZ: from.z,
          maxX: to.x,
          maxY: to.y,
          maxZ: to.z,
        },
        () => this.world!.fillBlocks(from, to, blockId, options)
      );
      return {
        success: true,
        message: `Filled ${placed} cells with mode ${args.mode ?? "replace"}`,
        data: {
          action: args.action,
          result: placed,
          volume: placed,
          from,
          to,
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Block operation error: ${error instanceof Error ? error.message : String(error)}`,
        ...(error instanceof PackTaskError
          ? {
              outcome: error.outcome,
              retryable: error.retryable,
              code: error.code,
            }
          : {}),
      };
    }
  }

  protected override async executeSequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    if (step.type === "wait")
      return await super.executeSequenceStep(step, index);
    const {
      type,
      wait_time: _wait,
      on_error: _policy,
      retry_count: _retries,
      ...params
    } = step;
    return this.execute({ action: type, ...params });
  }
}
