/**
 * Torus coordinate calculation library
 * Pure functions specialized for calculating coordinates of torus structures
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculate torus coordinates
 * @param center Center coordinate of the torus
 * @param majorRadius Major radius (the overall size of the donut)
 * @param minorRadius Minor radius (the thickness of the donut)
 * @param hollow Whether to make it hollow
 * @param axis Axis through the hole
 * @returns Array of coordinates that make up the torus
 */
export function calculateTorusPositions(
  center: Position,
  majorRadius: number,
  minorRadius: number,
  hollow: boolean = false,
  axis: "x" | "y" | "z" = "y"
): Position[] {
  const positions: Position[] = [];

  // Adjust the number of subdivisions with an emphasis on quality
  const majorSteps = Math.max(16, Math.round(majorRadius * 6)); // Number of subdivisions of the major circle
  const minorSteps = Math.max(8, Math.round(minorRadius * 8)); // Number of subdivisions of the minor circle

  for (let i = 0; i < majorSteps; i++) {
    const majorAngle = (2 * Math.PI * i) / majorSteps;

    for (let j = 0; j < minorSteps; j++) {
      const minorAngle = (2 * Math.PI * j) / minorSteps;

      // Correct mathematical definition of a torus
      // across = (R + r*cos(v)) * cos(u)
      // along = r * sin(v), on the axis
      // other = (R + r*cos(v)) * sin(u)
      // R = majorRadius, r = minorRadius, u = majorAngle, v = minorAngle

      const ringRadius = majorRadius + minorRadius * Math.cos(minorAngle);
      const across = ringRadius * Math.cos(majorAngle);
      const along = minorRadius * Math.sin(minorAngle);
      const other = ringRadius * Math.sin(majorAngle);
      const [x, y, z] =
        axis === "x"
          ? [along, across, other]
          : axis === "z"
            ? [across, other, along]
            : [across, along, other];

      // Hollow filtering (outer surface only)
      if (!hollow || Math.abs(Math.cos(minorAngle)) > 0.6) {
        positions.push({
          x: Math.round(center.x + x),
          y: Math.round(center.y + y),
          z: Math.round(center.z + z),
        });
      }
    }
  }

  return positions;
}
