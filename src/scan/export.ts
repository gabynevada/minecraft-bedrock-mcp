import { optimizeBlocks, type Position } from "../utils/block-optimizer.js";
import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import { volumePosition } from "./reader.js";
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
    return p.x - min.x + size[0] * (p.z - min.z + size[2] * (p.y - min.y));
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
  const byPermutation = new Map<number, Position[]>();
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
    if (format === "full" && index !== 0) {
      const point = packed ? volumePosition(observation.bounds, i) : points[i]!;
      const group = byPermutation.get(index);
      if (group) group.push(point);
      else byPermutation.set(index, [point]);
    }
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
  if (format === "rle")
    return { ...result, regionsTruncated: true, cellsTruncated: true };
  const regions: NonNullable<SchematicExport["regions"]> = [];
  let regionsTruncated = false;
  for (const [index, positions] of byPermutation) {
    for (const { from, to } of optimizeBlocks(positions).rectangles) {
      if (regions.length >= SCAN_LIMITS.MAX_ECHOED_REGIONS) {
        regionsTruncated = true;
        break;
      }
      regions.push({
        x: from.x - min.x,
        y: from.y - min.y,
        z: from.z - min.z,
        x2: to.x - min.x,
        y2: to.y - min.y,
        z2: to.z - min.z,
        block: palette[index]!,
        states: paletteStates[index]!,
      });
    }
    if (regionsTruncated) break;
  }
  const cellsTruncated = stats.matched > SCAN_LIMITS.MAX_ECHOED_CELLS;
  const cells: NonNullable<SchematicExport["cells"]> = [];
  if (!cellsTruncated) {
    for (const [index, positions] of byPermutation) {
      const block = palette[index]!;
      if (AIR_IDS.has(block)) continue;
      const states = paletteStates[index]!;
      cells.push({
        block,
        positions: positions.map(({ x, y, z }) => [x, y, z]),
        ...(Object.keys(states).length ? { states } : {}),
      });
    }
  }
  return {
    ...result,
    ...(regionsTruncated ? {} : { regions }),
    regionsTruncated,
    ...(cellsTruncated ? {} : { cells }),
    cellsTruncated,
  };
}
