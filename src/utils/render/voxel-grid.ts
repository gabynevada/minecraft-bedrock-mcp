import type { PackedVolume } from "../../scan/types.js";
import type { Vector3 } from "../../types/minecraft.js";

export interface VoxelCell extends Vector3 {
  block: string;
  states?: Record<string, string | number | boolean>;
}
export type VoxelSource =
  | { packed: Pick<PackedVolume, "indices" | "palette"> }
  | { cells: VoxelCell[]; unknown?: Vector3[] };

export const AIR_BLOCKS = new Set([
  "minecraft:air",
  "minecraft:cave_air",
  "minecraft:void_air",
]);

/** Map each permutation once. A Y cut keeps an x/z/y prefix of the packed grid. */
export function voxelGrid<T>(
  input: VoxelSource & {
    origin: Vector3;
    size: [number, number, number];
    scale?: number;
  },
  style: (value: Pick<VoxelCell, "block" | "states">) => T,
  air: T,
  unknown: T
) {
  const [sx, sy, sz] = input.size;
  const length = sx * sy * sz;
  const grid: T[] = [];
  grid.length = length;
  if ("packed" in input) {
    const { indices, palette } = input.packed;
    const styles = palette.map((entry) =>
      AIR_BLOCKS.has(entry.block) ? air : style(entry)
    );
    let hasUnknown = false;
    for (let i = 0; i < length; i++) {
      const slot = indices[i]!;
      if (!slot || slot > styles.length) {
        grid[i] = unknown;
        hasUnknown = true;
      } else grid[i] = styles[slot - 1]!;
    }
    return { grid, hasUnknown };
  }
  const scale = Math.max(1, Math.round(input.scale ?? 1));
  grid.fill(air);
  function set(p: Vector3, value: T) {
    const x = Math.round((p.x - input.origin.x) / scale);
    const y = Math.round((p.y - input.origin.y) / scale);
    const z = Math.round((p.z - input.origin.z) / scale);
    if (x >= 0 && x < sx && y >= 0 && y < sy && z >= 0 && z < sz)
      grid[x + sx * (z + sz * y)] = value;
  }
  for (const cell of input.cells) {
    const value = style(cell);
    if (value !== air) set(cell, value);
  }
  for (const p of input.unknown ?? []) set(p, unknown);
  return { grid, hasUnknown: !!input.unknown?.length };
}
