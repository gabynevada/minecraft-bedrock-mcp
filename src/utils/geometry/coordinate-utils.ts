/**
 * Unified coordinate calculation utilities
 * Based on the design of makecode-minecraft-geometry-ext
 * Provides common operations such as coordinate validation, normalization, and distance calculation
 */

/**
 * Coordinate boundary constants for the Minecraft world
 */
export const WORLD_BOUNDS = {
  X_MIN: -30000000,
  X_MAX: 30000000,
  Y_MIN: -64,
  Y_MAX: 319,
  Z_MIN: -30000000,
  Z_MAX: 30000000,
} as const;

/**
 * Normalize a coordinate into the valid range
 */
export function normalizeCoordinate(
  coord: number,
  min: number,
  max: number
): number {
  const normalized = Math.round(coord);
  return Math.max(min, Math.min(max, normalized));
}

/**
 * Validate whether the coordinates are within the valid range
 */
export function validateCoordinates(x: number, y: number, z: number): boolean {
  return (
    x >= WORLD_BOUNDS.X_MIN &&
    x <= WORLD_BOUNDS.X_MAX &&
    y >= WORLD_BOUNDS.Y_MIN &&
    y <= WORLD_BOUNDS.Y_MAX &&
    z >= WORLD_BOUNDS.Z_MIN &&
    z <= WORLD_BOUNDS.Z_MAX
  );
}

/**
 * Calculate the Euclidean distance in 3D space
 */
export function calculateDistance(
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dz = z2 - z1;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Remove duplicates from an array of coordinates
 * Deduplication using a MakeCode-compatible approach
 */
export function removeDuplicatePositions(
  positions: { x: number; y: number; z: number }[]
): { x: number; y: number; z: number }[] {
  const seen = new Set<string>();
  const unique: { x: number; y: number; z: number }[] = [];

  for (const pos of positions) {
    const key = `${pos.x},${pos.y},${pos.z}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(pos);
    }
  }

  return unique;
}

/**
 * Calculate the Bernstein basis polynomial (for Bezier curves)
 * @param i Index
 * @param n Degree
 * @param t Parameter (0-1)
 */
export function bernsteinBasis(i: number, n: number, t: number): number {
  const binomialCoeff = factorial(n) / (factorial(i) * factorial(n - i));
  return binomialCoeff * Math.pow(t, i) * Math.pow(1 - t, n - i);
}

/**
 * Factorial calculation (supports small numbers only)
 */
function factorial(n: number): number {
  if (n <= 1) return 1;
  let result = 1;
  for (let i = 2; i <= n; i++) {
    result *= i;
  }
  return result;
}
