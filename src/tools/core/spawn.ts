import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import {
  withLoadedRegion,
  RegionBounds,
} from "../../utils/integration/ensure-loaded.js";

/**
 * Bulk entity spawning tool.
 *
 * One MCP call fans out N `summon` commands server-side (via the throttled
 * batch executor) instead of the caller issuing dozens of individual
 * execute_command calls. Entities are arranged around a center point using a
 * ring, grid, or scatter pattern.
 *
 * `summon` silently no-ops in unloaded chunks, so a wave spawned away from any
 * player would otherwise vanish. The batch is wrapped in a temporary ticking
 * area covering the spawn footprint (the same `withLoadedRegion` guard the
 * building tools and the raw `batch` tool use). Best-effort: if the ticking
 * area can't be added the spawn still runs.
 */
export class SpawnTool extends BaseTool {
  readonly name = "spawn";
  readonly description =
    "Bulk-spawn entities in one call. Summons `count` of `entity` arranged around a center point (ring/grid/scatter). Replaces issuing many individual summon commands. Example: spawn 60 zombies in a ring of radius 8 around (100,64,200).";

  /** Hard safety cap to avoid accidentally crashing the server. */
  private static readonly MAX_COUNT = 200;

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      entity: {
        type: "string",
        description:
          "Entity id to summon (e.g. zombie, creeper, minecraft:ravager)",
      },
      count: {
        type: "number",
        description: `How many to spawn (1-${SpawnTool.MAX_COUNT}; values above are clamped)`,
      },
      x: { type: "number", description: "Center X coordinate" },
      y: { type: "number", description: "Center Y coordinate" },
      z: { type: "number", description: "Center Z coordinate" },
      radius: {
        type: "number",
        description: "Spread radius in blocks around the center (default 6)",
      },
      pattern: {
        type: "string",
        description: "Placement pattern around the center",
        enum: ["ring", "grid", "scatter"],
      },
      y_offset: {
        type: "number",
        description:
          "Vertical offset added to center Y for every entity (default 0)",
      },
    },
    required: ["entity", "count", "x", "y", "z"],
  };

  async execute(args: {
    entity: string;
    count: number;
    x: number;
    y: number;
    z: number;
    radius?: number;
    pattern?: "ring" | "grid" | "scatter";
    y_offset?: number;
  }): Promise<ToolCallResult> {
    const { entity } = args;

    if (!entity || typeof entity !== "string") {
      return this.createErrorResponse("entity is required");
    }
    if (args.x === undefined || args.y === undefined || args.z === undefined) {
      return this.createErrorResponse(
        "Center coordinates (x, y, z) are required"
      );
    }

    const requested = Math.floor(args.count ?? 0);
    if (!Number.isFinite(requested) || requested < 1) {
      return this.createErrorResponse("count must be a positive number");
    }
    const count = Math.min(requested, SpawnTool.MAX_COUNT);
    const clamped = count < requested;

    const radius = args.radius !== undefined ? Math.max(0, args.radius) : 6;
    const pattern = args.pattern ?? "ring";
    const yOffset = args.y_offset ?? 0;

    const cx = args.x;
    const cy = args.y + yOffset;
    const cz = args.z;

    const points = this.layout(pattern, count, cx, cy, cz, radius);

    const commands = points.map((p) => `summon ${entity} ${p.x} ${p.y} ${p.z}`);

    // Keep the spawn footprint chunk-loaded for the duration of the batch so
    // a wave summoned away from any player actually appears. stopOnError=false:
    // a partial wave is still useful; report the tally.
    const runBatch = () => this.executeBatch(commands, false);
    const bounds = SpawnTool.boundsOf(points);
    const batch =
      this.world && bounds
        ? await withLoadedRegion(this.world, bounds, runBatch)
        : await runBatch();

    const data: Record<string, unknown> =
      batch.data && typeof batch.data === "object"
        ? (batch.data as Record<string, unknown>)
        : {};
    const successful =
      typeof data.successful === "number"
        ? data.successful
        : batch.success
          ? count
          : 0;
    const failed =
      typeof data.failed === "number" ? data.failed : batch.success ? 0 : count;

    let message = `Spawned ${successful}/${count} ${entity} (${pattern}, radius ${radius}) around (${cx}, ${cy}, ${cz}).`;
    if (failed > 0) {
      message += ` ${failed} failed (likely unloaded chunk or invalid entity).`;
    }
    if (clamped) {
      message += ` NOTE: requested ${requested} clamped to safety cap ${SpawnTool.MAX_COUNT}.`;
    }

    return {
      success: successful > 0,
      message,
      data: {
        entity,
        requested,
        spawned: successful,
        failed,
        pattern,
        radius,
        center: { x: cx, y: cy, z: cz },
      },
    };
  }

  /** Axis-aligned bounding box of the spawn points (null if none). */
  private static boundsOf(
    points: Array<{ x: number; y: number; z: number }>
  ): RegionBounds | null {
    if (points.length === 0) return null;
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const p of points) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      minZ = Math.min(minZ, p.z);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
      maxZ = Math.max(maxZ, p.z);
    }
    return { minX, minY, minZ, maxX, maxY, maxZ };
  }

  /** Compute integer spawn positions for the requested pattern. */
  private layout(
    pattern: string,
    count: number,
    cx: number,
    cy: number,
    cz: number,
    radius: number
  ): Array<{ x: number; y: number; z: number }> {
    const pts: Array<{ x: number; y: number; z: number }> = [];

    if (radius === 0 || count === 1) {
      for (let i = 0; i < count; i++) {
        pts.push({ x: Math.floor(cx), y: Math.floor(cy), z: Math.floor(cz) });
      }
      return pts;
    }

    if (pattern === "grid") {
      const side = Math.ceil(Math.sqrt(count));
      const step = Math.max(1, Math.floor((radius * 2) / side));
      const start = -Math.floor(side / 2);
      let placed = 0;
      for (let gx = 0; gx < side && placed < count; gx++) {
        for (let gz = 0; gz < side && placed < count; gz++) {
          pts.push({
            x: Math.floor(cx + (start + gx) * step),
            y: Math.floor(cy),
            z: Math.floor(cz + (start + gz) * step),
          });
          placed++;
        }
      }
      return pts;
    }

    if (pattern === "scatter") {
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * radius;
        pts.push({
          x: Math.floor(cx + Math.cos(ang) * r),
          y: Math.floor(cy),
          z: Math.floor(cz + Math.sin(ang) * r),
        });
      }
      return pts;
    }

    // default: ring (evenly spaced on a circle)
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2;
      pts.push({
        x: Math.floor(cx + Math.cos(ang) * radius),
        y: Math.floor(cy),
        z: Math.floor(cz + Math.sin(ang) * radius),
      });
    }
    return pts;
  }
}
