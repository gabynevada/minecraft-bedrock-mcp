/**
 * Bezier curve coordinate calculation utility
 * Implemented based on the variable control point Bezier curves of makecode-minecraft-geometry-ext
 */

import {
  bernsteinBasis,
  calculateDistance,
  removeDuplicatePositions,
} from "./coordinate-utils.js";

/** The basis weights add up to slightly less than 1, which must not push a
 * whole coordinate into the block below. */
const ROUNDING_SLACK = 1e-6;

export interface Position {
  x: number;
  y: number;
  z: number;
}

/**
 * Calculate the coordinates of a Bezier curve (supports variable control points)
 *
 * @param startPoint Start point
 * @param endPoint End point
 * @param controlPoints Array of control points (one or more)
 * @param segments Number of segments (default: 50)
 * @returns Array of coordinates
 *
 * @example
 * ```typescript
 * // Cubic Bezier curve (2 control points)
 * const positions = calculateBezierPositions(
 *   { x: 0, y: 70, z: 0 },
 *   { x: 60, y: 70, z: 30 },
 *   [{ x: 20, y: 85, z: 10 }, { x: 40, y: 60, z: 20 }],
 *   100
 * );
 *
 * // Quadratic Bezier curve (1 control point)
 * const simplePositions = calculateBezierPositions(
 *   { x: 0, y: 70, z: 0 },
 *   { x: 30, y: 70, z: 30 },
 *   [{ x: 15, y: 90, z: 15 }],
 *   50
 * );
 * ```
 */
export function calculateBezierPositions(
  startPoint: Position,
  endPoint: Position,
  controlPoints: Position[],
  segments: number = 50
): Position[] {
  if (controlPoints.length === 0) {
    // Straight line when there are no control points
    return calculateLinearPath(startPoint, endPoint, segments);
  }

  // Combine all points into a single array
  const allPoints = [startPoint, ...controlPoints, endPoint];
  const n = allPoints.length - 1; // Degree of the Bezier curve

  const positions: Position[] = [];
  let lastX = -Infinity;
  let lastY = -Infinity;
  let lastZ = -Infinity;

  // Vary the parameter t from 0 to 1
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    let x = 0;
    let y = 0;
    let z = 0;

    // Calculate the Bezier curve using Bernstein basis polynomials
    for (let j = 0; j <= n; j++) {
      const point = allPoints[j];
      if (!point) continue;
      const basis = bernsteinBasis(j, n, t);
      x += point.x * basis;
      y += point.y * basis;
      z += point.z * basis;
    }

    // Round to integer coordinates
    const roundedX = Math.floor(x + ROUNDING_SLACK);
    const roundedY = Math.floor(y + ROUNDING_SLACK);
    const roundedZ = Math.floor(z + ROUNDING_SLACK);

    // Avoid duplicates
    if (roundedX !== lastX || roundedY !== lastY || roundedZ !== lastZ) {
      positions.push({ x: roundedX, y: roundedY, z: roundedZ });
      lastX = roundedX;
      lastY = roundedY;
      lastZ = roundedZ;
    }
  }

  return positions;
}

/**
 * Calculate a straight-line path
 */
function calculateLinearPath(
  start: Position,
  end: Position,
  segments: number
): Position[] {
  const positions: Position[] = [];

  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    positions.push({
      x: Math.floor(start.x + (end.x - start.x) * t),
      y: Math.floor(start.y + (end.y - start.y) * t),
      z: Math.floor(start.z + (end.z - start.z) * t),
    });
  }

  return removeDuplicatePositions(positions);
}

/**
 * Estimate the arc length of a Bezier curve (used for adaptive segment count calculation)
 *
 * @param startPoint Start point
 * @param endPoint End point
 * @param controlPoints Array of control points
 * @param samplePoints Number of sample points (default: 100)
 * @returns Estimated arc length
 */
export function estimateBezierArcLength(
  startPoint: Position,
  endPoint: Position,
  controlPoints: Position[],
  samplePoints: number = 100
): number {
  const allPoints = [startPoint, ...controlPoints, endPoint];
  const n = allPoints.length - 1;

  let totalLength = 0;
  let prevPoint: Position | null = null;

  for (let i = 0; i <= samplePoints; i++) {
    const t = i / samplePoints;
    let x = 0;
    let y = 0;
    let z = 0;

    for (let j = 0; j <= n; j++) {
      const point = allPoints[j];
      if (!point) continue;
      const basis = bernsteinBasis(j, n, t);
      x += point.x * basis;
      y += point.y * basis;
      z += point.z * basis;
    }

    const currentPoint = { x, y, z };

    if (prevPoint !== null) {
      totalLength += calculateDistance(
        prevPoint.x,
        prevPoint.y,
        prevPoint.z,
        currentPoint.x,
        currentPoint.y,
        currentPoint.z
      );
    }

    prevPoint = currentPoint;
  }

  return totalLength;
}

/**
 * Calculate the adaptive segment count
 * Automatically determines an appropriate number of segments based on arc length
 *
 * @param startPoint Start point
 * @param endPoint End point
 * @param controlPoints Array of control points
 * @param blocksPerUnit Number of blocks per unit (default: 1)
 * @returns Recommended number of segments
 */
export function calculateAdaptiveSegments(
  startPoint: Position,
  endPoint: Position,
  controlPoints: Position[],
  blocksPerUnit: number = 1
): number {
  const arcLength = estimateBezierArcLength(
    startPoint,
    endPoint,
    controlPoints
  );
  const segments = Math.ceil(arcLength * blocksPerUnit);

  // Clamp to a range between a minimum of 50 and a maximum of 1000
  return Math.max(50, Math.min(1000, segments));
}

/**
 * Cubic Bezier curve (simplified version with 2 control points)
 *
 * @param start Start point
 * @param end End point
 * @param control1 Control point 1
 * @param control2 Control point 2
 * @param segments Number of segments
 * @returns Array of coordinates
 */
export function calculateCubicBezier(
  start: Position,
  end: Position,
  control1: Position,
  control2: Position,
  segments: number = 50
): Position[] {
  return calculateBezierPositions(start, end, [control1, control2], segments);
}

/**
 * Quadratic Bezier curve (simplified version with 1 control point)
 *
 * @param start Start point
 * @param end End point
 * @param control Control point
 * @param segments Number of segments
 * @returns Array of coordinates
 */
export function calculateQuadraticBezier(
  start: Position,
  end: Position,
  control: Position,
  segments: number = 50
): Position[] {
  return calculateBezierPositions(start, end, [control], segments);
}
