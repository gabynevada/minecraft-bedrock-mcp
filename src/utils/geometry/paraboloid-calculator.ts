/**
 * Paraboloid coordinate calculation library
 * Pure functions specialized for calculating coordinates of paraboloid structures
 */

import { Position } from "../block-optimizer.js";
import { calculateCirclePositions } from "./cylinder-calculator.js";

/**
 * Calculate paraboloid coordinates
 * @param center Center coordinate of the paraboloid
 * @param radius Maximum radius of the paraboloid
 * @param height Height of the paraboloid
 * @param direction Direction of the paraboloid (upward or downward)
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the paraboloid
 */
export function calculateParaboloidPositions(
  center: Position,
  radius: number,
  height: number,
  direction: "up" | "down" = "up",
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  const steps = height;
  for (let i = 0; i < steps; i++) {
    const progress = i / (steps - 1);
    const y = direction === "up" ? i : height - 1 - i;
    const currentRadius = radius * Math.sqrt(progress);

    if (currentRadius > 0) {
      const circlePositions = calculateCirclePositions(
        { x: center.x, y: center.y + y, z: center.z },
        currentRadius,
        "y",
        0,
        hollow
      );

      positions.push(...circlePositions);
    }
  }

  return positions;
}
