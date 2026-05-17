/**
 * Vector operation utilities.
 * Vector calculations in a 3D coordinate system.
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculates the centroid of a set of coordinates.
 * @param positions The array of coordinates
 * @returns The centroid coordinate
 */
export function calculateCentroid(positions: Position[]): Position {
  if (positions.length === 0) {
    return { x: 0, y: 0, z: 0 };
  }

  const sum = positions.reduce(
    (acc, pos) => ({
      x: acc.x + pos.x,
      y: acc.y + pos.y,
      z: acc.z + pos.z,
    }),
    { x: 0, y: 0, z: 0 }
  );

  return {
    x: Math.round(sum.x / positions.length),
    y: Math.round(sum.y / positions.length),
    z: Math.round(sum.z / positions.length),
  };
}

/**
 * Calculates the distance between two points.
 * @param point1 The first coordinate
 * @param point2 The second coordinate
 * @returns The distance
 */
export function calculateDistance(point1: Position, point2: Position): number {
  return Math.sqrt(
    Math.pow(point2.x - point1.x, 2) +
      Math.pow(point2.y - point1.y, 2) +
      Math.pow(point2.z - point1.z, 2)
  );
}
