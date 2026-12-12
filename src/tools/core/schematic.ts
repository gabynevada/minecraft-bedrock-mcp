import { readExportVolume } from "../../scan/shared-export.js";
import { BaseTool } from "../base/tool.js";
import { agentContext } from "../../agent/context.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import { schematicSchema } from "./schematic-schema.js";
import type { Bounds3 } from "../../scan/types.js";
import type { World } from "../../types/minecraft.js";
import {
  SchematicCheckpoints,
  differences,
  restoreSelection,
  type SchematicCheckpoint,
} from "./schematic-checkpoints.js";
import {
  hasTransform,
  mergeRuntimeStates,
  transformPosition,
  transformVoxelGrid,
  transformStates,
  type SchematicTransform,
} from "./schematic-transform.js";
import { readBatches } from "../../utils/bounded-reads.js";
import { volumeIndex, volumePosition } from "../../scan/grid.js";
import { readPackedVolume } from "../../scan/reader.js";
import { exportSchematic, validatePalette } from "../../scan/export.js";
import {
  calculateVolume,
  consumeGrid,
  optimizeBlocks,
  Position,
  Rectangle,
} from "../../utils/block-optimizer.js";
import {
  withWriteRegion,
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

interface BlockGroup {
  spec: BlockSpec;
  slot: number;
  boxes: Rectangle[];
}

function orderedBox(a: Position, b: Position): Rectangle {
  return {
    from: {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      z: Math.min(a.z, b.z),
    },
    to: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
  };
}

interface MaterialBox {
  spec: BlockSpec;
  rect: Rectangle;
}

/** Every cell between consecutive cuts has the same ordered set of covering
 * regions. Resolve and optimize once per interval rather than once per block.
 * Regions are inclusive so their upper cuts are one past the last cell. */
function compressRegions<T extends { rect: Rectangle }>(regions: T[]) {
  const axis = (key: keyof Position) => {
    const cuts = [
      ...new Set(
        regions.flatMap(({ rect }) => [rect.from[key], rect.to[key] + 1])
      ),
    ].sort((a, b) => a - b);
    const index = new Map(cuts.map((value, i) => [value, i]));
    return { cuts, index };
  };
  const x = axis("x"),
    y = axis("y"),
    z = axis("z");
  const compress = (p: Position, end: number) => ({
    x: x.index.get(p.x + end)! - end,
    y: y.index.get(p.y + end)! - end,
    z: z.index.get(p.z + end)! - end,
  });
  const expand = (p: Position, end: number) => ({
    x: x.cuts[p.x + end]! - end,
    y: y.cuts[p.y + end]! - end,
    z: z.cuts[p.z + end]! - end,
  });
  return {
    regions: regions.map((region) => ({
      ...region,
      rect: {
        from: compress(region.rect.from, 0),
        to: compress(region.rect.to, 1),
      },
    })),
    expand: (rect: Rectangle) => ({
      from: expand(rect.from, 0),
      to: expand(rect.to, 1),
    }),
  };
}

/** A contiguous x/z/y interval has at most two partial rows, two
 * partial layers and a rectangular stack of whole layers. */
function addRun(
  boxes: Rectangle[],
  start: number,
  end: number,
  width: number,
  layer: number,
  point: (index: number) => Position
) {
  while (start < end) {
    let next: number;
    if (start % layer === 0 && end - start >= layer) next = end - (end % layer);
    else if (start % width === 0 && end - start >= width)
      next = Math.min(end - (end % width), start + layer - (start % layer));
    else next = Math.min(end, start + width - (start % width));
    boxes.push({ from: point(start), to: point(next - 1) });
    start = next;
  }
}

/** Runs do not overlap. Merge adjacent pieces after transforming coordinates
 * and resolving any aliases so the greedy fill order stays X/Y/Z. */
function mergeRunBoxes(boxes: Rectangle[]): Rectangle[] {
  if (boxes.length < 2) return boxes;
  const grid = compressRegions(boxes.map((rect) => ({ rect })));
  const points: Position[] = [];
  for (const {
    rect: { from, to },
  } of grid.regions)
    for (let x = from.x; x <= to.x; x++)
      for (let y = from.y; y <= to.y; y++)
        for (let z = from.z; z <= to.z; z++) points.push({ x, y, z });
  return optimizeBlocks(points).rectangles.map(grid.expand);
}

/** Keep isolated boxes intact. Bound pairwise work on fragmented inputs.
 * Overlays need last-wins resolution and touching like materials can coalesce
 * in the point optimizer, including after merging runtime defaults. */
function independentBoxes(regions: MaterialBox[]): boolean {
  if (regions.length > 256) return false;
  for (let i = 0; i < regions.length; i++) {
    const { spec, rect: a } = regions[i]!;
    for (let j = 0; j < i; j++) {
      const { spec: other, rect: b } = regions[j]!;
      const gap = spec.block === other.block ? 1 : 0;
      if (
        a.from.x <= b.to.x + gap &&
        b.from.x <= a.to.x + gap &&
        a.from.y <= b.to.y + gap &&
        b.from.y <= a.to.y + gap &&
        a.from.z <= b.to.z + gap &&
        b.from.z <= a.to.z + gap
      )
        return false;
    }
  }
  return true;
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
  format?: "full" | "rle";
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
 * added to every coordinate. Independent cuboids stay compact. Fragmented
 * RLE uses a palette grid, and ordered overlays use compressed coordinates. Then
 * oversized boxes are split to the 32768-block fill limit, and the entire
 * structure is written inside a single temporary ticking area
 * (`withLoadedRegion`) so it succeeds even with no player nearby.
 */
export class SchematicTool extends BaseTool {
  readonly name = "schematic";
  readonly description =
    "Capture/place structures, preview plans, and restore bounded block checkpoints. capture reads bounds (≤32768 cells), returning stateful RLE under data.result for direct round trips. Use format:rle to omit advisory cells and regions. place (default) accepts ordered regions (last wins) or exact palette+paletteStates+size+voxels RLE, ≤2000000 cells. plan accepts the same payload and returns bounds/work/overlaps/top preview without writes. transform mirrors x/z then rotates clockwise 0/90/180/270; runtime defaults and supported orientations are transformed, unsupported states fail. checkpoint captures bounds into a principal-scoped handle (default 300s); pass checkpoint_id on place to track verified post-state. restore requires checkpoint_id and conflict_policy:abort or overwrite; abort refuses changed/uncertain baselines. discard_checkpoint releases a handle. Checkpoints cover block permutations only, never inventories/entities/NBT; conflict checks are not atomic. Operations self-load chunks when needed.";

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
  // The runtime registry belongs to one connected world. Cache only
  // successful lookups, never a caller's cancellable in-flight request.
  private readonly registryDefaults = new Map<string, BlockStates>();
  private worldEpoch = 0;
  override setWorld(world: World | null): void {
    if (world !== this.world) {
      this.worldEpoch++;
      this.checkpoints.clear();
      this.registryDefaults.clear();
    }
    super.setWorld(world);
  }

  async execute(input: SchematicArgs): Promise<ToolCallResult> {
    const parsed = this.nativeInputSchema.safeParse(input);
    if (!parsed.success)
      return this.createErrorResponse(
        `Invalid schematic: ${parsed.error.message}`
      );
    return this.executeParsed(parsed.data as SchematicArgs);
  }

  protected override async executeParsed(
    args: SchematicArgs
  ): Promise<ToolCallResult> {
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
        const observation = await readPackedVolume(world, args.bounds!);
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
            cells: observation.indices.length,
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
        const observation = await readExportVolume(world, args.bounds);
        if (this.worldEpoch !== epoch)
          throw new Error("World changed during schematic capture");
        return {
          success: observation.coverage.complete,
          message: `Captured ${observation.coverage.observed}/${observation.coverage.requested} cells${observation.coverage.complete ? "." : `; ${observation.coverage.unknown} unknown cells remain skip.`}`,
          data: {
            action: "capture",
            result: exportSchematic(observation, args.palette, args.format),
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

    const byBlock = new Map<string, BlockGroup>();
    const groupFor = (spec: BlockSpec) => {
      const key = permutationKey(spec);
      let group = byBlock.get(key);
      if (!group) {
        group = { spec, slot: byBlock.size + 1, boxes: [] };
        byBlock.set(key, group);
      }
      return group;
    };
    const isSkip = (b: string) =>
      !b || b === "skip" || (args.air_mode !== "place" && AIR_IDS.has(b));
    let expandedCells = 0;
    let resolvedOverlaps = false;
    let dense:
      | { grid: Uint32Array; size: [number, number, number] }
      | undefined;

    // ---- Parse input ----
    try {
      if (Array.isArray(args.regions) && !args.voxels) {
        const regions = args.regions.map((r) => {
          const spec = {
            block: this.normalizeBlockId(r.block),
            states: r.states ?? {},
          };
          const rect = orderedBox(
            { x: r.x + ox, y: r.y + oy, z: r.z + oz },
            {
              x: (r.x2 ?? r.x) + ox,
              y: (r.y2 ?? r.y) + oy,
              z: (r.z2 ?? r.z) + oz,
            }
          );
          expandedCells += calculateVolume(rect);
          return { spec, rect };
        });
        if (independentBoxes(regions)) {
          for (const { spec, rect } of regions) groupFor(spec).boxes.push(rect);
        } else {
          // Resolve last-wins overlaps in source space. Only surviving
          // materials need runtime validation, including after rotation.
          const compressed = compressRegions(regions);
          resolvedOverlaps = true;
          const finalCells = new Map<
            string,
            { point: Position; spec: BlockSpec }
          >();
          for (const {
            spec,
            rect: { from, to },
          } of compressed.regions) {
            for (let x = from.x; x <= to.x; x++)
              for (let y = from.y; y <= to.y; y++)
                for (let z = from.z; z <= to.z; z++)
                  finalCells.set(`${x},${y},${z}`, {
                    point: { x, y, z },
                    spec,
                  });
          }
          const points = new Map<BlockGroup, Position[]>();
          for (const { point, spec } of finalCells.values()) {
            const group = groupFor(spec);
            const list = points.get(group);
            if (list) list.push(point);
            else points.set(group, [point]);
          }
          for (const [group, list] of points)
            group.boxes = optimizeBlocks(list).rectangles.map(
              compressed.expand
            );
        }
      } else if (
        Array.isArray(args?.palette) &&
        Array.isArray(args?.size) &&
        Array.isArray(args?.voxels)
      ) {
        const [sx, sy, sz] = args.size as [number, number, number];
        expandedCells = sx * sy * sz;
        const point = (i: number) => ({
          x: ox + (i % sx),
          y: oy + Math.floor(i / (sx * sz)),
          z: oz + (Math.floor(i / sx) % sz),
        });
        // Highly fragmented input already has work proportional to its volume.
        // Keep one slot per cell instead of a point object and string key.
        if (args.voxels.length > 1 && args.voxels.length * 4 > expandedCells)
          dense = { grid: new Uint32Array(expandedCells), size: [sx, sy, sz] };
        const paletteGroups: BlockGroup[] = [];
        let idx = 0; // x fastest, then z, then y
        for (const pair of args.voxels) {
          const start = idx;
          idx += pair[0]!;
          const pi = pair[1]!;
          const raw = args.palette[pi]!;
          if (isSkip(raw)) continue;
          const group = (paletteGroups[pi] ??= groupFor({
            block: this.normalizeBlockId(raw),
            states: args.paletteStates?.[pi] ?? {},
          }));
          if (dense) dense.grid.fill(group.slot, start, idx);
          else addRun(group.boxes, start, idx, sx, sx * sz, point);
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
          : this.boxBounds(byBlock);
      const defaults = new Map<string, BlockStates>();
      const groups = [...byBlock.values()];
      const materials = [...new Set(groups.map(({ spec }) => spec.block))];
      const missing = materials.filter((block) => {
        const cached = this.registryDefaults.get(block);
        if (cached) defaults.set(block, cached);
        return !cached;
      });
      await readBatches(
        missing,
        1,
        async ([block]) => {
          if (this.worldEpoch !== epoch)
            throw new Error("World changed before schematic lookup");
          const states = await this.runtimeStates(world, block!);
          if (this.worldEpoch !== epoch)
            throw new Error("World changed during schematic lookup");
          if (this.registryDefaults.size >= 512)
            this.registryDefaults.delete(
              this.registryDefaults.keys().next().value!
            );
          this.registryDefaults.set(block!, states);
          defaults.set(block!, states);
          return true;
        },
        { scope: world }
      );
      if (this.worldEpoch !== epoch)
        throw new Error("World changed during schematic lookup");
      const slots = dense && new Uint32Array(groups.length + 1);
      byBlock.clear();
      for (const group of groups) {
        const base = defaults.get(group.spec.block)!;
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
        const target = groupFor({ block: group.spec.block, states });
        const convert = (p: Position) => {
          if (!hasTransform(args.transform)) return p;
          const transformed = transformPosition(
            p,
            sourceBounds,
            args.transform!
          );
          if (
            ![transformed.x, transformed.y, transformed.z].every(
              Number.isSafeInteger
            )
          )
            throw new Error(
              "Transformed coordinates exceed safe integer bounds"
            );
          return transformed;
        };
        if (slots) slots[group.slot] = target.slot;
        for (const { from, to } of group.boxes)
          target.boxes.push(orderedBox(convert(from), convert(to)));
      }
      if (dense && slots)
        dense = transformVoxelGrid(
          dense.grid,
          dense.size,
          args.transform ?? {},
          slots
        );
    }

    // Re-optimize in destination axis order when rotation or runtime
    // defaults can change which neighboring boxes coalesce.
    if (dense) {
      const groups = [...byBlock.values()];
      consumeGrid(dense.grid, dense.size, (slot, x, y, z, x2, y2, z2) => {
        const to = { x: ox + x2, y: oy + y2, z: oz + z2 };
        if (!Number.isSafeInteger(to.x) || !Number.isSafeInteger(to.z))
          throw new Error("Transformed coordinates exceed safe integer bounds");
        groups[slot - 1]!.boxes.push({
          from: { x: ox + x, y: oy + y, z: oz + z },
          to,
        });
      });
    } else if (
      args.voxels ||
      (resolvedOverlaps && (hasTransform(args.transform) || checkpoint))
    )
      for (const group of byBlock.values())
        group.boxes = mergeRunBoxes(group.boxes);

    // ---- Optimize each block group, split oversized boxes ----
    const jobs: Array<{ key: string; spec: BlockSpec; rect: Rectangle }> = [];
    const perBlock: Array<{
      key: string;
      block: string;
      states: BlockStates;
      requested: number;
      fillOps: number;
    }> = [];
    for (const [key, { spec, boxes }] of byBlock) {
      if (!dense && args.action !== "plan")
        boxes.sort(
          (a, b) =>
            a.from.x - b.from.x || a.from.y - b.from.y || a.from.z - b.from.z
        );
      let requested = 0;
      let ops = 0;
      for (const rect of boxes) {
        const volume = calculateVolume(rect);
        requested += volume;
        if (volume <= SchematicTool.MAX_FILL) {
          if (args.action !== "plan") jobs.push({ key, spec, rect });
          ops++;
        } else {
          const pieces = this.splitRect(rect);
          ops += pieces.length;
          if (args.action !== "plan")
            for (const piece of pieces) jobs.push({ key, spec, rect: piece });
        }
      }
      perBlock.push({
        key,
        ...spec,
        requested,
        fillOps: ops,
      });
    }

    const { min, max } = this.boxBounds(byBlock);
    const bounds = {
      minX: min.x,
      minY: min.y,
      minZ: min.z,
      maxX: max.x,
      maxY: max.y,
      maxZ: max.z,
    };
    if (checkpoint) {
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
    if (args.action === "plan") {
      const uniqueCells = perBlock.reduce(
        (sum, block) => sum + block.requested,
        0
      );
      return {
        success: true,
        message: "Placement plan only; no blocks written or reserved",
        data: {
          action: "plan",
          bounds,
          expandedCells,
          overlapCells: args.voxels ? 0 : expandedCells - uniqueCells,
          uniqueCells,
          fillOps: perBlock.reduce((sum, block) => sum + block.fillOps, 0),
          perBlock: perBlock.map(({ key: _key, ...block }) => block),
          preview: this.preview(byBlock, { min, max }),
          ...(args.transform ? { transform: args.transform } : {}),
          worldValidated: false,
          atomic: false,
        },
      };
    }

    // Clear air, place supports bottom-up, then lower halves and bed feet
    // before their partners, regardless of the order of palette entries.
    const phase = ({ block, states }: BlockSpec) => {
      if (AIR_IDS.has(block)) return 0;
      const second = states.upper_block_bit ?? states.head_piece_bit;
      if (second === undefined) return 1;
      return second ? 3 : 2;
    };
    if (args.air_mode === "place" || jobs.some((job) => phase(job.spec) > 1)) {
      jobs.sort(
        (a, b) => phase(a.spec) - phase(b.spec) || a.rect.from.y - b.rect.from.y
      );
    }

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

    const placeAll = async (requireLoaded = false) => {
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
          },
          requireLoaded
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
      await withWriteRegion(world, bounds, operations, placeAll);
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
        bounds,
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
      // Overlay the intended edits on a private copy. Never mutate the
      // captured baseline before full readback confirms the placement.
      const expected = checkpoint.expected;
      const intended = {
        ...expected,
        indices: expected.indices.slice(),
        palette: [...expected.palette],
      };
      const slots = new Map<string, number>();
      for (const {
        key,
        spec,
        rect: { from, to },
      } of jobs) {
        let slot = slots.get(key);
        if (!slot) {
          slot = intended.palette.push(spec);
          slots.set(key, slot);
        }
        for (let y = from.y; y <= to.y; y++)
          for (let z = from.z; z <= to.z; z++) {
            const start = volumeIndex(intended.bounds, from.x, y, z);
            intended.indices.fill(slot, start, start + to.x - from.x + 1);
          }
      }
      const readback = await readPackedVolume(world, expected.bounds);
      const mismatches = differences(readback, intended);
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

  private async runtimeStates(
    world: World,
    block: string
  ): Promise<BlockStates> {
    const result = await world.blockQueryOp({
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

  private boxBounds(groups: Map<string, BlockGroup>): Bounds3 {
    const min = { x: Infinity, y: Infinity, z: Infinity };
    const max = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const { boxes } of groups.values())
      for (const { from, to } of boxes) {
        min.x = Math.min(min.x, from.x);
        min.y = Math.min(min.y, from.y);
        min.z = Math.min(min.z, from.z);
        max.x = Math.max(max.x, to.x);
        max.y = Math.max(max.y, to.y);
        max.z = Math.max(max.z, to.z);
      }
    return { min, max };
  }

  private preview(groups: Map<string, BlockGroup>, bounds: Bounds3) {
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
    for (const { spec, boxes } of groups.values()) {
      const symbol = alphabet[legend.length] ?? "?";
      if (legend.length < alphabet.length) legend.push({ symbol, ...spec });
      const mark = (x: number, y: number, z: number) => {
        if (x >= bounds.min.x + width || z >= bounds.min.z + depth) return;
        const key = `${x},${z}`;
        if (!top.has(key) || top.get(key)!.y < y) top.set(key, { y, symbol });
      };
      // Only top faces intersecting the preview can contribute.
      for (const { from, to } of boxes)
        for (let x = from.x; x <= to.x && x < bounds.min.x + width; x++)
          for (let z = from.z; z <= to.z && z < bounds.min.z + depth; z++)
            mark(x, to.y, z);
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
    const current = await readPackedVolume(world, checkpoint.original.bounds);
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
    const conflicts = differences(current, checkpoint.expected);
    if (conflicts.length && policy === "abort")
      return {
        success: false,
        message: `Restore aborted: ${conflicts.length} cells changed since the tracked baseline`,
        outcome: "not_started",
        retryable: false,
        data: {
          checkpoint_id: checkpoint.id,
          conflictCount: conflicts.length,
          conflicts: conflicts
            .slice(0, 64)
            .map((i) => volumePosition(current.bounds, i)),
          atomic: false,
        },
      };
    // A new or fully restored checkpoint already uses the original baseline.
    const changes =
      checkpoint.expected === checkpoint.original
        ? conflicts
        : differences(current, checkpoint.original);
    if (!changes.length) {
      // The fresh conflict check already proved the entire original grid.
      checkpoint.expected = checkpoint.original;
      checkpoint.uncertain = false;
      return {
        success: true,
        message: "Checkpoint already matches the world.",
        data: {
          checkpoint_id: checkpoint.id,
          conflict_policy: policy,
          conflictCount: conflicts.length,
          verified: true,
          atomic: false,
          blockTypes: 0,
          requestedTotal: 0,
          placedTotal: 0,
          missing: 0,
          fillOps: 0,
          bounds: null,
          perBlock: [],
          failures: [],
        },
      };
    }
    const selected = restoreSelection(checkpoint.original, current, changes);
    checkpoint.uncertain = true;
    const result = await this.executePlacement({
      ...exportSchematic(selected, undefined, "rle"),
      action: "place",
    });
    if (result.success) {
      const restored = await readPackedVolume(
        world,
        checkpoint.original.bounds
      );
      if (
        this.worldEpoch !== epoch ||
        !restored.coverage.complete ||
        differences(restored, checkpoint.original).length
      )
        return {
          ...result,
          success: false,
          outcome: "partial",
          retryable: false,
          message:
            "Restore ran but readback differs from captured block permutations; checkpoint remains uncertain",
        };
      checkpoint.expected = checkpoint.original;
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
