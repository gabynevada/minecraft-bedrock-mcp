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
 *  - `column`    — non-destructive vertical probe of one x/z column against a
 *    candidate palette. Cheap drill for sampling wall/material composition.
 *  - `probe`     — non-destructive voxel readback of a bounded box against a
 *    candidate palette. Expensive (≈ cells × palette). Output is
 *    schematic-compatible (palette+size+voxels and an optimized regions form)
 *    so it round-trips straight back into the `schematic` tool.
 *
 * Probes are NON-DESTRUCTIVE: they use `/testforblock`, never `fill ... air`.
 *
 * Limitations: matches base block id only — block states / aux data (wool
 * colour, stair facing, log axis, waterlogging) are not distinguished. A cell
 * that matches no palette entry is reported as "unknown" (emitted as a skip
 * so `schematic` leaves it untouched) — the tool cannot tell air from a block
 * absent from the supplied palette.
 */
export class ScanTool extends BaseTool {
  readonly name = "scan";
  readonly description =
    "Understand an existing area so it can be modified. Actions: heightmap(cheap surface-Y grid: footprint/extent/roofline — run first), column(cheap non-destructive vertical probe vs a palette), probe(bounded non-destructive voxel readback vs a palette; output feeds straight into the `schematic` tool). Non-destructive (/testforblock). Matches base block id only — block states/aux not captured; cells matching no palette entry are 'unknown'.";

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
          "Candidate block ids to test each cell against (probe/column). First match wins.",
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
          if (!args.palette || args.palette.length === 0) {
            return this.createErrorResponse(
              "column requires a non-empty palette"
            );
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
          const cells = r.points.map((p) => ({ y: p.y, block: p.block }));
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
          if (!args.palette || args.palette.length === 0) {
            return this.createErrorResponse(
              "probe requires a non-empty palette"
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
          message = `Probed ${r.stats.cells} cells in ${r.stats.probesUsed} commands; ${r.stats.matched} matched, ${r.stats.unknown} unknown`;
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

  /** Cheap surface-Y sweep via getTopSolidBlock per column. */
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

    const columns: Array<{
      x: number;
      z: number;
      y: number | null;
      blockName: string | null;
    }> = [];

    const sweep = async () => {
      let n = 0;
      for (let cx = minX; cx <= maxX; cx++) {
        for (let cz = minZ; cz <= maxZ; cz++) {
          try {
            const top = await this.world!.getTopSolidBlock({
              x: cx,
              y: yMax,
              z: cz,
            });
            columns.push({
              x: cx,
              z: cz,
              y: top?.location?.y ?? null,
              blockName: top?.blockName ?? null,
            });
          } catch {
            columns.push({ x: cx, z: cz, y: null, blockName: null });
          }
          if (++n % 16 === 0) await this.delay(0.005);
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

  /**
   * Non-destructive voxel sweep of a box against `palette`.
   * Each cell is tested with `/testforblock` (statusCode >= 0 = match);
   * first palette match wins, no match → block: null.
   */
  private async probeRegion(
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number,
    palette: string[]
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        points: Array<Position & { block: string | null }>;
        stats: {
          cells: number;
          probesUsed: number;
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
    if (palette.length > SCAN_LIMITS.MAX_PALETTE) {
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
    if (cells * palette.length > SCAN_LIMITS.MAX_TOTAL_PROBES) {
      return {
        ok: false,
        error: `Worst-case probes ${cells * palette.length} exceeds ${SCAN_LIMITS.MAX_TOTAL_PROBES} (cells × palette). Shrink the region or the palette.`,
      };
    }

    const candidates = palette.map((b) => this.normalizeBlockId(b));
    const points: Array<Position & { block: string | null }> = [];
    let probesUsed = 0;
    let matched = 0;

    const sweep = async () => {
      // x-fastest, then z, then y — matches the schematic voxel ordering.
      for (let py = minY; py <= maxY; py++) {
        for (let pz = minZ; pz <= maxZ; pz++) {
          for (let px = minX; px <= maxX; px++) {
            let hit: string | null = null;
            for (const block of candidates) {
              probesUsed++;
              try {
                const res = await this.world!.runCommand(
                  `testforblock ${px} ${py} ${pz} ${block}`
                );
                const statusCode = (res as { statusCode?: number }).statusCode;
                if (typeof statusCode === "number" && statusCode >= 0) {
                  hit = block;
                  break;
                }
              } catch {
                // Throw or negative status = not this block; try next.
              }
            }
            if (hit) matched++;
            points.push({ x: px, y: py, z: pz, block: hit });
            if (probesUsed % 10 === 0) await this.delay(0.005);
          }
        }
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
        probesUsed,
        matched,
        unknown: cells - matched,
      },
    };
  }

  /**
   * Convert probed points into schematic-compatible output:
   * a palette + size + RLE voxels grid (x-fastest, then z, then y) plus an
   * optimized `regions` form. Both round-trip into the `schematic` tool.
   */
  private toSchematicOutput(
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number,
    points: Array<Position & { block: string | null }>,
    stats: {
      cells: number;
      probesUsed: number;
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

    return {
      // Feed `{ palette, size, voxels, origin }` straight to the schematic tool.
      origin: { x: minX, y: minY, z: minZ },
      palette,
      size: [sx, sy, sz],
      voxels,
      ...(regionsTruncated ? {} : { regions }),
      regionsTruncated,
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
