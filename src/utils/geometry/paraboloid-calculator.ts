/**
 * Paraboloid coordinate calculation library
 * Pure functions specialized for calculating coordinates of paraboloid structures
 */

import { Position } from "../block-optimizer.js";
import { calculateCirclePositions } from "./cylinder-calculator.js";

/**
 * Calculate paraboloid coordinates
 * @param center Center of the first layer along the axis
 * @param radius Maximum radius of the paraboloid
 * @param height Height of the paraboloid
 * @param direction Side of the axis to which the wide end opens
 * @param hollow Whether to make it hollow
 * @param axis Axis along which the paraboloid stands
 * @returns Array of coordinates that make up the paraboloid
 */
export function calculateParaboloidPositions(
  center: Position,
  radius: number,
  height: number,
  direction: "positive" | "negative" = "positive",
  hollow: boolean = false,
  axis: "x" | "y" | "z" = "y"
): Position[] {
  const positions: Position[] = [];

  const steps = height;
  for (let i = 0; i < steps; i++) {
    // A single layer is the wide end. Otherwise the first one is the tip.
    const progress = steps > 1 ? i / (steps - 1) : 1;
    const offset = direction === "positive" ? i : height - 1 - i;
    positions.push(
      ...calculateCirclePositions(
        center,
        radius * Math.sqrt(progress),
        axis,
        offset,
        hollow
      )
    );
  }

  return positions;
}
