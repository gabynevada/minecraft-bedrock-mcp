import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema, type Property } from "../../types.js";
import { z } from "zod";
import { SchemaToZodConverter } from "../../utils/schema-converter.js";
import type { Bounds3 } from "../../scan/types.js";
import { readVolume } from "../../scan/reader.js";
import { exportSchematic, validatePalette } from "../../scan/export.js";
import { bounds3Schema } from "../../scan/schema.js";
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
  action?: "capture" | "place";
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
    "Capture or place a whole structure. action:capture reads exact inclusive bounds {min,max} (≤32768 cells) and returns origin, palette, paletteStates, size, voxels, regions and air_mode under data.result; unknown cells remain skip. Optional palette filters capture output. action:place (default) accepts regions or palette+paletteStates+size+voxels RLE relative to optional origin. Keep capture paletteStates and air_mode to preserve orientations and known air. Both operations self-load chunks when needed.";

  private static readonly MAX_FILL = 32768; // Bedrock /fill cap
  private static readonly MAX_REGIONS = 8000;
  private static readonly MAX_VOXELS = 2_000_000;

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description:
          "capture reads a region; place writes a schematic (default).",
        enum: ["capture", "place"],
      },
      bounds: {
        ...z.toJSONSchema(bounds3Schema),
        description:
          "Exact inclusive integer min/max corners (capture). Y -64..319.",
      } as unknown as Property,
      origin: {
        type: "object",
        description:
          "Optional offset added to every coordinate (default 0,0,0)",
        properties: {
          x: { type: "number", description: "X offset" },
          y: { type: "number", description: "Y offset" },
          z: { type: "number", description: "Z offset" },
        },
      },
      regions: {
        type: "array",
        description: "Boxes to place. Omit x2/y2/z2 for a single block.",
        items: {
          type: "object",
          description: "One box {x,y,z,x2,y2,z2,block}",
          properties: {
            x: { type: "number", description: "Box corner X" },
            y: { type: "number", description: "Box corner Y" },
            z: { type: "number", description: "Box corner Z" },
            x2: { type: "number", description: "Opposite corner X (optional)" },
            y2: { type: "number", description: "Opposite corner Y (optional)" },
            z2: { type: "number", description: "Opposite corner Z (optional)" },
            block: {
              type: "string",
              description: "Block id to fill the box with",
            },
            states: {
              type: "object",
              description:
                "Block permutation states (preserves orientation, axis, slab half, etc.)",
            },
          },
          required: ["x", "y", "z", "block"],
        },
      },
      palette: {
        type: "array",
        description:
          "Place: block ID per voxel index (empty string/skip preserve, air obeys air_mode). Capture: optional output filter of at most 24 block IDs.",
        items: { type: "string", description: "Block id or skip marker" },
      },
      paletteStates: {
        type: "array",
        description:
          "Permutation states per palette index; same block id may occupy several indices with different states.",
        items: {
          type: "object",
          description: "Block permutation state names and values",
        },
      },
      air_mode: {
        type: "string",
        enum: ["skip", "place"],
        description:
          "Voxel air handling: skip (legacy default) preserves existing blocks; place clears known air. Empty string and skip always preserve. Capture exports place for exact copies.",
      },
      size: {
        type: "array",
        description: "Voxel grid size [sx, sy, sz]",
        items: { type: "number", description: "dimension" },
      },
      voxels: {
        type: "array",
        description:
          "RLE pairs [count, paletteIndex], x-fastest then z then y.",
        items: {
          type: "array",
          description: "A [count, paletteIndex] pair",
          items: { type: "number", description: "count or paletteIndex" },
        },
      },
    },
    required: [],
  };

  override readonly nativeInputSchema = z.union([
    z
      .object({
        action: z.literal("capture"),
        bounds: bounds3Schema,
        palette: z
          .array(z.string().regex(/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/))
          .max(24)
          .optional(),
      })
      .strict(),
    z
      .object(new SchemaToZodConverter().convert(this.inputSchema))
      .omit({ bounds: true })
      .extend({ action: z.literal("place").optional() }),
  ]);

  async execute(args: SchematicArgs): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    if (
      args?.action !== undefined &&
      args.action !== "capture" &&
      args.action !== "place"
    )
      return this.createErrorResponse("action must be capture or place.");
    if (args?.action === "capture") {
      try {
        const parsed = this.nativeInputSchema.safeParse(args);
        if (!parsed.success)
          return this.createErrorResponse(parsed.error.message);
        if (!args.bounds)
          return this.createErrorResponse(
            "capture requires bounds {min:{x,y,z},max:{x,y,z}}"
          );
        if (
          [
            args.origin,
            args.regions,
            args.paletteStates,
            args.air_mode,
            args.size,
            args.voxels,
          ].some((value) => value !== undefined)
        )
          return this.createErrorResponse(
            "capture accepts only bounds and optional palette; do not mix placement arguments."
          );
        validatePalette(args.palette);
        const observation = await readVolume(this.world, args.bounds);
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

    // ---- Parse input ----
    try {
      if (Array.isArray(args?.regions)) {
        const regions = args.regions;
        if (regions.length > SchematicTool.MAX_REGIONS) {
          return this.createErrorResponse(
            `Too many regions (${regions.length}). Max ${SchematicTool.MAX_REGIONS}.`
          );
        }
        for (const r of regions) {
          const block = this.normalizeBlockId(String(r.block));
          const x1 = Number(r.x) + ox;
          const y1 = Number(r.y) + oy;
          const z1 = Number(r.z) + oz;
          const x2 = (r.x2 !== undefined ? Number(r.x2) : Number(r.x)) + ox;
          const y2 = (r.y2 !== undefined ? Number(r.y2) : Number(r.y)) + oy;
          const z2 = (r.z2 !== undefined ? Number(r.z2) : Number(r.z)) + oz;
          for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++)
            for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++)
              for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++)
                add(x, y, z, block, r.states);
        }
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
        if (sx <= 0 || sy <= 0 || sz <= 0) {
          return this.createErrorResponse(
            "size must be three positive numbers"
          );
        }
        const total = sx * sy * sz;
        if (total > SchematicTool.MAX_VOXELS) {
          return this.createErrorResponse(
            `Voxel volume too large (${total}). Max ${SchematicTool.MAX_VOXELS}.`
          );
        }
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

    // ---- Place everything inside ONE ticking area ----
    const placed = new Map<string, number>();
    const failures: Array<{ block: string; at: string; error: string }> = [];
    let placementUncertain = false;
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
          this.world!,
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
          false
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

    if (bounds) {
      await withLoadedRegion(this.world, bounds, placeAll);
    } else {
      await placeAll();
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

    return {
      success: failures.length === 0 && placedTotal > 0,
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
