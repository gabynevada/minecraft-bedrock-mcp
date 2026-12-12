import type { Position } from "../utils/block-optimizer.js";
import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import { volumeIndex, volumePosition } from "./grid.js";
import type { BlockSample, VolumeObservation, PackedVolume } from "./types.js";

type States = BlockSample["states"];
const AIR_IDS = new Set([
  "minecraft:air",
  "minecraft:cave_air",
  "minecraft:void_air",
]);

export interface SchematicExport {
  origin: Position;
  palette: string[];
  paletteStates: States[];
  air_mode: "place";
  size: [number, number, number];
  voxels: Array<[number, number]>;
  regions?: Array<{
    x: number;
    y: number;
    z: number;
    x2: number;
    y2: number;
    z2: number;
    block: string;
    states: States;
  }>;
  regionsTruncated: boolean;
  cells?: Array<{
    block: string;
    states?: States;
    positions: Array<[number, number, number]>;
  }>;
  cellsTruncated: boolean;
  stats: {
    cells: number;
    scanCalls: number;
    matched: number;
    air: number;
    filtered: number;
    unknown: number;
  };
}

/** Optional advisory filter; it never changes acquisition coverage. */
export function validatePalette(palette?: string[]): Set<string> | null {
  if (palette === undefined) return null;
  if (!Array.isArray(palette) || palette.length > SCAN_LIMITS.MAX_PALETTE)
    throw new Error(
      `palette must be an array of at most ${SCAN_LIMITS.MAX_PALETTE} block IDs.`
    );
  const normalized = palette.map((block) => {
    if (
      typeof block !== "string" ||
      !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(block)
    )
      throw new Error("palette entries must be block IDs.");
    return block.includes(":") ? block : `minecraft:${block}`;
  });
  return normalized.length ? new Set(normalized) : null;
}

/** State-preserving RLE export. Unknown and filtered cells are always skip. */
export function exportSchematic(
  observation: VolumeObservation | PackedVolume,
  filterPalette?: string[],
  format: "full" | "rle" = "full"
): SchematicExport {
  const filter = validatePalette(filterPalette);
  const { min, max } = observation.bounds;
  const size: [number, number, number] = [
    max.x - min.x + 1,
    max.y - min.y + 1,
    max.z - min.z + 1,
  ];
  const stats = {
    cells: observation.coverage.requested,
    scanCalls: observation.readCalls,
    matched: 0,
    air: 0,
    filtered: 0,
    unknown: 0,
  };
  // The reader already emits x-fastest, then z, then y. Normalize sparse or
  // reordered observations only when necessary, keeping holes as skip.
  const volume = size[0] * size[1] * size[2];
  const offset = (p: BlockSample) => {
    if (
      !Number.isSafeInteger(p.x) ||
      !Number.isSafeInteger(p.y) ||
      !Number.isSafeInteger(p.z) ||
      p.x < min.x ||
      p.x > max.x ||
      p.y < min.y ||
      p.y > max.y ||
      p.z < min.z ||
      p.z > max.z
    )
      return -1;
    return volumeIndex(observation.bounds, p.x, p.y, p.z);
  };
  const packed = "indices" in observation ? observation : undefined;
  let points: Array<BlockSample | undefined> =
    "points" in observation ? observation.points : [];
  if (
    "points" in observation &&
    (points.length !== volume ||
      observation.points.some((p, i) => offset(p) !== i))
  ) {
    points = Array.from({ length: volume });
    for (const p of observation.points) {
      const i = offset(p);
      if (i >= 0) points[i] = p;
    }
  }
  const palette = [""];
  const paletteStates: States[] = [{}];
  const paletteIndex = new Map<string, number>();
  const indexOf = (point: Pick<BlockSample, "block" | "states">): number => {
    if (!point.block || (filter && !filter.has(point.block))) return 0;
    const key = JSON.stringify([
      point.block,
      Object.entries(point.states).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const existing = paletteIndex.get(key);
    if (existing !== undefined) return existing;
    const index = palette.length;
    palette.push(point.block);
    paletteStates.push({ ...point.states });
    paletteIndex.set(key, index);
    return index;
  };
  const voxels: Array<[number, number]> = [];
  const grid = format === "full" ? new Uint32Array(volume) : undefined;
  let runIndex = -1;
  let runCount = 0;
  // Assign output slots on first occurrence in grid order, independent of
  // the order that concurrent slices and retries returned.
  const remap: number[] = [];
  for (let i = 0; i < volume; i++) {
    const slot = packed?.indices[i] ?? 0;
    const sample = packed
      ? packed.palette[slot - 1]
      : points[i]?.loaded
        ? points[i]
        : undefined;
    let index = 0;
    if (!sample?.block) stats.unknown++;
    else {
      if (AIR_IDS.has(sample.block)) stats.air++;
      else if (filter && !filter.has(sample.block)) stats.filtered++;
      else stats.matched++;
      index = packed ? (remap[slot] ??= indexOf(sample)) : indexOf(sample);
    }
    if (index === runIndex) runCount++;
    else {
      if (runCount > 0) voxels.push([runCount, runIndex]);
      runIndex = index;
      runCount = 1;
    }
    if (grid) grid[i] = index;
  }
  if (runCount > 0) voxels.push([runCount, runIndex]);
  const result = {
    origin: { ...min },
    palette,
    paletteStates,
    air_mode: "place" as const,
    size,
    voxels,
    stats,
  };
  // Truncation flags also prevent deferred consumers treating omitted
  // advisory geometry as a complete alternative to the authoritative runs.
  if (!grid) return { ...result, regionsTruncated: true, cellsTruncated: true };
  const cellsTruncated = stats.matched > SCAN_LIMITS.MAX_ECHOED_CELLS;
  const cells: NonNullable<SchematicExport["cells"]> = [];
  if (!cellsTruncated) {
    const groups = new Map<
      number,
      NonNullable<SchematicExport["cells"]>[number]
    >();
    for (let i = 0; i < volume; i++) {
      const index = grid[i]!;
      if (!index || AIR_IDS.has(palette[index]!)) continue;
      let group = groups.get(index);
      if (!group) {
        const states = paletteStates[index]!;
        group = {
          block: palette[index]!,
          positions: [],
          ...(Object.keys(states).length ? { states } : {}),
        };
        groups.set(index, group);
        cells.push(group);
      }
      const { x, y, z } = volumePosition(observation.bounds, i);
      group.positions.push([x, y, z]);
    }
  }
  const regions = gridRegions(grid, size, palette, paletteStates);
  return {
    ...result,
    ...(regions ? { regions } : {}),
    regionsTruncated: !regions,
    ...(cellsTruncated ? {} : { cells }),
    cellsTruncated,
  };
}

/** Consume a private copy of the output slots. Visit starts and grow faces in
 * the same X/Y/Z order as optimizeBlocks, then emit groups in palette order.
 * Once the advisory region limit is exceeded no remaining work is useful. */
function gridRegions(
  grid: Uint32Array,
  [width, height, depth]: SchematicExport["size"],
  palette: string[],
  states: States[]
): SchematicExport["regions"] {
  const plane = width * depth;
  const groups: NonNullable<SchematicExport["regions"]>[] = [];
  let count = 0;
  for (let x = 0; x < width; x++)
    for (let y = 0; y < height; y++)
      for (let z = 0; z < depth; z++) {
        const start = x + y * plane + z * width;
        const slot = grid[start]!;
        if (!slot) continue;
        if (++count > SCAN_LIMITS.MAX_ECHOED_REGIONS) return undefined;
        let x2 = x,
          y2 = y,
          z2 = z;
        while (x2 + 1 < width && grid[start + x2 + 1 - x] === slot) x2++;
        rows: while (y2 + 1 < height) {
          const row = (y2 + 1) * plane + z * width;
          for (let i = x; i <= x2; i++) if (grid[row + i] !== slot) break rows;
          y2++;
        }
        layers: while (z2 + 1 < depth) {
          for (let j = y; j <= y2; j++) {
            const row = j * plane + (z2 + 1) * width;
            for (let i = x; i <= x2; i++)
              if (grid[row + i] !== slot) break layers;
          }
          z2++;
        }
        (groups[slot] ??= []).push({
          x,
          y,
          z,
          x2,
          y2,
          z2,
          block: palette[slot]!,
          states: states[slot]!,
        });
        for (let j = y; j <= y2; j++)
          for (let k = z; k <= z2; k++) {
            const row = j * plane + k * width;
            grid.fill(0, row + x, row + x2 + 1);
          }
      }
  return groups.flat();
}
