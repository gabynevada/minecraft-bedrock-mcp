/**
 * Cylinder coordinate calculation library
 * Pure functions specialized for calculating coordinates of cylinder structures
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculate cylinder coordinates
 * @param center Center coordinate of the cylinder
 * @param radius Radius of the cylinder
 * @param height Height of the cylinder
 * @param axis Axis direction of the cylinder
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the cylinder
 */
export function calculateCylinderPositions(
  center: Position,
  radius: number,
  height: number,
  axis: "x" | "y" | "z" = "y",
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  for (let i = 0; i < height; i++) {
    const levelPositions = calculateCirclePositions(
      center,
      radius,
      axis,
      i,
      hollow
    );
    positions.push(...levelPositions);
  }

  return positions;
}

/**
 * Calculate circle coordinates
 * @param center Center coordinate of the circle
 * @param radius Radius of the circle
 * @param axis Axis perpendicular to the plane of the circle
 * @param offset Offset along the axis direction
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the circle
 */
export function calculateCirclePositions(
  center: Position,
  radius: number,
  axis: "x" | "y" | "z" = "y",
  offset: number = 0,
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  const baseRadius = Math.floor(radius);

  for (let dx = -baseRadius; dx <= baseRadius; dx++) {
    for (let dz = -baseRadius; dz <= baseRadius; dz++) {
      const distance = Math.sqrt(dx * dx + dz * dz);

      let shouldPlace: boolean;
      if (hollow) {
        shouldPlace = distance <= radius && distance >= radius - 1;
      } else {
        shouldPlace = distance <= radius;
      }

      if (shouldPlace) {
        if (axis === "y") {
          positions.push({
            x: center.x + dx,
            y: center.y + offset,
            z: center.z + dz,
          });
        } else if (axis === "x") {
          positions.push({
            x: center.x + offset,
            y: center.y + dx,
            z: center.z + dz,
          });
        } else if (axis === "z") {
          positions.push({
            x: center.x + dx,
            y: center.y + dz,
            z: center.z + offset,
          });
        }
      }
    }
  }

  return positions;
}
