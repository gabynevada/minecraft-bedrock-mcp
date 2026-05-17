/**
 * Ellipsoid coordinate calculation library
 * Pure functions specialized for calculating coordinates of ellipsoid structures
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculate ellipsoid coordinates
 * @param center Center coordinate of the ellipsoid
 * @param radiusX Radius along the X axis
 * @param radiusY Radius along the Y axis
 * @param radiusZ Radius along the Z axis
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the ellipsoid
 */
export function calculateEllipsoidPositions(
  center: Position,
  radiusX: number,
  radiusY: number,
  radiusZ: number,
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  const maxRadius = Math.max(radiusX, radiusY, radiusZ);

  for (let x = center.x - maxRadius; x <= center.x + maxRadius; x++) {
    for (let y = center.y - maxRadius; y <= center.y + maxRadius; y++) {
      for (let z = center.z - maxRadius; z <= center.z + maxRadius; z++) {
        const normalizedDistance = Math.sqrt(
          Math.pow((x - center.x) / radiusX, 2) +
            Math.pow((y - center.y) / radiusY, 2) +
            Math.pow((z - center.z) / radiusZ, 2)
        );

        let shouldPlace: boolean;

        if (hollow) {
          shouldPlace = normalizedDistance <= 1 && normalizedDistance >= 0.8;
        } else {
          shouldPlace = normalizedDistance <= 1;
        }

        if (shouldPlace) {
          positions.push({ x, y, z });
        }
      }
    }
  }

  return positions;
}
