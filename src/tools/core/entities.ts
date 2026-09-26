import { SpawnTool } from "./spawn.js";
import type { World } from "../../types/minecraft.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";

/**
 * Entity query / filter / mutate tool backed by Dimension.getEntities.
 * At least one filter is required so an LLM cannot enumerate the whole
 * dimension; query results are capped at 64 entities pack-side.
 */
export class EntitiesTool extends BaseTool {
  readonly name = "entities";
  private readonly spawner = new SpawnTool();
  override setSocketBEInstances(world: World | null): void {
    super.setSocketBEInstances(world);
    this.spawner.setSocketBEInstances(world);
  }
  override setCommandExecutor(
    executor: (command: string) => Promise<ToolCallResult>
  ): void {
    super.setCommandExecutor(executor);
    this.spawner.setCommandExecutor(executor);
  }
  readonly description =
    "Query/filter/operate on entities via the scripting API. Ops: spawn(bulk entities in ring/grid/scatter; requires entityType,count,x,y,z; optional radius,pattern,y_offset), query(matched entities: id/typeId/location/nameTag, max 64), count(number only), remove(despawn matched, players skipped), tag_add/tag_remove(apply/remove a tag to matched). Filters (composable, ≥1 required): entityType, maxDistance+location, closest, tags. location defaults to the first player when a radius/closest filter is set.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation to perform",
        enum: ["query", "count", "remove", "tag_add", "tag_remove", "spawn"],
      },
      entityType: {
        type: "string",
        description:
          "Entity type id filter, e.g. minecraft:zombie, minecraft:item",
      },
      x: { type: "number", description: "Center X (search origin)" },
      y: { type: "number", description: "Center Y (search origin)" },
      z: { type: "number", description: "Center Z (search origin)" },
      count: {
        type: "number",
        description: "spawn: entity count (1-200)",
        minimum: 1,
        maximum: 200,
      },
      radius: {
        type: "number",
        description: "spawn: spread radius (default 6)",
        minimum: 0,
      },
      pattern: {
        type: "string",
        description: "spawn: placement pattern (default ring)",
        enum: ["ring", "grid", "scatter"],
      },
      y_offset: {
        type: "number",
        description: "spawn: offset from center Y (default 0)",
      },
      maxDistance: {
        type: "number",
        description: "Search radius in blocks from the center",
        minimum: 0,
      },
      closest: {
        type: "number",
        description: "Limit to the N nearest entities to the center",
        minimum: 1,
      },
      tags: {
        type: "array",
        description: "Entity must have ALL listed tags",
        items: { type: "string", description: "Tag" },
      },
      tagName: {
        type: "string",
        description: "Tag to add/remove (required for tag_add/tag_remove)",
      },
    },
    required: ["op"],
  };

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
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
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
      return {
        success: false,
        message: `Entities error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
