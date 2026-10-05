import { z } from "zod";
import { agentContext } from "../../agent/context.js";
import {
  inputContract,
  toolInputMetadata,
  strings,
  constrain,
  coordinateGroup,
  type Shape,
} from "../schema-helpers.js";
import { SpawnTool } from "./spawn.js";
import type { World } from "../../types/minecraft.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";

const inputFields = {
  op: z
    .enum([
      "query",
      "count",
      "remove",
      "tag_add",
      "tag_remove",
      "spawn",
      "group_query",
      "group_remove",
    ])
    .describe("Operation to perform"),
  entityType: z
    .string()
    .describe("Entity type id filter, e.g. minecraft:zombie, minecraft:item")
    .optional(),
  x: z.number().describe("Center X (search origin)").optional(),
  y: z.number().describe("Center Y (search origin)").optional(),
  z: z.number().describe("Center Z (search origin)").optional(),
  count: z
    .number()
    .min(1)
    .max(200)
    .describe("spawn: entity count (1-200)")
    .optional(),
  radius: z
    .number()
    .min(0)
    .describe("spawn: spread radius (default 6)")
    .optional(),
  pattern: z
    .enum(["ring", "grid", "scatter"])
    .describe("spawn: placement pattern (default ring)")
    .optional(),
  y_offset: z
    .number()
    .describe("spawn: offset from center Y (default 0)")
    .optional(),
  maxDistance: z
    .number()
    .min(0)
    .describe("Search radius in blocks from the center")
    .optional(),
  closest: z
    .number()
    .min(1)
    .describe("Limit to the N nearest entities to the center")
    .optional(),
  tags: z
    .array(z.string().describe("Tag"))
    .describe("Entity must have ALL listed tags")
    .optional(),
  tagName: z
    .string()
    .describe("Tag to add/remove (required for tag_add/tag_remove)")
    .optional(),
  owned: z
    .boolean()
    .describe("spawn: record exact IDs for safe group cleanup")
    .optional(),
  group_id: z
    .string()
    .uuid()
    .describe("Owned group handle from spawn; scoped to these credentials")
    .optional(),
  seed: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .describe("spawn: reproducible scatter seed")
    .optional(),
};

function createInputSchema() {
  const { branch, required } = inputContract("entities", inputFields, "op");
  const filters = [
    "entityType",
    "x",
    "y",
    "z",
    "maxDistance",
    "closest",
    "tags",
  ];
  const hasFilter: Shape[] = [
    { entityType: required("entityType") },
    { maxDistance: required("maxDistance") },
    { closest: required("closest") },
    { tags: strings.min(1) },
  ];
  const coordinateFields = coordinateGroup(["x", "y", "z"], inputFields);
  return z.union([
    branch(
      "spawn",
      ["radius", "pattern", "y_offset", "owned", "seed"],
      ["entityType", "count", "x", "y", "z"]
    ),
    branch("group_query", [], ["group_id"]),
    branch("group_remove", [], ["group_id"]),
    ...constrain(
      constrain(
        ["query", "count", "remove", "tag_add", "tag_remove"].map((op) =>
          branch(op, filters, op.startsWith("tag_") ? ["tagName"] : [])
        ),
        hasFilter
      ),
      coordinateFields
    ),
  ]);
}

/**
 * Entity query / filter / mutate tool backed by Dimension.getEntities.
 * At least one filter is required so an LLM cannot enumerate the whole
 * dimension; query results are capped at 64 entities pack-side.
 */
export class EntitiesTool extends BaseTool {
  readonly name = "entities";
  private readonly spawner = new SpawnTool();
  override setWorld(world: World | null): void {
    super.setWorld(world);
    this.spawner.setWorld(world);
  }
  override setCommandExecutor(
    executor: (command: string) => Promise<ToolCallResult>
  ): void {
    super.setCommandExecutor(executor);
    this.spawner.setCommandExecutor(executor);
  }
  readonly description =
    "Query/filter/operate on overworld entities. spawn requires entityType,count,x,y,z; optional radius,pattern:ring/grid/scatter,y_offset,seed. Set owned:true to capture exact IDs and return group_id. group_query/group_remove require that handle and the same credentials; cleanup never uses broad filters. Missing/unloaded IDs remain reported and retained for retry. Groups survive bridge reconnects, not world restarts; 128 retained groups, empty receipts expire after ten minutes. query returns max 64; count counts matches; remove despawns matches (players skipped); tag_add/tag_remove require tagName. Non-group operations require entityType, maxDistance+location, closest, or tags. Search origin defaults to the first player.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  async execute(args: {
    op: string;
    entityType?: string;
    x?: number;
    y?: number;
    z?: number;
    maxDistance?: number;
    closest?: number;
    tags?: string[];
    tagName?: string;
    count?: number;
    radius?: number;
    pattern?: "ring" | "grid" | "scatter";
    y_offset?: number;
    owned?: boolean;
    group_id?: string;
    seed?: number;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    if (args.op === "group_query" || args.op === "group_remove") {
      const access = agentContext.getStore()?.access;
      if (!access || access.role !== "admin")
        return this.createErrorResponse("AUTHENTICATION_REQUIRED");
      if (!args.group_id || !z.uuid().safeParse(args.group_id).success)
        return this.createErrorResponse("Valid group_id required");
      try {
        const result = await this.world.entityOp({
          op: args.op,
          owner: `${access.role}:${access.principal}`,
          groupId: args.group_id,
        });
        if (result.statusCode < 0)
          return this.createErrorResponse(result.statusMessage);
        const data = result.data as {
          complete?: boolean;
          removed?: number;
          count: number;
        };
        return {
          success: args.op === "group_query" || data.complete === true,
          message:
            args.op === "group_query"
              ? `Owned group has ${data.count} available entities`
              : `Removed ${data.removed ?? 0} owned entities; cleanup ${data.complete ? "complete" : "incomplete (retain group_id and retry)"}`,
          ...(args.op === "group_remove" && !data.complete
            ? { outcome: "partial" as const, retryable: true }
            : {}),
          data,
        };
      } catch (error) {
        return this.createErrorResponse(
          `Owned group error: ${error instanceof Error ? error.message : String(error)}`,
          error
        );
      }
    }

    if (args.op === "spawn") {
      if (
        !args.entityType ||
        args.count === undefined ||
        args.x === undefined ||
        args.y === undefined ||
        args.z === undefined
      ) {
        return this.createErrorResponse(
          "spawn requires entityType, count, x, y, z"
        );
      }
      return this.spawner.execute({
        ...args,
        entity: args.entityType,
        count: args.count,
        x: args.x,
        y: args.y,
        z: args.z,
      });
    }
    if (
      !["query", "count", "remove", "tag_add", "tag_remove"].includes(args.op)
    )
      return this.createErrorResponse(`Unknown entity operation: ${args.op}`);

    const op = args.op as
      | "query"
      | "count"
      | "remove"
      | "tag_add"
      | "tag_remove";

    const hasFilter =
      !!args.entityType ||
      args.maxDistance !== undefined ||
      args.closest !== undefined ||
      (args.tags?.length ?? 0) > 0;
    if (!hasFilter) {
      return this.createErrorResponse(
        "At least one filter is required (entityType, maxDistance, closest, or tags)."
      );
    }
    if ((op === "tag_add" || op === "tag_remove") && !args.tagName) {
      return this.createErrorResponse(`tagName is required for op '${op}'`);
    }

    const providedCoordinates = [args.x, args.y, args.z].filter(
      (v) => v !== undefined
    ).length;
    if (providedCoordinates > 0 && providedCoordinates < 3) {
      return this.createErrorResponse(
        "Provide all of x, y, z for the entity search origin."
      );
    }
    const location =
      args.x !== undefined && args.y !== undefined && args.z !== undefined
        ? { x: args.x, y: args.y, z: args.z }
        : undefined;

    try {
      const r = await this.world.entityOp({
        op,
        ...(args.entityType ? { entityType: args.entityType } : {}),
        ...(location ? { location } : {}),
        ...(args.maxDistance !== undefined
          ? { maxDistance: args.maxDistance }
          : {}),
        ...(args.closest !== undefined ? { closest: args.closest } : {}),
        ...(args.tags?.length ? { tags: args.tags } : {}),
        ...(args.tagName ? { tagName: args.tagName } : {}),
      });

      if (r.statusCode < 0) {
        return this.createErrorResponse(
          r.statusMessage || "Entity operation failed"
        );
      }

      const data = (r.data ?? {}) as Record<string, unknown>;
      let message: string;
      switch (op) {
        case "query":
          message = `Matched ${Number(data["count"] ?? 0)} entit(y/ies)${
            data["truncated"] ? " (returning first 64)" : ""
          }`;
          break;
        case "count":
          message = `${Number(data["count"] ?? 0)} entit(y/ies) match`;
          break;
        case "remove":
          message = `Removed ${Number(data["removed"] ?? 0)} entit(y/ies)`;
          break;
        case "tag_add":
        case "tag_remove":
          message = `${op === "tag_add" ? "Tagged" : "Untagged"} ${Number(data["affected"] ?? 0)} entit(y/ies)`;
          break;
      }

      return {
        success: true,
        message,
        data: { op, ...data, timestamp: Date.now() },
      };
    } catch (error) {
      return this.createErrorResponse(
        `Entities error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
