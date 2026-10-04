import { optimizeBlocks, type Position } from "../utils/block-optimizer.js";
import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import type { BlockSample, VolumeObservation } from "./types.js";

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
  observation: VolumeObservation,
  filterPalette?: string[]
): SchematicExport {
  const filter = validatePalette(filterPalette);
  const { min, max } = observation.bounds;
  const points = observation.points.map((point) => ({
    ...point,
    block:
      point.loaded && point.block && (!filter || filter.has(point.block))
        ? point.block
        : null,
  }));
  const palette = [""];
  const paletteStates: States[] = [{}];
  const paletteIndex = new Map<string, number>();
  const indexOf = (point: BlockSample | undefined): number => {
    if (!point?.block) return 0;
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
  const byLocation = new Map(
    points.map((point) => [`${point.x},${point.y},${point.z}`, point])
  );
  const voxels: Array<[number, number]> = [];
  let runIndex = -1;
  let runCount = 0;
  for (let y = min.y; y <= max.y; y++)
    for (let z = min.z; z <= max.z; z++)
      for (let x = min.x; x <= max.x; x++) {
        const index = indexOf(byLocation.get(`${x},${y},${z}`));
        if (index === runIndex) runCount++;
        else {
          if (runCount > 0) voxels.push([runCount, runIndex]);
          runIndex = index;
          runCount = 1;
        }
      }
  if (runCount > 0) voxels.push([runCount, runIndex]);
  const byPermutation = new Map<number, Position[]>();
  for (const point of points) {
    if (!point.block) continue;
    const index = indexOf(point);
    const group = byPermutation.get(index);
    const position = { x: point.x, y: point.y, z: point.z };
    if (group) group.push(position);
    else byPermutation.set(index, [position]);
  }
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
  const kept = points.filter(
    (point) => point.block && !AIR_IDS.has(point.block)
  );
  const cellsTruncated = kept.length > SCAN_LIMITS.MAX_ECHOED_CELLS;
  const cellGroups = new Map<
    number,
    NonNullable<SchematicExport["cells"]>[number]
  >();
  if (!cellsTruncated) {
    for (const point of kept) {
      const index = indexOf(point);
      let group = cellGroups.get(index);
      if (!group) {
        group = {
          block: palette[index]!,
          positions: [],
          ...(Object.keys(paletteStates[index]!).length
            ? { states: paletteStates[index]! }
            : {}),
        };
        cellGroups.set(index, group);
      }
      group.positions.push([point.x, point.y, point.z]);
    }
  }
  const stats = {
    cells: observation.coverage.requested,
    scanCalls: observation.readCalls,
    matched: 0,
    air: 0,
    filtered: 0,
    unknown: 0,
  };
  for (const point of observation.points) {
    if (!point.loaded || !point.block) stats.unknown++;
    else if (AIR_IDS.has(point.block)) stats.air++;
    else if (filter && !filter.has(point.block)) stats.filtered++;
    else stats.matched++;
  }
  return {
    origin: { ...min },
    palette,
    paletteStates,
    air_mode: "place",
    size: [max.x - min.x + 1, max.y - min.y + 1, max.z - min.z + 1],
    voxels,
    ...(regionsTruncated ? {} : { regions }),
    regionsTruncated,
    ...(cellsTruncated ? {} : { cells: [...cellGroups.values()] }),
    cellsTruncated,
    stats,
  };
}
