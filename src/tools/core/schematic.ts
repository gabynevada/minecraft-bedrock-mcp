import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import {
  optimizeBlocks,
  Position,
  Rectangle,
} from "../../utils/block-optimizer.js";
import {
  withLoadedRegion,
  boundsOfRectangles,
  isBenignZeroFill,
} from "../../utils/integration/ensure-loaded.js";

/** A single axis-aligned box in the `regions` input form. */
interface SchematicRegion {
  x: number;
  y: number;
  z: number;
  x2?: number;
  y2?: number;
  z2?: number;
  block: string;
}

/** Accepted input shape for the schematic tool. */
interface SchematicArgs {
  origin?: { x?: number; y?: number; z?: number };
  regions?: SchematicRegion[];
  palette?: string[];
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
 *      `palette` (string[]), `size` [sx,sy,sz],
 *      `voxels` = RLE pairs `[count, paletteIndex]` in x-fastest, then z,
 *      then y order. A palette entry of "" / "air" / "skip" leaves the
 *      existing block untouched.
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
    "Place a whole multi-block structure in ONE call. Provide `regions` (array of {x,y,z,x2,y2,z2,block} boxes) or a `palette`+`size`+`voxels` RLE grid. Coordinates are world coords plus optional `origin`. Self-loads chunks and returns a per-block placement summary. Use this instead of hundreds of fill/setblock calls.";

  private static readonly MAX_FILL = 32768; // Bedrock /fill cap
  private static readonly MAX_REGIONS = 8000;
  private static readonly MAX_VOXELS = 2_000_000;

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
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
          },
          required: ["x", "y", "z", "block"],
        },
      },
      palette: {
        type: "array",
        description:
          'Block id per index for the voxel form. "" / "air" / "skip" means leave existing block.',
        items: { type: "string", description: "Block id or skip marker" },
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

  async execute(args: SchematicArgs): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    const origin = args?.origin;
    const ox = Number(origin?.x ?? 0);
    const oy = Number(origin?.y ?? 0);
    const oz = Number(origin?.z ?? 0);

    // block id -> list of absolute points to set
    const byBlock = new Map<string, Position[]>();
    const add = (bx: number, by: number, bz: number, block: string) => {
      const arr = byBlock.get(block);
      const p = { x: Math.floor(bx), y: Math.floor(by), z: Math.floor(bz) };
      if (arr) arr.push(p);
      else byBlock.set(block, [p]);
    };
    const isSkip = (b: string) =>
      !b || b === "air" || b === "minecraft:air" || b === "skip";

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
                add(x, y, z, block);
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
            add(ox + x, oy + y, oz + z, this.normalizeBlockId(raw));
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
    const jobs: Array<{ block: string; rect: Rectangle }> = [];
    const perBlock: Array<{
      block: string;
      requested: number;
      fillOps: number;
    }> = [];
    for (const [block, points] of byBlock) {
      const opt = optimizeBlocks(points);
      let ops = 0;
      for (const rect of opt.rectangles) {
        for (const piece of this.splitRect(rect)) {
          jobs.push({ block, rect: piece });
          ops++;
        }
      }
      perBlock.push({ block, requested: opt.originalBlockCount, fillOps: ops });
    }

    const allRects = jobs.map((j) => j.rect);
    const bounds = boundsOfRectangles(allRects);

    // ---- Place everything inside ONE ticking area ----
    const placed = new Map<string, number>();
    const failures: Array<{ block: string; at: string; error: string }> = [];

    const placeAll = async () => {
      for (const { block, rect } of jobs) {
        try {
          const single =
            rect.from.x === rect.to.x &&
            rect.from.y === rect.to.y &&
            rect.from.z === rect.to.z;
          if (single) {
            await this.world!.setBlock(rect.from, block);
            placed.set(block, (placed.get(block) ?? 0) + 1);
          } else {
            const n = await this.world!.fillBlocks(rect.from, rect.to, block);
            const vol =
              (Math.abs(rect.to.x - rect.from.x) + 1) *
              (Math.abs(rect.to.y - rect.from.y) + 1) *
              (Math.abs(rect.to.z - rect.from.z) + 1);
            placed.set(
              block,
              (placed.get(block) ?? 0) + (typeof n === "number" ? n : vol)
            );
          }
        } catch (err) {
          // "0 blocks filled" = blocks already correct: benign no-op,
          // not a failure (count 0 placed, keep going).
          if (isBenignZeroFill(err)) {
            continue;
          }
          if (failures.length < 50) {
            failures.push({
              block,
              at: `${rect.from.x},${rect.from.y},${rect.from.z}`,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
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
          requested: b.requested,
          placed: placed.get(b.block) ?? 0,
          fillOps: b.fillOps,
        })),
        failures,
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
