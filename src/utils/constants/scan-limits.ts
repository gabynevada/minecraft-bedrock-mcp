/**
 * Scan tool limit constants.
 *
 * Bedrock has no bulk block-read; every voxel-level readback costs one
 * command per cell per candidate block. These caps bound the worst-case
 * probe count and steer callers to the cheap `heightmap` mode first.
 */
export const SCAN_LIMITS = {
  /** Max columns for a single `heightmap` sweep (64 x 64). */
  MAX_HEIGHTMAP_COLUMNS: 4096,
  /** Max cells (volume) for a single `probe`/`column` sweep. */
  MAX_PROBE_CELLS: 8000,
  /** Max candidate blocks per probe request. */
  MAX_PALETTE: 24,
  /** Worst-case probe ceiling: cells * palette.length. */
  MAX_TOTAL_PROBES: 20000,
  /** Don't echo an optimized `regions` form larger than this many boxes. */
  MAX_ECHOED_REGIONS: 2000,
} as const;
