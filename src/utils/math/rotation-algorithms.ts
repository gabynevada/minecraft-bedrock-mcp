/**
 * 3D rotation calculation algorithms.
 * Accurate 3D rotation calculations using Rodrigues' rotation formula.
 */

import { Position } from "../block-optimizer.js";

/**
 * Rounds to the nearest integer, normalizing the negative zero that
 * `Math.round` produces for tiny negative inputs (e.g. `Math.round(-1e-16)`).
 * `-0` is value-equal to `0` but distinct under `Object.is`, JSON, and string
 * keys, which silently corrupts coordinate de-duplication downstream.
 */
function roundCoord(value: number): number {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
}

/**
 * Rotates a single 3D coordinate around the specified axis (Rodrigues' rotation formula).
 * @param point The coordinate to rotate
 * @param origin The center of rotation
 * @param axis The axis of rotation
 * @param angleDegrees The rotation angle (in degrees)
 * @returns The rotated coordinate
 */
export function rotatePoint3D(
  point: { x: number; y: number; z: number },
  origin: { x: number; y: number; z: number },
  axis: "x" | "y" | "z",
  angleDegrees: number
): { x: number; y: number; z: number } {
  // Unit vector components representing the rotation axis
  const nx = axis === "x" ? 1 : 0;
  const ny = axis === "y" ? 1 : 0;
  const nz = axis === "z" ? 1 : 0;

  // Convert the angle to radians
  const radians = angleDegrees * (Math.PI / 180);

  // Rotation matrix (Rodrigues' rotation formula)
  const sin = Math.sin(radians);
  const cos = Math.cos(radians);
  const c1 = 1 - cos;

  // Rotation matrix elements (row-major: r<row><col>)
  const r00 = c1 * (nx * nx) + cos;
  const r01 = c1 * (nx * ny) - nz * sin;
  const r02 = c1 * (nx * nz) + ny * sin;
  const r10 = c1 * (nx * ny) + nz * sin;
  const r11 = c1 * (ny * ny) + cos;
  const r12 = c1 * (ny * nz) - nx * sin;
  const r20 = c1 * (nx * nz) - ny * sin;
  const r21 = c1 * (ny * nz) + nx * sin;
  const r22 = c1 * (nz * nz) + cos;

  // Convert the coordinate to relative coordinates
  const relativeX = point.x - origin.x;
  const relativeY = point.y - origin.y;
  const relativeZ = point.z - origin.z;

  // Apply the rotation matrix to the relative coordinates
  const rotatedX = r00 * relativeX + r01 * relativeY + r02 * relativeZ;
  const rotatedY = r10 * relativeX + r11 * relativeY + r12 * relativeZ;
  const rotatedZ = r20 * relativeX + r21 * relativeY + r22 * relativeZ;

  // Convert back to absolute coordinates and return
  return {
    x: roundCoord(origin.x + rotatedX),
    y: roundCoord(origin.y + rotatedY),
    z: roundCoord(origin.z + rotatedZ),
  };
}

/**
 * Rotates an array of coordinates around the specified axis.
 * @param points The array of coordinates to rotate
 * @param origin The center of rotation
 * @param axis The axis of rotation
 * @param angleDegrees The rotation angle (in degrees)
 * @returns The rotated array of coordinates
 */
export function rotatePointsArray(
  points: Position[],
  origin: Position,
  axis: "x" | "y" | "z",
  angleDegrees: number
): Position[] {
  return points.map((point) =>
    rotatePoint3D(point, origin, axis, angleDegrees)
  );
}
