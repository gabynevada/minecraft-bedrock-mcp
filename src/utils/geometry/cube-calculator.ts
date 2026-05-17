/**
 * Cube coordinate calculation library
 * Pure functions specialized for calculating coordinates of cube structures
 */

import { Position } from "../block-optimizer.js";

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
