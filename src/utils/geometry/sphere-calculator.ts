/**
 * Sphere coordinate calculation library
 * Pure functions specialized for calculating coordinates of sphere structures
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculate sphere coordinates
 * @param center Center coordinate of the sphere
 * @param radius Radius of the sphere
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the sphere
 */
export function calculateSpherePositions(
  center: Position,
  radius: number,
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  for (let x = center.x - radius; x <= center.x + radius; x++) {
    for (let y = center.y - radius; y <= center.y + radius; y++) {
      for (let z = center.z - radius; z <= center.z + radius; z++) {
        const distance = Math.sqrt(
          Math.pow(x - center.x, 2) +
            Math.pow(y - center.y, 2) +
            Math.pow(z - center.z, 2)
        );

        let shouldPlace: boolean;

        if (hollow) {
          // Hollow sphere: surface only
          shouldPlace = distance <= radius && distance >= radius - 1;
        } else {
          // Solid sphere: includes the interior
          shouldPlace = distance <= radius;
        }

        if (shouldPlace) {
          positions.push({ x, y, z });
        }
      }
    }
  }

  return positions;
}
