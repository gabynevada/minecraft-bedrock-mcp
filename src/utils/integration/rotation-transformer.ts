/**
 * Rotation transformation integration
 * Combined processing of multiple rotations and preset direction specifications
 */

import { Position } from "../block-optimizer.js";
import { rotatePointsArray } from "../math/rotation-algorithms.js";
import { calculateCentroid } from "../math/vector-utils.js";

export interface RotationParams {
  axis: "x" | "y" | "z";
  angle: number; // Degrees
  origin: Position; // Center of rotation
}

export interface DirectionalParams {
  direction?: "+x" | "+y" | "+z" | "-x" | "-y" | "-z" | "custom";
  rotations?: RotationParams[]; // Multiple rotations (Euler angle support)
}

/**
 * Apply multiple rotations sequentially to a set of coordinates (Euler angle support)
 * @param positions Array of coordinates
 * @param rotations Array of rotation parameters
 * @returns Array of coordinates after rotation
 */
export function applyMultipleRotations(
  positions: Position[],
  rotations: RotationParams[]
): Position[] {
  let result = [...positions];

  for (const rotation of rotations) {
    result = rotatePointsArray(
      result,
      rotation.origin,
      rotation.axis,
      rotation.angle
    );
  }

  return result;
}

/**
 * Generate rotation parameters from a direction specification
 * @param direction Direction specification
 * @param origin Center of rotation
 * @returns Array of rotation parameters
 */
export function getRotationsFromDirection(
  direction: string,
  origin: Position
): RotationParams[] {
  const directions: Record<string, RotationParams[]> = {
    "+x": [{ axis: "z", angle: -90, origin }], // Y-axis structure toward the X-axis
    "-x": [{ axis: "z", angle: 90, origin }],
    "+y": [], // Default (no rotation)
    "-y": [{ axis: "z", angle: 180, origin }],
    "+z": [{ axis: "x", angle: 90, origin }], // Y-axis structure toward the Z-axis
    "-z": [{ axis: "x", angle: -90, origin }],
  };

  return directions[direction] || [];
}

/**
 * Apply a direction specification or multiple rotations to a set of coordinates
 * @param positions Array of coordinates
 * @param params Direction parameters
 * @returns Transformation result
 */
export function applyDirectionalTransform(
  positions: Position[],
  params: DirectionalParams
): {
  positions: Position[];
  transformInfo: string;
} {
  if (positions.length === 0) {
    return { positions, transformInfo: "" };
  }

  // Calculate the center of rotation (centroid)
  const origin = calculateCentroid(positions);

  let rotations: RotationParams[] = [];
  let transformInfo = "";

  if (params.direction && params.direction !== "+y") {
    // Preset direction specification
    if (params.direction === "custom" && params.rotations) {
      rotations = params.rotations;
      transformInfo = `custom rotations (${rotations.length} steps)`;
    } else {
      rotations = getRotationsFromDirection(params.direction, origin);
      transformInfo = `oriented to ${params.direction}`;
    }
  } else if (params.rotations) {
    // Direct rotation specification
    rotations = params.rotations;
    transformInfo = `custom rotations (${rotations.length} steps)`;
  }

  if (rotations.length === 0) {
    return { positions, transformInfo: "" };
  }

  const transformedPositions = applyMultipleRotations(positions, rotations);

  return {
    positions: transformedPositions,
    transformInfo: transformInfo ? ` (${transformInfo})` : "",
  };
}
