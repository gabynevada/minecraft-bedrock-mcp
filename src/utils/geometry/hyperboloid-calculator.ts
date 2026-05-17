/**
 * Hyperboloid coordinate calculation library
 * Pure functions specialized for calculating coordinates of hyperboloid structures
 */

import { Position } from "../block-optimizer.js";
import { calculateCirclePositions } from "./cylinder-calculator.js";

/**
 * Calculate hyperboloid coordinates
 * @param center Center coordinate of the hyperboloid
 * @param radius Reference radius of the hyperboloid
 * @param height Height of the hyperboloid
 * @param waist Waist (constriction) factor of the hyperboloid (0.1-1.0)
 * @param hollow Whether to make it hollow
 * @returns Array of coordinates that make up the hyperboloid
 */
export function calculateHyperboloidPositions(
  center: Position,
  radius: number,
  height: number,
  waist: number = 0.5,
  hollow: boolean = false
): Position[] {
  const positions: Position[] = [];

  const steps = height;
  for (let i = 0; i < steps; i++) {
    const y = i - height / 2;
    const normalizedY = y / (height / 2);
    const currentRadius =
      radius * Math.sqrt(waist * waist + normalizedY * normalizedY);

    const circlePositions = calculateCirclePositions(
      { x: center.x, y: center.y + y, z: center.z },
      currentRadius,
      "y",
      0,
      hollow
    );

    positions.push(...circlePositions);
  }

  return positions;
}
