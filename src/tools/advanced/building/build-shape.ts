import { z } from "zod";
import { BaseTool } from "../../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../../types.js";
import type { World } from "../../../types/minecraft.js";
import { BuildCubeTool, cubeParameters } from "./build-cube.js";
import { BuildLineTool } from "./build-line.js";
import { BuildSphereTool } from "./build-sphere.js";
import { BuildCylinderTool } from "./build-cylinder.js";
import { BuildEllipsoidTool } from "./build-ellipsoid.js";
import { BuildTorusTool } from "./build-torus.js";
import { BuildHelixTool } from "./build-helix.js";
import { BuildBezierTool } from "./build-bezier.js";
import { BuildParaboloidTool } from "./build-paraboloid.js";
import { BuildHyperboloidTool } from "./build-hyperboloid.js";

/** One public entry point; geometry implementations remain independently testable. */
export class BuildShapeTool extends BaseTool {
  readonly name = "build_shape";
  private readonly shapes = new Map<
    string,
    BaseTool & {
      nativeInputSchema: z.ZodObject<Record<string, z.ZodType>>;
    }
  >(
    [
      new BuildCubeTool(),
      new BuildLineTool(),
      new BuildSphereTool(),
      new BuildCylinderTool(),
      new BuildEllipsoidTool(),
      new BuildTorusTool(),
      new BuildHelixTool(),
      new BuildBezierTool(),
      new BuildParaboloidTool(),
      new BuildHyperboloidTool(),
    ].map((tool) => [tool.name.replace("build_", ""), tool])
  );
  private readonly parameterSchemas = new Map(
    [...this.shapes].map(([shape, tool]) => {
      const { action: _action, ...fields } = tool.nativeInputSchema.shape;
      return [
        shape,
        shape === "cube" ? cubeParameters : z.object(fields).strict(),
      ];
    })
  );
  override readonly nativeInputSchema = z.union(
    [...this.shapes.keys()].flatMap((shape) => [
      z
        .object({
          shape: z.literal(shape),
          action: z.literal("describe"),
          params: z.record(z.string(), z.unknown()).optional(),
        })
        .strict(),
      z
        .object({
          shape: z.literal(shape),
          action: z.literal("build").optional(),
          params: this.parameterSchemas.get(shape)!,
        })
        .strict(),
    ])
  );
  readonly description =
    'Build geometric shapes with optimized placement and chunk loading. Choose shape and pass its parameters in params. action:"describe" returns the selected shape\'s exact parameter schema without changing the world. Default action is build. Example: {shape:"sphere",params:{centerX:0,centerY:70,centerZ:0,radius:4,material:"stone"}}. Cube/line use x1,y1,z1,x2,y2,z2; other shapes have shape-specific radii, heights or control points. Use schematic for mixed materials and block states.';
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      shape: {
        type: "string",
        description: "Geometry to build or describe",
        enum: [...this.shapes.keys()],
      },
      action: {
        type: "string",
        description: "build (default) or describe (read parameter schema)",
        enum: ["build", "describe"],
      },
      params: {
        type: "object",
        description:
          "Shape parameters; use action:describe for required fields, limits and optional settings. Required when building.",
      },
    },
    required: ["shape"],
  };

  override setWorld(world: World | null): void {
    super.setWorld(world);
    this.shapes.forEach((tool) => tool.setWorld(world));
  }

  override setCommandExecutor(
    executor: (command: string) => Promise<ToolCallResult>
  ): void {
    super.setCommandExecutor(executor);
    this.shapes.forEach((tool) => tool.setCommandExecutor(executor));
  }

  async execute(args: {
    shape: string;
    action?: string;
    params?: Record<string, unknown>;
  }): Promise<ToolCallResult> {
    const validated = this.nativeInputSchema.safeParse(args);
    if (!validated.success)
      return this.createErrorResponse(
        `Invalid shape input: ${validated.error.message}`
      );
    return this.executeParsed(validated.data);
  }

  protected override async executeParsed(
    args: z.infer<BuildShapeTool["nativeInputSchema"]>
  ): Promise<ToolCallResult> {
    const tool = this.shapes.get(args.shape)!;
    if (args.action === "describe") {
      return this.createSuccessResponse(`Parameters for ${args.shape}`, {
        shape: args.shape,
        description: tool.description,
        schema: z.toJSONSchema(this.parameterSchemas.get(args.shape)!),
      });
    }
    return tool.execute({ ...args.params, action: "build" });
  }
}
