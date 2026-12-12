import type { Bounds3 } from "./types.js";

/** X varies fastest, followed by Z, then Y. Bounds must be normalized. */
export function volumeIndex(
  { min, max }: Bounds3,
  x: number,
  y: number,
  z: number
): number {
  return (
    x -
    min.x +
    (max.x - min.x + 1) * (z - min.z + (max.z - min.z + 1) * (y - min.y))
  );
}

export function volumePosition({ min, max }: Bounds3, i: number) {
  const width = max.x - min.x + 1,
    depth = max.z - min.z + 1;
  return {
    x: min.x + (i % width),
    y: min.y + Math.floor(i / (width * depth)),
    z: min.z + (Math.floor(i / width) % depth),
  };
}
