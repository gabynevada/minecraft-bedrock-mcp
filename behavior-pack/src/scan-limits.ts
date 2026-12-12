// Generated from src/utils/constants/scan-limits.ts by scripts/sync-pack-sources.mjs. Do not edit.
/**
 * Scan tool limit constants.
 *
 * Reads use the pack's batched scripting API, never candidate-block probes.
 * Caps bound acquisition work and the rich optional export representations.
 */
export const SCAN_LIMITS = {
  /** Max columns for a single `heightmap` sweep (64 x 64). */
  MAX_HEIGHTMAP_COLUMNS: 4096,
  MAX_VOLUME_CELLS: 32768,
  VOLUME_BATCH: 512,
  MATERIAL_BATCH: 64,
  MIN_UNIFORM_VOLUME: 8192,
  MAX_UNIFORM_CHUNKS: 64,
  MAX_REGION_EXCEPTIONS: 64,
  REGION_BATCH: 2048,
  MAX_VIEW_RAYS: 4096,
  MAX_FIND_VOLUME: 4096,
  SURFACE_BATCH: 256,
  COMPACT_SURFACE_BATCH: 512,
  MAX_ECHOED_CELLS: 4096,
  /** Max cells (volume) for a single `probe`/`column` sweep. */
  MAX_PROBE_CELLS: 8000,
  /** Max candidate blocks per probe request. */
  MAX_PALETTE: 24,
  /** Worst-case probe ceiling: cells * palette.length. */
  MAX_TOTAL_PROBES: 20000,
  /** Don't echo an optimized `regions` form larger than this many boxes. */
  MAX_ECHOED_REGIONS: 2000,
} as const;

/** Only normalized, validated boxes qualify for an atomic native filter. */
export function canProbeUniform(
  from: { x: number; z: number },
  to: { x: number; z: number },
  volume: number
) {
  const chunks =
    (Math.floor(to.x / 16) - Math.floor(from.x / 16) + 1) *
    (Math.floor(to.z / 16) - Math.floor(from.z / 16) + 1);
  return (
    volume >= SCAN_LIMITS.MIN_UNIFORM_VOLUME &&
    volume <= SCAN_LIMITS.MAX_VOLUME_CELLS &&
    chunks <= SCAN_LIMITS.MAX_UNIFORM_CHUNKS
  );
}
