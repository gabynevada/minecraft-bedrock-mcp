/**
 * Cube coordinate calculation library
 * Pure functions specialized for calculating coordinates of cube structures
 */

import {
  calculateVolume,
  type Position,
  type Rectangle,
  type OptimizationResult,
} from "../block-optimizer.js";

/**
 * Calculate cube coordinates
 * @param corner1 Corner point 1 of the cube
 * @param corner2 Corner point 2 of the cube
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the cube
 */
export function calculateCubePositions(
  corner1: Position,
  corner2: Position,
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  // Normalize the coordinates (determine the minimum and maximum values)
  const minX = Math.min(corner1.x, corner2.x);
  const maxX = Math.max(corner1.x, corner2.x);
  const minY = Math.min(corner1.y, corner2.y);
  const maxY = Math.max(corner1.y, corner2.y);
  const minZ = Math.min(corner1.z, corner2.z);
  const maxZ = Math.max(corner1.z, corner2.z);

  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        let shouldPlace: boolean;

        if (hollow) {
          // Hollow cube: outer walls only (any of the 6 faces being an outer face)
          const isOnBoundary =
            x === minX ||
            x === maxX ||
            y === minY ||
            y === maxY ||
            z === minZ ||
            z === maxZ;
          shouldPlace = isOnBoundary;
        } else {
          // Solid cube: all coordinates
          shouldPlace = true;
        }

        if (shouldPlace) {
          positions.push({ x, y, z });
        }
      }
    }
  }

  return positions;
}

/** Closed-form decomposition in the same order as the X/Y/Z greedy
 * optimizer. Each successive face omits edges already placed. */
export function planCube(
  a: Position,
  b: Position,
  hollow: boolean
): OptimizationResult {
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y),
    z = Math.min(a.z, b.z);
  const X = Math.max(a.x, b.x),
    Y = Math.max(a.y, b.y),
    Z = Math.max(a.z, b.z);
  const box = (
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number
  ): Rectangle => ({
    from: { x, y, z },
    to: { x: x2, y: y2, z: z2 },
  });
  const rectangles =
    !hollow || X - x < 2 || Y - y < 2 || Z - z < 2
      ? [box(x, y, z, X, Y, Z)]
      : [
          box(x, y, z, X, Y, z),
          box(x, y, z + 1, X, y, Z),
          box(x, y + 1, z + 1, x, Y, Z),
          box(x + 1, y + 1, Z, X, Y, Z),
          box(x + 1, Y, z + 1, X, Y, Z - 1),
          box(X, y + 1, z + 1, X, Y - 1, Z - 1),
        ];
  const originalBlockCount = rectangles.reduce(
    (n, rect) => n + calculateVolume(rect),
    0
  );
  return {
    rectangles,
    originalBlockCount,
    fillOperationCount: rectangles.length,
    compressionRatio: originalBlockCount / rectangles.length,
  };
}
