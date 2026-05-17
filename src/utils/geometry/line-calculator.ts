/**
 * Line segment coordinate calculation library
 * Pure functions specialized for calculating line segment coordinates (3D Bresenham algorithm)
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculate line segment coordinates (3D Bresenham algorithm)
 * @param start Start coordinate of the line segment
 * @param end End coordinate of the line segment
 * @returns Array of coordinates that make up the line segment
 */
export function calculateLinePositions(
  start: Position,
  end: Position
): Position[] {
  const positions: Position[] = [];

  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);
  const dz = Math.abs(end.z - start.z);

  const sx = start.x < end.x ? 1 : -1;
  const sy = start.y < end.y ? 1 : -1;
  const sz = start.z < end.z ? 1 : -1;

  let errXY = dx - dy;
  let errXZ = dx - dz;
  let errYZ = dy - dz;

  let x = start.x;
  let y = start.y;
  let z = start.z;

  while (true) {
    positions.push({ x, y, z });

    if (x === end.x && y === end.y && z === end.z) break;

    const e2XY = 2 * errXY;
    const e2XZ = 2 * errXZ;
    const e2YZ = 2 * errYZ;

    if (e2XY > -dy && e2XZ > -dz) {
      errXY -= dy;
      errXZ -= dz;
      x += sx;
    }
    if (e2XY < dx && e2YZ > -dz) {
      errXY += dx;
      errYZ -= dz;
      y += sy;
    }
    if (e2XZ < dx && e2YZ < dy) {
      errXZ += dx;
      errYZ += dy;
      z += sz;
    }
  }

  return positions;
}
