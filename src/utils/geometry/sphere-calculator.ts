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
  // Whole steps from the center keep the blocks whole for a fractional radius.
  const reach = Math.floor(radius);

  for (let dx = -reach; dx <= reach; dx++) {
    for (let dy = -reach; dy <= reach; dy++) {
      for (let dz = -reach; dz <= reach; dz++) {
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);

        let shouldPlace: boolean;

        if (hollow) {
          // Hollow sphere: surface only
          shouldPlace = distance <= radius && distance >= radius - 1;
        } else {
          // Solid sphere: includes the interior
          shouldPlace = distance <= radius;
        }

        if (shouldPlace) {
          positions.push({
            x: center.x + dx,
            y: center.y + dy,
            z: center.z + dz,
          });
        }
      }
    }
  }

  return positions;
}
