/**
 * Hyperboloid coordinate calculation library
 * Pure functions specialized for calculating coordinates of hyperboloid structures
 */

import { Position } from "../block-optimizer.js";
import { calculateCirclePositions } from "./cylinder-calculator.js";

/**
 * Calculate hyperboloid coordinates
 * @param center Center of the base, the first layer along the axis
 * @param radius Reference radius of the hyperboloid
 * @param height Height of the hyperboloid
 * @param waist Waist (constriction) factor of the hyperboloid (0.1-1.0)
 * @param hollow Whether to make it hollow
 * @param axis Axis along which the hyperboloid stands
 * @returns Array of coordinates that make up the hyperboloid
 */
export function calculateHyperboloidPositions(
  center: Position,
  radius: number,
  height: number,
  waist: number = 0.5,
  hollow: boolean = false,
  axis: "x" | "y" | "z" = "y"
): Position[] {
  const positions: Position[] = [];

  const steps = height;
  for (let i = 0; i < steps; i++) {
    const fromWaist = (i - height / 2) / (height / 2);
    const currentRadius =
      radius * Math.sqrt(waist * waist + fromWaist * fromWaist);

    const circlePositions = calculateCirclePositions(
      center,
      currentRadius,
      axis,
      i,
      hollow
    );

    positions.push(...circlePositions);
  }

  return positions;
}
