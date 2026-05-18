import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { withLoadedRegion } from "../../utils/integration/ensure-loaded.js";
import { optimizeBlocks, Position } from "../../utils/block-optimizer.js";
import { SCAN_LIMITS } from "../../utils/constants/scan-limits.js";
import { renderVolume } from "../../utils/render/volume-ascii.js";
import { renderHeightmap } from "../../utils/render/heightmap-ascii.js";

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
    "Understand an existing area so it can be modified. Actions: heightmap(cheap, alias-free footprint — run first: returns a compact ASCII RELIEF + MATERIAL map of the surface with the player marked, plus y-range; token-light by default, detail:true adds raw columns), column(non-destructive vertical readback of one x/z column), probe(bounded non-destructive voxel readback; output feeds straight into the `schematic` tool and includes per-cell block states), structure(probe a box around the player or a point and 'see' a building you are inside: returns a SUMMARY + CROSS-SECTION by default — flags windows/doors/holes by wall and warns when the build exceeds the probe box; pass detail:true for full per-level FLOOR PLANS, or coarse:2-3 for a low-res whole-building pass). Uses the scripting block-query path (no commands); captures full block state (stair facing, log axis, etc.). palette is optional — supply it to filter to blocks of interest, omit it to capture every non-air block.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Scan action to perform",
        enum: ["heightmap", "column", "probe", "structure", "sequence"],
      },
      x: {
        type: "number",
        description:
          "Min/start X (heightmap/column/probe); structure: center X (defaults to the player)",
      },
      y: {
        type: "number",
        description:
          "Min Y (probe); start Y (column); structure: center Y (defaults to the player)",
      },
      z: {
        type: "number",
        description:
          "Min/start Z (heightmap/column/probe); structure: center Z (defaults to the player)",
      },
      x2: { type: "number", description: "Max X coordinate (heightmap/probe)" },
      y2: { type: "number", description: "Max Y (probe); end Y (column)" },
      z2: { type: "number", description: "Max Z coordinate (heightmap/probe)" },
      y_max: {
        type: "number",
        description: "heightmap: Y to start scanning down from (default 320)",
        minimum: -64,
        maximum: 320,
      },
      radius: {
        type: "number",
        description:
          "structure: horizontal half-extent of the probe box around the center (default 8). The render auto-crops back to the building.",
        minimum: 2,
        maximum: 24,
      },
      up: {
        type: "number",
        description:
          "structure: blocks to probe ABOVE the center (default 10 — covers walls + roof)",
        minimum: 1,
        maximum: 40,
      },
      down: {
        type: "number",
        description:
          "structure: blocks to probe BELOW the center (default 3 — covers the floor)",
        minimum: 0,
        maximum: 40,
      },
      coarse: {
        type: "number",
        description:
          "structure: sample every Nth block (default 1=full res). Use 2-3 for a low-res whole-building pass that fits the cell cap when radius is large; then re-scan a wing at coarse 1.",
        minimum: 1,
        maximum: 4,
      },
      detail: {
        type: "boolean",
        description:
          "structure: include the full per-Y FLOOR PLANS (verbose). Default false — returns only the SUMMARY + CROSS-SECTION to stay token-light.",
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
    radius?: number;
    up?: number;
    down?: number;
    coarse?: number;
    detail?: boolean;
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
          // Mark the player on the map if one is within bounds (cheap, one
          // getLocation). Optional — skipped silently if unavailable.
          let pxz: { x: number; z: number } | undefined;
          try {
            const c = await this.resolveCenter();
            if (c.ok) pxz = { x: c.x, z: c.z };
          } catch {
            /* no player — fine */
          }
          const rh = renderHeightmap({
            bounds: r.data.bounds,
            columns: r.data.columns,
            ...(pxz ? { player: pxz } : {}),
          });
          // Render only by default — raw columns are a token bomb
          // (1681 columns ≈ 49k tokens). Opt in with detail:true.
          result = {
            relief: rh.relief,
            material: rh.material,
            yRange: rh.yRange,
            bounds: r.data.bounds,
            columnCount: r.data.columns.length,
            ...(args.detail === true ? { columns: r.data.columns } : {}),
          };
          message =
            `Heightmap ${r.data.columns.length} columns ` +
            `(y ${rh.yRange ? `${rh.yRange.min}–${rh.yRange.max}` : "n/a"})\n` +
            rh.relief +
            "\n\n" +
            rh.material;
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

        case "structure": {
          const center = await this.resolveCenter(args.x, args.y, args.z);
          if (!center.ok) return this.createErrorResponse(center.error);
          const radius = Math.round(args.radius ?? 8);
          const up = Math.round(args.up ?? 10);
          const down = Math.round(args.down ?? 3);
          const minX = center.x - radius;
          const maxX = center.x + radius;
          const minY = center.y - down;
          const maxY = center.y + up;
          const minZ = center.z - radius;
          const maxZ = center.z + radius;
          const coarse = Math.max(1, Math.round(args.coarse ?? 1));
          const detail = args.detail === true;
          const r = await this.probeRegion(
            minX,
            minY,
            minZ,
            maxX,
            maxY,
            maxZ,
            undefined,
            coarse
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          const cells = r.points
            .filter((p) => p.block)
            .map((p) => ({
              x: p.x,
              y: p.y,
              z: p.z,
              block: p.block as string,
              states: p.states,
            }));
          const compact = (n: number) => Math.ceil(n / coarse);
          const rendered = renderVolume({
            origin: { x: minX, y: minY, z: minZ },
            size: [
              compact(maxX - minX + 1),
              compact(maxY - minY + 1),
              compact(maxZ - minZ + 1),
            ],
            cells,
            scale: coarse,
            includePlans: detail,
            ...(center.fromPlayer
              ? { player: { x: center.x, y: center.y, z: center.z } }
              : {}),
          });
          result = {
            summary: rendered.summary,
            section: rendered.section,
            ...(detail ? { plans: rendered.plans } : {}),
            bbox: rendered.bbox,
            stats: r.stats,
            ...(detail
              ? {}
              : { hint: "pass detail:true for per-level floor plans" }),
          };
          message =
            `Structure scan (${r.stats.cells} cells, ${r.stats.scanCalls} ` +
            `calls${coarse > 1 ? `, coarse ${coarse}×` : ""}).\n` +
            rendered.summary;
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

  /**
   * Resolve the `structure` scan center: explicit x/y/z if all given,
   * otherwise the local player's feet (head Y − 1.63, floored).
   */
  private async resolveCenter(
    x?: number,
    y?: number,
    z?: number
  ): Promise<
    | { ok: false; error: string }
    | { ok: true; x: number; y: number; z: number; fromPlayer: boolean }
  > {
    if (x !== undefined && y !== undefined && z !== undefined) {
      return {
        ok: true,
        x: Math.round(x),
        y: Math.round(y),
        z: Math.round(z),
        fromPlayer: false,
      };
    }
    let player = this.world!.localPlayer;
    if (!player) {
      const players = await this.world!.getPlayers();
      player = players[0] ?? null;
    }
    if (!player) {
      return {
        ok: false,
        error:
          "No player found to center on. Pass explicit x, y, z, or connect a player.",
      };
    }
    const head = await player.getLocation();
    return {
      ok: true,
      x: Math.floor(head.x),
      y: Math.floor(head.y - 1.63),
      z: Math.floor(head.z),
      fromPlayer: true,
    };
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
    palette?: string[],
    stride = 1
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
    const st = Math.max(1, Math.round(stride));
    const nX = Math.ceil((maxX - minX + 1) / st);
    const nY = Math.ceil((maxY - minY + 1) / st);
    const nZ = Math.ceil((maxZ - minZ + 1) / st);
    const cells = nX * nY * nZ;

    if (cells > SCAN_LIMITS.MAX_PROBE_CELLS) {
      return {
        ok: false,
        error: `Region too large (${cells} probed cells at stride ${st}, max ${SCAN_LIMITS.MAX_PROBE_CELLS}). Increase stride/coarse, shrink radius, or scan a wing at a time.`,
      };
    }

    const filter =
      palette && palette.length > 0
        ? new Set(palette.map((b) => this.normalizeBlockId(b)))
        : null;

    // x-fastest, then z, then y — matches the schematic voxel ordering.
    const coords: Position[] = [];
    for (let py = minY; py <= maxY; py += st) {
      for (let pz = minZ; pz <= maxZ; pz += st) {
        for (let px = minX; px <= maxX; px += st) {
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
