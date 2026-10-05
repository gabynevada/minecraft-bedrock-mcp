import { BaseTool } from "../base/tool.js";
import { agentContext } from "../../agent/context.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import { schematicSchema } from "./schematic-schema.js";
import type { BlockSample, Bounds3 } from "../../scan/types.js";
import type { World } from "../../types/minecraft.js";
import {
  SchematicCheckpoints,
  type SchematicCheckpoint,
} from "./schematic-checkpoints.js";
import {
  hasTransform,
  mergeRuntimeStates,
  transformPosition,
  transformStates,
  type SchematicTransform,
} from "./schematic-transform.js";
import { readVolume } from "../../scan/reader.js";
import { exportSchematic, validatePalette } from "../../scan/export.js";
import {
  optimizeBlocks,
  Position,
  Rectangle,
} from "../../utils/block-optimizer.js";
import {
  withLoadedRegion,
  boundsOfRectangles,
} from "../../utils/integration/ensure-loaded.js";
import {
  writeBlockBatches,
  writeVolume,
} from "../../utils/integration/bulk-writes.js";
import { UncertainBlockWriteError } from "../../utils/integration/write-errors.js";

type BlockStates = Record<string, string | number | boolean>;
interface BlockSpec {
  block: string;
  states: BlockStates;
}
const AIR_IDS = new Set([
  "air",
  "minecraft:air",
  "minecraft:cave_air",
  "minecraft:void_air",
]);
function permutationKey(spec: BlockSpec): string {
  return JSON.stringify([
    spec.block,
    Object.entries(spec.states).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

/** A single axis-aligned box in the `regions` input form. */
interface SchematicRegion {
  x: number;
  y: number;
  z: number;
  x2?: number;
  y2?: number;
  z2?: number;
  block: string;
  states?: BlockStates;
}

/** Accepted input shape for the schematic tool. */
interface SchematicArgs {
  action?:
    | "capture"
    | "place"
    | "plan"
    | "checkpoint"
    | "restore"
    | "discard_checkpoint";
  checkpoint_id?: string;
  conflict_policy?: "abort" | "overwrite";
  ttl_seconds?: number;
  transform?: SchematicTransform;
  bounds?: Bounds3;
  origin?: { x?: number; y?: number; z?: number };
  regions?: SchematicRegion[];
  palette?: string[];
  paletteStates?: BlockStates[];
  air_mode?: "skip" | "place";
  size?: number[];
  /** RLE pairs [count, paletteIndex]. */
  voxels?: number[][];
}

/**
 * Schematic placement — build a whole multi-block structure in ONE call.
 *
 * Accepts two input shapes (use exactly one):
 *
 *  - `regions`: array of axis-aligned boxes
 *      `{ x,y,z, x2,y2,z2, block }` (x2/y2/z2 optional → single block)
 *
 *  - palette + RLE voxels (compact, for dense structures):
 *      `palette` (string[]) plus optional `paletteStates` (state maps), `size` [sx,sy,sz],
 *      `voxels` = RLE pairs `[count, paletteIndex]` in x-fastest, then z,
 *      then y order. Empty string / "skip" always preserve existing blocks;
 *      air also preserves by default, but `air_mode: "place"` clears it.
 *
 * All coordinates are world coordinates; an optional `origin` {x,y,z} is
 * added to every coordinate. Voxels are grouped by block, each group is run
 * through the existing block-optimizer (point list → minimal fill boxes),
 * oversized boxes are split to the 32768-block fill limit, and the entire
 * structure is written inside a single temporary ticking area
 * (`withLoadedRegion`) so it succeeds even with no player nearby.
 */
export class SchematicTool extends BaseTool {
  readonly name = "schematic";
  readonly description =
    "Capture/place structures, preview plans, and restore bounded block checkpoints. capture reads bounds (≤32768 cells), returning stateful RLE under data.result for direct round trips. place (default) accepts ordered regions (last wins) or exact palette+paletteStates+size+voxels RLE, ≤2000000 cells. plan accepts the same payload and returns bounds/work/overlaps/top preview without writes. transform mirrors x/z then rotates clockwise 0/90/180/270; runtime defaults and supported orientations are transformed, unsupported states fail. checkpoint captures bounds into a principal-scoped handle (default 300s); pass checkpoint_id on place to track verified post-state. restore requires checkpoint_id and conflict_policy:abort or overwrite; abort refuses changed/uncertain baselines. discard_checkpoint releases a handle. Checkpoints cover block permutations only, never inventories/entities/NBT; conflict checks are not atomic. Operations self-load chunks when needed.";

  private static readonly MAX_FILL = 32768; // Bedrock /fill cap
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "capture",
          "place",
          "plan",
          "checkpoint",
          "restore",
          "discard_checkpoint",
        ],
        description: "Capture, plan, place or manage bounded block checkpoints",
      },
    },
  };
  override readonly nativeInputSchema = schematicSchema;
  private readonly checkpoints = new SchematicCheckpoints();
  private worldEpoch = 0;
  override setWorld(world: World | null): void {
    if (world !== this.world) {
      this.worldEpoch++;
      this.checkpoints.clear();
    }
    super.setWorld(world);
  }

  async execute(input: SchematicArgs): Promise<ToolCallResult> {
    const parsed = this.nativeInputSchema.safeParse(input);
    if (!parsed.success)
      return this.createErrorResponse(
        `Invalid schematic: ${parsed.error.message}`
      );
    const args = parsed.data as SchematicArgs;
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }
    let checkpoint: SchematicCheckpoint | undefined;
    let locked = false;
    try {
      if (args.action === "discard_checkpoint") {
        this.checkpoints.discard(args.checkpoint_id!);
        return { success: true, message: "Checkpoint discarded" };
      }
      if (args.checkpoint_id) {
        checkpoint = this.checkpoints.get(args.checkpoint_id);
        if (checkpoint.busy)
          return {
            success: false,
            message: "Checkpoint is in use",
            outcome: "not_started",
            retryable: false,
          };
        checkpoint.busy = true;
        locked = true;
      }
      if (args.action === "checkpoint") {
        const world = this.world;
        const epoch = this.worldEpoch;
        const observation = await readVolume(world, args.bounds!);
        if (this.worldEpoch !== epoch)
          throw new Error("World changed during checkpoint capture");
        if (!observation.coverage.complete)
          return {
            success: false,
            message: "Checkpoint requires complete block coverage",
            data: { coverage: observation.coverage },
          };
        const entry = this.checkpoints.create(
          observation,
          args.ttl_seconds ?? 300
        );
        return {
          success: true,
          message:
            "Block-permutation checkpoint captured; inventories, entities and NBT are excluded",
          data: {
            checkpoint_id: entry.id,
            expires_at: entry.expiresAt,
            bounds: observation.bounds,
            cells: observation.points.length,
            capture: observation.capture,
            tracked_baseline: "captured",
            atomic: false,
          },
        };
      }
      if (args.action === "restore")
        return await this.restore(checkpoint!, args.conflict_policy!);
      return await this.executePlacement(args, checkpoint);
    } catch (error) {
      return {
        success: false,
        message: `Schematic failed: ${error instanceof Error ? error.message : String(error)}`,
        ...(checkpoint?.uncertain
          ? { outcome: "unknown" as const, retryable: false }
          : { outcome: "not_started" as const, retryable: false }),
      };
    } finally {
      if (checkpoint && locked) checkpoint.busy = false;
    }
  }

  private async executePlacement(
    args: SchematicArgs,
    checkpoint?: SchematicCheckpoint
  ): Promise<ToolCallResult> {
    if (!this.world) return this.createErrorResponse("World not available");
    const world = this.world;
    const epoch = this.worldEpoch;

    if (args.action === "capture") {
      try {
        if (!args.bounds)
          return this.createErrorResponse("Capture bounds required");
        validatePalette(args.palette);
        const observation = await readVolume(world, args.bounds);
        if (this.worldEpoch !== epoch)
          throw new Error("World changed during schematic capture");
        return {
          success: observation.coverage.complete,
          message: `Captured ${observation.coverage.observed}/${observation.coverage.requested} cells${observation.coverage.complete ? "." : `; ${observation.coverage.unknown} unknown cells remain skip.`}`,
          data: {
            action: "capture",
            result: exportSchematic(observation, args.palette),
            coverage: observation.coverage,
            capture: observation.capture,
            bounds: observation.bounds,
          },
        };
      } catch (error) {
        return this.createErrorResponse(
          `Capture failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (args?.bounds !== undefined)
      return this.createErrorResponse("bounds requires action:capture.");

    const origin = args?.origin;
    const ox = Number(origin?.x ?? 0);
    const oy = Number(origin?.y ?? 0);
    const oz = Number(origin?.z ?? 0);

    // Canonical block permutation -> absolute points to set
    const byBlock = new Map<string, { spec: BlockSpec; points: Position[] }>();
    const add = (
      bx: number,
      by: number,
      bz: number,
      block: string,
      states: BlockStates = {}
    ) => {
      const spec = { block, states };
      const key = permutationKey(spec);
      const group = byBlock.get(key);
      const p = { x: Math.floor(bx), y: Math.floor(by), z: Math.floor(bz) };
      if (group) group.points.push(p);
      else byBlock.set(key, { spec, points: [p] });
    };
    const isSkip = (b: string) =>
      !b || b === "skip" || (args.air_mode !== "place" && AIR_IDS.has(b));
    let expandedCells = 0;
    let overlapCells = 0;

    // ---- Parse input ----
    try {
      if (Array.isArray(args.regions) && !args.voxels) {
        const regions = args.regions;
        const finalCells = new Map<
          string,
          { point: Position; spec: BlockSpec }
        >();
        for (const r of regions) {
          const block = this.normalizeBlockId(String(r.block));
          const x1 = Number(r.x) + ox;
          const y1 = Number(r.y) + oy;
          const z1 = Number(r.z) + oz;
          const x2 = (r.x2 !== undefined ? Number(r.x2) : Number(r.x)) + ox;
          const y2 = (r.y2 !== undefined ? Number(r.y2) : Number(r.y)) + oy;
          const z2 = (r.z2 !== undefined ? Number(r.z2) : Number(r.z)) + oz;
          expandedCells +=
            (Math.abs(x2 - x1) + 1) *
            (Math.abs(y2 - y1) + 1) *
            (Math.abs(z2 - z1) + 1);
          for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++)
            for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++)
              for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++)
                finalCells.set(`${x},${y},${z}`, {
                  point: { x, y, z },
                  spec: { block, states: r.states ?? {} },
                });
        }
        overlapCells = expandedCells - finalCells.size;
        // Resolve ordered overlays before material grouping/optimization.
        for (const { point, spec } of finalCells.values())
          add(point.x, point.y, point.z, spec.block, spec.states);
      } else if (
        Array.isArray(args?.palette) &&
        Array.isArray(args?.size) &&
        Array.isArray(args?.voxels)
      ) {
        const palette: string[] = args.palette.map((p) => String(p));
        const dims = args.size.map((n) => Math.floor(Number(n)));
        const sx = dims[0] ?? 0;
        const sy = dims[1] ?? 0;
        const sz = dims[2] ?? 0;
        const total = sx * sy * sz;
        expandedCells = total;
        let idx = 0; // linear index, x fastest, then z, then y
        for (const pair of args.voxels) {
          const count = Math.max(0, Math.floor(Number(pair[0])));
          const pi = Math.floor(Number(pair[1]));
          for (let n = 0; n < count && idx < total; n++, idx++) {
            const raw = palette[pi];
            if (raw === undefined || isSkip(raw)) continue;
            const x = idx % sx;
            const z = Math.floor(idx / sx) % sz;
            const y = Math.floor(idx / (sx * sz));
            add(
              ox + x,
              oy + y,
              oz + z,
              this.normalizeBlockId(raw),
              args.paletteStates?.[pi]
            );
          }
          if (idx >= total) break;
        }
      } else {
        return this.createErrorResponse(
          "Provide either `regions` or `palette`+`size`+`voxels`."
        );
      }
    } catch (e) {
      return this.createErrorResponse(
        `Failed to parse schematic: ${e instanceof Error ? e.message : String(e)}`
      );
    }

    if (byBlock.size === 0) {
      return this.createErrorResponse("Schematic produced no blocks to place.");
    }

    if (hasTransform(args.transform) || checkpoint) {
      if (byBlock.size > 256)
        return this.createErrorResponse(
          "Transformed/checkpointed placements support at most 256 block permutations"
        );
      const sourceBounds =
        args.voxels && args.size
          ? {
              min: { x: ox, y: oy, z: oz },
              max: {
                x: ox + args.size[0]! - 1,
                y: oy + args.size[1]! - 1,
                z: oz + args.size[2]! - 1,
              },
            }
          : this.pointBounds(byBlock);
      const defaults = new Map<string, BlockStates>();
      const groups = [...byBlock.values()];
      byBlock.clear();
      for (const group of groups) {
        let base = defaults.get(group.spec.block);
        if (!base) {
          base = await this.runtimeStates(group.spec.block);
          defaults.set(group.spec.block, base);
        }
        for (const key of Object.keys(group.spec.states))
          if (
            !(key in base) ||
            typeof group.spec.states[key] !== typeof base[key]
          )
            throw new Error(
              `Unknown or incorrectly typed state ${key} on ${group.spec.block}`
            );
        const merged = mergeRuntimeStates(
          group.spec.block,
          base,
          group.spec.states
        );
        const states = hasTransform(args.transform)
          ? transformStates(group.spec.block, merged, args.transform!)
          : merged;
        const spec = { ...group.spec, states };
        const points = hasTransform(args.transform)
          ? group.points.map((point) =>
              transformPosition(point, sourceBounds, args.transform!)
            )
          : group.points;
        if (
          points.some(
            (point) => ![point.x, point.y, point.z].every(Number.isSafeInteger)
          )
        )
          throw new Error("Transformed coordinates exceed safe integer bounds");
        const key = permutationKey(spec);
        const existing = byBlock.get(key);
        if (existing) for (const point of points) existing.points.push(point);
        else byBlock.set(key, { spec, points });
      }
    }

    // ---- Optimize each block group, split oversized boxes ----
    const jobs: Array<{ key: string; spec: BlockSpec; rect: Rectangle }> = [];
    const perBlock: Array<{
      key: string;
      block: string;
      states: BlockStates;
      requested: number;
      fillOps: number;
    }> = [];
    for (const [key, { spec, points }] of byBlock) {
      const opt = optimizeBlocks(points);
      let ops = 0;
      for (const rect of opt.rectangles) {
        for (const piece of this.splitRect(rect)) {
          jobs.push({ key, spec, rect: piece });
          ops++;
        }
      }
      perBlock.push({
        key,
        ...spec,
        requested: opt.originalBlockCount,
        fillOps: ops,
      });
    }

    // Clear known air first, place supporting solids bottom-up, then linked
    // two-high blocks lower-before-upper. Per-state groups must not reorder
    // upper halves ahead of their supporting lower halves.
    const phase = (spec: BlockSpec) =>
      AIR_IDS.has(spec.block)
        ? 0
        : "upper_block_bit" in spec.states
          ? spec.states["upper_block_bit"]
            ? 3
            : 2
          : 1;
    if (
      args.air_mode === "place" ||
      jobs.some((job) => "upper_block_bit" in job.spec.states)
    ) {
      jobs.sort(
        (a, b) => phase(a.spec) - phase(b.spec) || a.rect.from.y - b.rect.from.y
      );
    }

    const allRects = jobs.map((j) => j.rect);
    const bounds = boundsOfRectangles(allRects);
    if (checkpoint && bounds) {
      const expected = checkpoint.original.bounds;
      if (
        bounds.minX < expected.min.x ||
        bounds.maxX > expected.max.x ||
        bounds.minY < expected.min.y ||
        bounds.maxY > expected.max.y ||
        bounds.minZ < expected.min.z ||
        bounds.maxZ > expected.max.z
      )
        return {
          success: false,
          message: "Placement must fit entirely inside its checkpoint bounds",
          outcome: "not_started",
          retryable: false,
        };
      if (checkpoint.uncertain)
        return {
          success: false,
          message:
            "Checkpoint baseline is uncertain; restore with explicit overwrite or create a new checkpoint",
          outcome: "not_started",
          retryable: false,
        };
    }
    if (args.action === "plan")
      return {
        success: true,
        message: "Placement plan only; no blocks written or reserved",
        data: {
          action: "plan",
          bounds,
          expandedCells,
          overlapCells,
          uniqueCells: perBlock.reduce(
            (sum, block) => sum + block.requested,
            0
          ),
          fillOps: jobs.length,
          perBlock: perBlock.map(({ key: _key, ...block }) => block),
          preview: this.preview(byBlock),
          ...(args.transform ? { transform: args.transform } : {}),
          worldValidated: false,
          atomic: false,
        },
      };

    // ---- Place everything inside ONE ticking area ----
    const placed = new Map<string, number>();
    const failures: Array<{ block: string; at: string; error: string }> = [];
    let placementUncertain = false;
    let cancelled = false;
    const operations = jobs.map(({ rect, spec }) => ({
      ...rect,
      blockId: spec.block,
      states: spec.states,
    }));

    const placeAll = async () => {
      // Re-measure any retry rather than accumulating prior partial counts.
      placed.clear();
      failures.length = 0;
      let acknowledged = 0;
      try {
        await writeBlockBatches(
          world,
          operations,
          (receipt, index) => {
            acknowledged = index + 1;
            const { key, spec, rect } = jobs[index]!;
            if (receipt.success) {
              placed.set(
                key,
                (placed.get(key) ?? 0) +
                  (receipt.placed ?? writeVolume(operations[index]!))
              );
            } else if (failures.length < 50) {
              failures.push({
                block: spec.block,
                at: `${rect.from.x},${rect.from.y},${rect.from.z}`,
                error: receipt.error ?? "Block placement failed",
              });
            }
          },
          false,
          () => {
            if (this.worldEpoch !== epoch)
              throw new UncertainBlockWriteError(
                "World changed during schematic placement; subsequent writes stopped"
              );
          }
        );
      } catch (error) {
        if (!(error instanceof UncertainBlockWriteError)) throw error;
        placementUncertain = true;
        const { rect, spec } = jobs[acknowledged]!;
        failures.push({
          block: spec.block,
          at: `${rect.from.x},${rect.from.y},${rect.from.z}`,
          error: error.message,
        });
        // Return acknowledged counts without replaying an unconfirmed batch.
      }
    };

    if (epoch !== this.worldEpoch)
      return {
        success: false,
        message: "World changed before placement",
        outcome: "not_started",
        retryable: false,
      };
    if (checkpoint) checkpoint.uncertain = true;
    try {
      if (bounds) await withLoadedRegion(world, bounds, placeAll);
      else await placeAll();
    } catch (error) {
      cancelled = !!agentContext.getStore()?.signal?.aborted;
      if (!cancelled) placementUncertain = true;
      failures.push({
        block: "",
        at: "",
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const requestedTotal = perBlock.reduce((s, b) => s + b.requested, 0);
    const placedTotal = [...placed.values()].reduce((s, n) => s + n, 0);
    const missing = Math.max(0, requestedTotal - placedTotal);

    let message = `Schematic placed ${placedTotal}/${requestedTotal} blocks across ${byBlock.size} block type(s) in ${jobs.length} fill ops.`;
    if (failures.length > 0) {
      message += ` ${failures.length} fill op(s) failed.`;
    } else if (missing > 0) {
      message += ` ${missing} fewer than requested (pre-existing matching blocks or build-height limits).`;
    }
    if (placementUncertain) {
      message +=
        " A write batch was not acknowledged; additional blocks may have been placed.";
    }

    const result: ToolCallResult = {
      success: failures.length === 0,
      ...(placementUncertain
        ? { outcome: "unknown" as const, retryable: false }
        : cancelled
          ? {
              outcome: "cancelled" as const,
              retryable: false,
              code: "CANCELLED",
            }
          : {}),
      message,
      data: {
        blockTypes: byBlock.size,
        requestedTotal,
        placedTotal,
        missing,
        fillOps: jobs.length,
        bounds: bounds ? { ...bounds } : null,
        perBlock: perBlock.map((b) => ({
          block: b.block,
          states: b.states,
          requested: b.requested,
          placed: placed.get(b.key) ?? 0,
          fillOps: b.fillOps,
        })),
        failures,
        ...(placementUncertain ? { placementUncertain: true } : {}),
      },
    };
    if (checkpoint && result.success) {
      const intended = new Map(
        checkpoint.expected.points.map((point) => [
          this.positionKey(point),
          point,
        ])
      );
      for (const { spec, points } of byBlock.values())
        for (const point of points)
          intended.set(this.positionKey(point), {
            ...point,
            ...spec,
            loaded: true,
          });
      const readback = await readVolume(world, checkpoint.original.bounds);
      const mismatches = readback.points.filter(
        (point) => !this.sameBlock(point, intended.get(this.positionKey(point)))
      );
      if (
        this.worldEpoch !== epoch ||
        !readback.coverage.complete ||
        mismatches.length
      )
        return {
          ...result,
          success: false,
          outcome: "partial",
          retryable: false,
          message:
            "Placement ran but checkpoint verification did not match intended permutations; safe restore baseline remains uncertain",
          data: {
            ...(result.data as Record<string, unknown>),
            checkpoint_id: checkpoint.id,
            verificationMismatches: mismatches.length,
            coverage: readback.coverage,
          },
        };
      checkpoint.expected = readback;
      checkpoint.uncertain = false;
      result.data = {
        ...(result.data as Record<string, unknown>),
        checkpoint_id: checkpoint.id,
        checkpointVerified: true,
        atomic: false,
      };
    }
    return result;
  }

  private positionKey(point: Position): string {
    return `${point.x},${point.y},${point.z}`;
  }

  private sameBlock(actual: BlockSample, expected?: BlockSample): boolean {
    return (
      !!expected &&
      actual.loaded &&
      expected.loaded &&
      actual.block === expected.block &&
      JSON.stringify(
        Object.entries(actual.states).sort(([a], [b]) => a.localeCompare(b))
      ) ===
        JSON.stringify(
          Object.entries(expected.states).sort(([a], [b]) => a.localeCompare(b))
        )
    );
  }

  private async runtimeStates(block: string): Promise<BlockStates> {
    const result = await this.world!.blockQueryOp({
      op: "describe",
      blockType: block,
    });
    const data = result.data as { example?: { states?: unknown } } | undefined;
    const states = data?.example?.states;
    if (
      result.statusCode < 0 ||
      !states ||
      typeof states !== "object" ||
      Array.isArray(states) ||
      Object.values(states).some(
        (value) => !["string", "number", "boolean"].includes(typeof value)
      )
    )
      throw new Error(
        `Runtime defaults unavailable for ${block}; transformation/checkpoint placement refused`
      );
    return states as BlockStates;
  }

  private pointBounds(
    groups: Map<string, { spec: BlockSpec; points: Position[] }>
  ): Bounds3 {
    const min = { x: Infinity, y: Infinity, z: Infinity };
    const max = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const { points } of groups.values())
      for (const point of points) {
        min.x = Math.min(min.x, point.x);
        min.y = Math.min(min.y, point.y);
        min.z = Math.min(min.z, point.z);
        max.x = Math.max(max.x, point.x);
        max.y = Math.max(max.y, point.y);
        max.z = Math.max(max.z, point.z);
      }
    return { min, max };
  }

  private preview(
    groups: Map<string, { spec: BlockSpec; points: Position[] }>
  ) {
    const bounds = this.pointBounds(groups);
    const width = Math.min(32, bounds.max.x - bounds.min.x + 1);
    const depth = Math.min(32, bounds.max.z - bounds.min.z + 1);
    const top = new Map<string, { y: number; symbol: string }>();
    const alphabet =
      "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const legend: Array<{
      symbol: string;
      block: string;
      states: BlockStates;
    }> = [];
    for (const { spec, points } of groups.values()) {
      const symbol = alphabet[legend.length] ?? "?";
      if (legend.length < alphabet.length) legend.push({ symbol, ...spec });
      for (const point of points) {
        if (point.x >= bounds.min.x + width || point.z >= bounds.min.z + depth)
          continue;
        const key = `${point.x},${point.z}`;
        if (!top.has(key) || top.get(key)!.y < point.y)
          top.set(key, { y: point.y, symbol });
      }
    }
    const rows = Array.from({ length: depth }, (_, z) =>
      Array.from(
        { length: width },
        (_, x) =>
          top.get(`${bounds.min.x + x},${bounds.min.z + z}`)?.symbol ?? "."
      ).join("")
    );
    return {
      view: "top",
      origin: bounds.min,
      rows,
      legend,
      truncated:
        width < bounds.max.x - bounds.min.x + 1 ||
        depth < bounds.max.z - bounds.min.z + 1 ||
        groups.size > alphabet.length,
      note: "Highest planned cell per column; +x right, +z down. Dot means no planned cell, ? means omitted legend entry. This is the planned structure, not a world read.",
    };
  }

  private async restore(
    checkpoint: SchematicCheckpoint,
    policy: "abort" | "overwrite"
  ): Promise<ToolCallResult> {
    const world = this.world!;
    const epoch = this.worldEpoch;
    if (checkpoint.uncertain && policy === "abort")
      return {
        success: false,
        message:
          "Checkpoint baseline is uncertain; explicit overwrite is required",
        outcome: "not_started",
        retryable: false,
      };
    const current = await readVolume(world, checkpoint.original.bounds);
    if (this.worldEpoch !== epoch)
      throw new Error("World changed during restore validation");
    if (!current.coverage.complete)
      return {
        success: false,
        message: "Restore requires complete current block coverage",
        outcome: "not_started",
        retryable: false,
        data: { coverage: current.coverage },
      };
    const expected = new Map(
      checkpoint.expected.points.map((point) => [
        this.positionKey(point),
        point,
      ])
    );
    const conflicts = current.points.filter(
      (point) => !this.sameBlock(point, expected.get(this.positionKey(point)))
    );
    if (conflicts.length && policy === "abort")
      return {
        success: false,
        message: `Restore aborted: ${conflicts.length} cells changed since the tracked baseline`,
        outcome: "not_started",
        retryable: false,
        data: {
          checkpoint_id: checkpoint.id,
          conflictCount: conflicts.length,
          conflicts: conflicts.slice(0, 64).map(({ x, y, z }) => ({ x, y, z })),
          atomic: false,
        },
      };
    checkpoint.uncertain = true;
    const result = await this.executePlacement({
      ...exportSchematic(checkpoint.original),
      action: "place",
    });
    if (result.success) {
      const restored = await readVolume(world, checkpoint.original.bounds);
      const original = new Map(
        checkpoint.original.points.map((point) => [
          this.positionKey(point),
          point,
        ])
      );
      if (
        this.worldEpoch !== epoch ||
        !restored.coverage.complete ||
        restored.points.some(
          (point) =>
            !this.sameBlock(point, original.get(this.positionKey(point)))
        )
      )
        return {
          ...result,
          success: false,
          outcome: "partial",
          retryable: false,
          message:
            "Restore ran but readback differs from captured block permutations; checkpoint remains uncertain",
        };
      checkpoint.expected = restored;
      checkpoint.uncertain = false;
    }
    return {
      ...result,
      data: {
        ...(result.data as Record<string, unknown>),
        checkpoint_id: checkpoint.id,
        conflict_policy: policy,
        conflictCount: conflicts.length,
        verified: !checkpoint.uncertain,
        atomic: false,
      },
    };
  }

  /** Split a box into pieces each within the Bedrock /fill volume limit. */
  private splitRect(rect: Rectangle): Rectangle[] {
    const vol =
      (Math.abs(rect.to.x - rect.from.x) + 1) *
      (Math.abs(rect.to.y - rect.from.y) + 1) *
      (Math.abs(rect.to.z - rect.from.z) + 1);
    if (vol <= SchematicTool.MAX_FILL) return [rect];

    const dx = Math.abs(rect.to.x - rect.from.x) + 1;
    const dy = Math.abs(rect.to.y - rect.from.y) + 1;
    const dz = Math.abs(rect.to.z - rect.from.z) + 1;
    const minX = Math.min(rect.from.x, rect.to.x);
    const minY = Math.min(rect.from.y, rect.to.y);
    const minZ = Math.min(rect.from.z, rect.to.z);

    // Split along the longest axis, recurse.
    if (dx >= dy && dx >= dz) {
      const mid = minX + Math.floor(dx / 2) - 1;
      return [
        ...this.splitRect({
          from: { x: minX, y: minY, z: minZ },
          to: { x: mid, y: minY + dy - 1, z: minZ + dz - 1 },
        }),
        ...this.splitRect({
          from: { x: mid + 1, y: minY, z: minZ },
          to: { x: minX + dx - 1, y: minY + dy - 1, z: minZ + dz - 1 },
        }),
      ];
    } else if (dy >= dx && dy >= dz) {
      const mid = minY + Math.floor(dy / 2) - 1;
      return [
        ...this.splitRect({
          from: { x: minX, y: minY, z: minZ },
          to: { x: minX + dx - 1, y: mid, z: minZ + dz - 1 },
        }),
        ...this.splitRect({
          from: { x: minX, y: mid + 1, z: minZ },
          to: { x: minX + dx - 1, y: minY + dy - 1, z: minZ + dz - 1 },
        }),
      ];
    } else {
      const mid = minZ + Math.floor(dz / 2) - 1;
      return [
        ...this.splitRect({
          from: { x: minX, y: minY, z: minZ },
          to: { x: minX + dx - 1, y: minY + dy - 1, z: mid },
        }),
        ...this.splitRect({
          from: { x: minX, y: minY, z: mid + 1 },
          to: { x: minX + dx - 1, y: minY + dy - 1, z: minZ + dz - 1 },
        }),
      ];
    }
  }
}
