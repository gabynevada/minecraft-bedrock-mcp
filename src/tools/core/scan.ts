import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { withLoadedRegion } from "../../utils/integration/ensure-loaded.js";
import { optimizeBlocks, Position } from "../../utils/block-optimizer.js";
import { SCAN_LIMITS } from "../../utils/constants/scan-limits.js";

/**
 * Area-understanding tool.
 *
 * Bedrock exposes no bulk block-read, so this tool reads the world with the
 * only cheap primitives available:
 *
 *  - `heightmap` — `getTopSolidBlock` per column (1 call/column). Cheap.
 *    Returns the surface-Y grid: footprint, extent, roofline. RUN THIS FIRST.
 *  - `column`    — non-destructive vertical readback of one x/z column.
 *  - `probe`     — non-destructive voxel readback of a bounded box. Output is
 *    schematic-compatible (palette+size+voxels and an optimized regions form)
 *    so it round-trips straight back into the `schematic` tool, plus a rich
 *    `cells` list carrying each block's permutation states.
 *
 * Readback uses the scripting block-query path (`Dimension.getBlock`): one
 * structural call per cell, no commands, full block state captured. It is
 * NON-DESTRUCTIVE (never writes).
 *
 * `palette` is optional and advisory: if supplied it filters the output to
 * blocks of interest (cells outside it are treated as skip/unknown); if
 * omitted, every non-air cell is reported with its real block id and states.
 */
export class ScanTool extends BaseTool {
  readonly name = "scan";
  readonly description =
    "Understand an existing area so it can be modified. Actions: heightmap(cheap surface-Y grid: footprint/extent/roofline — run first), column(non-destructive vertical readback of one x/z column), probe(bounded non-destructive voxel readback; output feeds straight into the `schematic` tool and includes per-cell block states). Uses the scripting block-query path (no commands); captures full block state (stair facing, log axis, etc.). palette is optional — supply it to filter to blocks of interest, omit it to capture every non-air block.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Scan action to perform",
        enum: ["heightmap", "column", "probe", "sequence"],
      },
      x: { type: "number", description: "Min/start X coordinate" },
      y: { type: "number", description: "Min Y (probe); start Y (column)" },
      z: { type: "number", description: "Min/start Z coordinate" },
      x2: { type: "number", description: "Max X coordinate (heightmap/probe)" },
      y2: { type: "number", description: "Max Y (probe); end Y (column)" },
      z2: { type: "number", description: "Max Z coordinate (heightmap/probe)" },
      y_max: {
        type: "number",
        description: "heightmap: Y to start scanning down from (default 320)",
        minimum: -64,
        maximum: 320,
      },
      palette: {
        type: "array",
        description:
          "Optional advisory filter (probe/column): if supplied, only these block ids are reported (others become skip/unknown); if omitted, every non-air block is reported.",
        items: { type: "string", description: "Block id" },
      },
      steps: {
        type: "array",
        description:
          'Array of scan actions for sequence. Each step has a "type" field and relevant parameters.',
      },
    },
    required: ["action"],
  };

  async execute(args: {
    action: string;
    x?: number;
    y?: number;
    z?: number;
    x2?: number;
    y2?: number;
    z2?: number;
    y_max?: number;
    palette?: string[];
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    try {
      const { action } = args;
      let result: ToolCallData | undefined;
      let message: string;

      switch (action) {
        case "heightmap": {
          if (
            args.x === undefined ||
            args.z === undefined ||
            args.x2 === undefined ||
            args.z2 === undefined
          ) {
            return this.createErrorResponse("heightmap requires x, z, x2, z2");
          }
          const r = await this.heightmap(
            args.x,
            args.z,
            args.x2,
            args.z2,
            args.y_max ?? 320
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          result = r.data;
          message = `Heightmap scanned ${r.data.columns.length} columns`;
          break;
        }

        case "column": {
          if (
            args.x === undefined ||
            args.z === undefined ||
            args.y === undefined ||
            args.y2 === undefined
          ) {
            return this.createErrorResponse("column requires x, z, y, y2");
          }
          const r = await this.probeRegion(
            args.x,
            args.y,
            args.z,
            args.x,
            args.y2,
            args.z,
            args.palette
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          const cells = r.points.map((p) => ({
            y: p.y,
            block: p.block,
            states: p.states,
          }));
          result = {
            x: args.x,
            z: args.z,
            cells,
            stats: r.stats,
          };
          message = `Column scanned ${cells.length} cells, ${r.stats.matched} matched`;
          break;
        }

        case "probe": {
          if (
            args.x === undefined ||
            args.y === undefined ||
            args.z === undefined ||
            args.x2 === undefined ||
            args.y2 === undefined ||
            args.z2 === undefined
          ) {
            return this.createErrorResponse(
              "probe requires x, y, z, x2, y2, z2"
            );
          }
          const r = await this.probeRegion(
            args.x,
            args.y,
            args.z,
            args.x2,
            args.y2,
            args.z2,
            args.palette
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          result = this.toSchematicOutput(
            args.x,
            args.y,
            args.z,
            args.x2,
            args.y2,
            args.z2,
            r.points,
            r.stats
          );
          message = `Probed ${r.stats.cells} cells in ${r.stats.scanCalls} block-query calls; ${r.stats.matched} matched, ${r.stats.unknown} unknown`;
          break;
        }

        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence action"
            );
          }
          return await this.executeSequence(args.steps as SequenceStep[]);

        default:
          return { success: false, message: `Unknown action: ${action}` };
      }

      return {
        success: true,
        message,
        data: {
          action,
          ...(result !== undefined ? { result } : {}),
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Scan error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Max columns sent per blockQueryOp heightmap batch call. */
  private static readonly HEIGHTMAP_BATCH = 256;

  /** Cheap surface-Y sweep via batched blockQueryOp heightmap calls. */
  private async heightmap(
    x: number,
    z: number,
    x2: number,
    z2: number,
    yMax: number
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        data: {
          bounds: { x: number; z: number; x2: number; z2: number };
          columns: Array<{
            x: number;
            z: number;
            y: number | null;
            blockName: string | null;
          }>;
        };
      }
  > {
    const minX = Math.min(x, x2);
    const maxX = Math.max(x, x2);
    const minZ = Math.min(z, z2);
    const maxZ = Math.max(z, z2);
    const cols = (maxX - minX + 1) * (maxZ - minZ + 1);
    if (cols > SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS) {
      return {
        ok: false,
        error: `Heightmap area too large (${cols} columns, max ${SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS}). Shrink the x/z bounds.`,
      };
    }

    const allCoords: Array<{ x: number; z: number }> = [];
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cz = minZ; cz <= maxZ; cz++) {
        allCoords.push({ x: cx, z: cz });
      }
    }

    const columns: Array<{
      x: number;
      z: number;
      y: number | null;
      blockName: string | null;
    }> = [];

    const sweep = async () => {
      for (let i = 0; i < allCoords.length; i += ScanTool.HEIGHTMAP_BATCH) {
        const batch = allCoords.slice(i, i + ScanTool.HEIGHTMAP_BATCH);
        const res = await this.world!.blockQueryOp({
          op: "heightmap",
          columns: batch,
          yMax,
        });
        if (res.statusCode < 0) {
          throw new Error(res.statusMessage || "heightmap batch failed");
        }
        const data = (res.data ?? {}) as {
          columns?: Array<{
            x: number;
            z: number;
            y: number | null;
            blockName: string | null;
          }>;
        };
        for (const col of data.columns ?? []) {
          columns.push(col);
        }
      }
    };

    await withLoadedRegion(
      this.world!,
      { minX, minY: -64, minZ, maxX, maxY: yMax, maxZ },
      sweep
    );

    return {
      ok: true,
      data: { bounds: { x: minX, z: minZ, x2: maxX, z2: maxZ }, columns },
    };
  }

  /** Air-equivalent block ids treated as "no block" (schematic skip). */
  private static readonly AIR_IDS = new Set([
    "minecraft:air",
    "minecraft:cave_air",
    "minecraft:void_air",
  ]);

  /** Locations sent per blockQueryOp scan call (matches the pack cap). */
  private static readonly SCAN_BATCH = 64;

  /**
   * Non-destructive voxel readback of a box via the scripting block-query
   * path. One structural `getBlock` per cell (batched), no commands, full
   * permutation state captured. `palette` is an optional advisory filter:
   * when supplied, cells whose block id is outside it are reported as
   * `block: null` (schematic skip); when omitted, every non-air cell is
   * reported with its real id and states.
   */
  private async probeRegion(
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number,
    palette?: string[]
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        points: Array<
          Position & {
            block: string | null;
            states: Record<string, string | number | boolean>;
          }
        >;
        stats: {
          cells: number;
          scanCalls: number;
          matched: number;
          unknown: number;
        };
      }
  > {
    if (
      !this.validateCoordinates(x, y, z) ||
      !this.validateCoordinates(x2, y2, z2)
    ) {
      return {
        ok: false,
        error: "Invalid coordinates. Y must be between -64 and 320.",
      };
    }
    if (palette && palette.length > SCAN_LIMITS.MAX_PALETTE) {
      return {
        ok: false,
        error: `Palette too large (${palette.length}, max ${SCAN_LIMITS.MAX_PALETTE}). Trim the candidate list.`,
      };
    }

    const minX = Math.min(x, x2);
    const maxX = Math.max(x, x2);
    const minY = Math.min(y, y2);
    const maxY = Math.max(y, y2);
    const minZ = Math.min(z, z2);
    const maxZ = Math.max(z, z2);
    const cells = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);

    if (cells > SCAN_LIMITS.MAX_PROBE_CELLS) {
      return {
        ok: false,
        error: `Region too large (${cells} cells, max ${SCAN_LIMITS.MAX_PROBE_CELLS}). Run 'heightmap' first to find the footprint, then probe a smaller box.`,
      };
    }

    const filter =
      palette && palette.length > 0
        ? new Set(palette.map((b) => this.normalizeBlockId(b)))
        : null;

    // x-fastest, then z, then y — matches the schematic voxel ordering.
    const coords: Position[] = [];
    for (let py = minY; py <= maxY; py++) {
      for (let pz = minZ; pz <= maxZ; pz++) {
        for (let px = minX; px <= maxX; px++) {
          coords.push({ x: px, y: py, z: pz });
        }
      }
    }

    const points: Array<
      Position & {
        block: string | null;
        states: Record<string, string | number | boolean>;
      }
    > = [];
    let scanCalls = 0;
    let matched = 0;

    const sweep = async () => {
      for (let i = 0; i < coords.length; i += ScanTool.SCAN_BATCH) {
        const batch = coords.slice(i, i + ScanTool.SCAN_BATCH);
        scanCalls++;
        const res = await this.world!.blockQueryOp({
          op: "scan",
          locations: batch,
        });
        if (res.statusCode < 0) {
          throw new Error(res.statusMessage || "block-query scan failed");
        }
        const data = (res.data ?? {}) as {
          blocks?: Array<{
            x: number;
            y: number;
            z: number;
            block: string;
            states: Record<string, string | number | boolean>;
          }>;
        };
        for (const b of data.blocks ?? []) {
          const isAir = ScanTool.AIR_IDS.has(b.block);
          const outside = filter ? !filter.has(b.block) : false;
          const keep = !isAir && !outside;
          if (keep) matched++;
          points.push({
            x: b.x,
            y: b.y,
            z: b.z,
            block: keep ? b.block : null,
            states: keep ? b.states : {},
          });
        }
        if (scanCalls % 4 === 0) await this.delay(0.005);
      }
    };

    await withLoadedRegion(
      this.world!,
      { minX, minY, minZ, maxX, maxY, maxZ },
      sweep
    );

    return {
      ok: true,
      points,
      stats: {
        cells,
        scanCalls,
        matched,
        unknown: cells - matched,
      },
    };
  }

  /** Cap on the rich per-cell `cells` list echoed alongside the schematic. */
  private static readonly MAX_ECHOED_CELLS = 4096;

  /**
   * Convert probed points into schematic-compatible output:
   * a palette + size + RLE voxels grid (x-fastest, then z, then y) plus an
   * optimized `regions` form (both round-trip into the `schematic` tool) and
   * a rich `cells` list carrying each kept block's permutation states.
   */
  private toSchematicOutput(
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number,
    points: Array<
      Position & {
        block: string | null;
        states: Record<string, string | number | boolean>;
      }
    >,
    stats: {
      cells: number;
      scanCalls: number;
      matched: number;
      unknown: number;
    }
  ): ToolCallData {
    const minX = Math.min(x, x2);
    const minY = Math.min(y, y2);
    const minZ = Math.min(z, z2);
    const sx = Math.abs(x2 - x) + 1;
    const sy = Math.abs(y2 - y) + 1;
    const sz = Math.abs(z2 - z) + 1;

    // Palette index 0 is the skip marker ("" → schematic leaves block as-is).
    const palette: string[] = [""];
    const paletteIndex = new Map<string, number>();
    const idxOf = (block: string | null): number => {
      if (!block) return 0;
      const existing = paletteIndex.get(block);
      if (existing !== undefined) return existing;
      const i = palette.length;
      palette.push(block);
      paletteIndex.set(block, i);
      return i;
    };

    // Linear lookup so we can emit RLE in the canonical voxel order.
    const at = new Map<string, string | null>();
    for (const p of points) at.set(`${p.x},${p.y},${p.z}`, p.block);

    const voxels: Array<[number, number]> = [];
    let runIdx = -1;
    let runCount = 0;
    for (let vy = minY; vy < minY + sy; vy++) {
      for (let vz = minZ; vz < minZ + sz; vz++) {
        for (let vx = minX; vx < minX + sx; vx++) {
          const block = at.get(`${vx},${vy},${vz}`) ?? null;
          const pi = idxOf(block);
          if (pi === runIdx) {
            runCount++;
          } else {
            if (runCount > 0) voxels.push([runCount, runIdx]);
            runIdx = pi;
            runCount = 1;
          }
        }
      }
    }
    if (runCount > 0) voxels.push([runCount, runIdx]);

    // Optimized regions form (omitted if it would be too large to echo).
    const byBlock = new Map<string, Position[]>();
    for (const p of points) {
      if (!p.block) continue;
      const arr = byBlock.get(p.block);
      if (arr) arr.push({ x: p.x, y: p.y, z: p.z });
      else byBlock.set(p.block, [{ x: p.x, y: p.y, z: p.z }]);
    }
    const regions: Array<{
      x: number;
      y: number;
      z: number;
      x2: number;
      y2: number;
      z2: number;
      block: string;
    }> = [];
    let regionsTruncated = false;
    for (const [block, pts] of byBlock) {
      for (const rect of optimizeBlocks(pts).rectangles) {
        if (regions.length >= SCAN_LIMITS.MAX_ECHOED_REGIONS) {
          regionsTruncated = true;
          break;
        }
        regions.push({
          x: rect.from.x,
          y: rect.from.y,
          z: rect.from.z,
          x2: rect.to.x,
          y2: rect.to.y,
          z2: rect.to.z,
          block,
        });
      }
      if (regionsTruncated) break;
    }

    // Rich per-cell list (states passthrough). Capped so a big probe can't
    // token-bomb; schematic round-trip uses palette/voxels/regions, not this.
    const kept = points.filter((p) => p.block);
    const cellsTruncated = kept.length > ScanTool.MAX_ECHOED_CELLS;
    const cellStates = kept
      .slice(0, ScanTool.MAX_ECHOED_CELLS)
      .map((p) => ({
        x: p.x,
        y: p.y,
        z: p.z,
        block: p.block,
        states: p.states,
      }));

    return {
      // Feed `{ palette, size, voxels, origin }` straight to the schematic tool.
      origin: { x: minX, y: minY, z: minZ },
      palette,
      size: [sx, sy, sz],
      voxels,
      ...(regionsTruncated ? {} : { regions }),
      regionsTruncated,
      ...(cellsTruncated ? {} : { cells: cellStates }),
      cellsTruncated,
      stats,
    };
  }

  /**
   * Scan-specific sequence step execution.
   *
   * @protected
   * @override
   */
  protected override async executeSequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    if (step.type === "wait") {
      return await super.executeSequenceStep(step, index);
    }

    const scanArgs: Parameters<ScanTool["execute"]>[0] = {
      action: step.type,
      ...(typeof step.x === "number" ? { x: step.x } : {}),
      ...(typeof step.y === "number" ? { y: step.y } : {}),
      ...(typeof step.z === "number" ? { z: step.z } : {}),
      ...(typeof step.x2 === "number" ? { x2: step.x2 } : {}),
      ...(typeof step.y2 === "number" ? { y2: step.y2 } : {}),
      ...(typeof step.z2 === "number" ? { z2: step.z2 } : {}),
      ...(typeof step.y_max === "number" ? { y_max: step.y_max } : {}),
      ...(Array.isArray(step.palette)
        ? { palette: step.palette as string[] }
        : {}),
      ...(Array.isArray(step.steps)
        ? { steps: step.steps as SequenceStep[] }
        : {}),
    };
    return await this.execute(scanArgs);
  }
}
