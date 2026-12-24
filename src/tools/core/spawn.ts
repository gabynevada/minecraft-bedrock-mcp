import type { World } from "../../types/minecraft.js";
import { failureDetails } from "../../transport/pack-errors.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { agentContext } from "../../agent/context.js";
import { PackTaskError } from "../../transport/pack-errors.js";
import { toolInputMetadata } from "../schema-helpers.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import {
  withLoadedWrite,
  RegionBounds,
} from "../../utils/integration/ensure-loaded.js";

const inputFields = {
  entity: z
    .string()
    .describe("Entity id to summon (e.g. zombie, creeper, minecraft:ravager)"),
  count: z
    .number()
    .describe("How many to spawn (1-200; values above are clamped)"),
  x: z.number().describe("Center X coordinate"),
  y: z.number().describe("Center Y coordinate"),
  z: z.number().describe("Center Z coordinate"),
  radius: z
    .number()
    .describe("Spread radius in blocks around the center (default 6)")
    .optional(),
  pattern: z
    .enum(["ring", "grid", "scatter"])
    .describe("Placement pattern around the center")
    .optional(),
  y_offset: z
    .number()
    .describe("Vertical offset added to center Y for every entity (default 0)")
    .optional(),
  owned: z
    .boolean()
    .describe("Capture exact entity IDs in an owned cleanup group")
    .optional(),
  seed: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .describe("Deterministic scatter seed")
    .optional(),
};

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
 * area covering the spawn footprint (the same loaded-region guard the
 * building tools and the raw `batch` tool use). Best-effort: if the ticking
 * area can't be added the spawn still runs.
 */
export class SpawnTool extends BaseTool {
  readonly name = "spawn";
  readonly description =
    "Bulk-spawn entities in one call. Summons `count` of `entity` arranged around a center point (ring/grid/scatter). Replaces issuing many individual summon commands. Example: spawn 60 zombies in a ring of radius 8 around (100,64,200).";

  override readonly nativeInputSchema = z.object(inputFields);
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  async execute(args: Parameters<SpawnService["execute"]>[0]) {
    return new SpawnService(this.world, (commands) =>
      this.executeBatch(commands, false)
    ).execute(args);
  }
}

export class SpawnService {
  constructor(
    private readonly world: World | null,
    private readonly run: (commands: string[]) => Promise<ToolCallResult>
  ) {}
  private createErrorResponse(
    message: string,
    error?: unknown
  ): ToolCallResult {
    return { success: false, message, ...failureDetails(error) };
  }
  /** Hard safety cap to avoid accidentally crashing the server. */
  private static readonly MAX_COUNT = 200;

  async execute(args: {
    entity: string;
    count: number;
    x: number;
    y: number;
    z: number;
    radius?: number;
    pattern?: "ring" | "grid" | "scatter";
    y_offset?: number;
    owned?: boolean;
    seed?: number;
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
    const count = Math.min(requested, SpawnService.MAX_COUNT);
    const clamped = count < requested;

    const radius = args.radius !== undefined ? Math.max(0, args.radius) : 6;
    const pattern = args.pattern ?? "ring";
    const yOffset = args.y_offset ?? 0;

    const cx = args.x;
    const cy = args.y + yOffset;
    const cz = args.z;

    const points = this.layout(pattern, count, cx, cy, cz, radius, args.seed);

    if (args.owned) {
      const access = agentContext.getStore()?.access;
      if (!access || access.role !== "admin")
        return this.createErrorResponse(
          "AUTHENTICATION_REQUIRED: owned entity groups require administrator credentials"
        );
      if (!this.world) return this.createErrorResponse("World not available");
      const groupId = randomUUID();
      const bounds = SpawnService.boundsOf(points)!;
      try {
        const result = await withLoadedWrite(this.world, bounds, () =>
          this.world!.entityOp({
            op: "spawn_owned",
            owner: `${access.role}:${access.principal}`,
            groupId,
            entityType: entity.includes(":") ? entity : `minecraft:${entity}`,
            positions: points,
          }).catch((error: unknown) => {
            if (error instanceof PackTaskError) throw error;
            throw new PackTaskError(
              `Owned spawn acknowledgement unavailable: ${String(error)}`,
              "unknown",
              "OWNED_SPAWN_UNCERTAIN"
            );
          })
        );
        if (result.statusCode < 0)
          return {
            ...this.createErrorResponse(result.statusMessage),
            outcome: "unknown",
            retryable: false,
            data: { group_id: groupId },
          };
        const data = result.data as { spawned: number; failures: unknown[] };
        return {
          success: data.spawned > 0 && data.failures.length === 0,
          message: `Spawned ${data.spawned}/${count} ${entity} in owned group ${groupId}. Retain group_id for exact cleanup.`,
          ...(data.failures.length
            ? { outcome: "partial" as const, retryable: false }
            : {}),
          data: {
            ...data,
            requested,
            pattern,
            radius,
            ...(args.seed !== undefined ? { seed: args.seed } : {}),
          },
        };
      } catch (error) {
        const failure = this.createErrorResponse(
          `Owned spawn error: ${error instanceof Error ? error.message : String(error)}`,
          error
        );
        return {
          ...failure,
          outcome: failure.outcome ?? "unknown",
          retryable: failure.retryable ?? false,
          data: { group_id: groupId },
        };
      }
    }

    const commands = points.map((p) => `summon ${entity} ${p.x} ${p.y} ${p.z}`);

    // Keep the spawn footprint chunk-loaded for the duration of the batch so
    // a wave summoned away from any player actually appears. stopOnError=false:
    // a partial wave is still useful; report the tally.
    const runBatch = () => this.run(commands);
    const bounds = SpawnService.boundsOf(points);
    let batch: ToolCallResult;
    try {
      batch =
        this.world && bounds
          ? await withLoadedWrite(this.world, bounds, runBatch)
          : await runBatch();
    } catch (error) {
      return this.createErrorResponse(
        `Spawn error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }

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

    if (
      batch.outcome === "unknown" ||
      batch.outcome === "not_started" ||
      batch.outcome === "cancelled"
    ) {
      return {
        ...batch,
        success: false,
        retryable: batch.outcome === "not_started" && batch.retryable === true,
        data: {
          ...data,
          entity,
          requested,
          spawned: successful,
          pattern,
          radius,
        },
      };
    }
    let message = `Spawned ${successful}/${count} ${entity} (${pattern}, radius ${radius}) around (${cx}, ${cy}, ${cz}).`;
    if (failed > 0) {
      message += ` ${failed} failed (likely unloaded chunk or invalid entity).`;
    }
    if (clamped) {
      message += ` NOTE: requested ${requested} clamped to safety cap ${SpawnService.MAX_COUNT}.`;
    }

    return {
      success: batch.success && successful === count,
      ...(!batch.success || successful !== count
        ? { outcome: "partial" as const, retryable: false }
        : {}),
      message,
      data: {
        ...data,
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
    radius: number,
    seed?: number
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
      let state = seed ?? 0;
      const random =
        seed === undefined
          ? Math.random
          : () => {
              state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
              return state / 0x100000000;
            };
      for (let i = 0; i < count; i++) {
        const ang = random() * Math.PI * 2;
        const r = Math.sqrt(random()) * radius;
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
