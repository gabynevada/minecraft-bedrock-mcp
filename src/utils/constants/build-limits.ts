/**
 * Build tool limit constants
 * Appropriate limit values that account for the effect of optimization.
 */

/**
 * Block count limits before optimization.
 * Using fillBlocks significantly reduces the actual number of API calls.
 */
export const BUILD_LIMITS = {
  // Basic shapes (high optimization effect)
  CUBE: 100000, // 100K → 1-10 fillBlocks
  SPHERE: 50000, // 50K → 50-500 fillBlocks
  CYLINDER: 80000, // 80K → 20-200 fillBlocks
  ELLIPSOID: 60000, // 60K → 100-600 fillBlocks

  // Complex shapes (moderate optimization effect)
  TORUS: 40000, // 40K → 200-800 fillBlocks
  HYPERBOLOID: 30000, // 30K → 100-500 fillBlocks
  PARABOLOID: 30000, // 30K → 100-500 fillBlocks

  // Linear structures (low optimization effect)
  HELIX: 20000, // 20K → 5000-15000 fillBlocks (because it is linear)
  LINE: 10000, // 10K → 5000-8000 fillBlocks (because it is linear)

  // Special operations
  ROTATE: 50000, // 50K → depends on the original structure
  TRANSFORM: 50000, // 50K → depends on the original structure
} as const;
