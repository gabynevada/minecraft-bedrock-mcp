import type { World } from "../types/minecraft.js";
import {
  SCAN_LIMITS,
  canProbeUniform,
} from "../utils/constants/scan-limits.js";
import { volumePosition } from "./grid.js";
import type { Bounds3 } from "./types.js";

export interface RegionSlice {
  offset: number;
  count: number;
  selection?: number[];
  ranges?: [number, number][];
}

/** Plan an initial scan or recovery against the current coverage grid.
 * Only untouched or entirely unloaded slices qualify for a full retry.
 * Pool small gaps across slices to avoid sending one request per gap. */
export function planVolumeReads(
  capabilities: Pick<
    World,
    "supportsRegionReads" | "supportsRegionRanges" | "supportsUniformRegions"
  >,
  bounds: Bounds3,
  indices: Uint16Array,
  retry?: ReadonlySet<number>
) {
  const slices: RegionSlice[] = [];
  const locations = [];
  for (
    let offset = 0;
    offset < indices.length;
    offset += SCAN_LIMITS.REGION_BATCH
  ) {
    const count = Math.min(SCAN_LIMITS.REGION_BATCH, indices.length - offset);
    if (capabilities.supportsRegionReads && (!retry || retry.has(offset))) {
      slices.push({ offset, count });
      continue;
    }
    const missing: number[] = [];
    for (let i = 0; i < count; i++) if (!indices[offset + i]) missing.push(i);
    if (
      capabilities.supportsRegionReads &&
      capabilities.supportsRegionRanges &&
      missing.length > SCAN_LIMITS.VOLUME_BATCH &&
      missing.length < count
    ) {
      const ranges: [number, number][] = [];
      for (const i of missing) {
        const last = ranges[ranges.length - 1];
        if (last && last[0] + last[1] === i) last[1]++;
        else ranges.push([i, 1]);
      }
      slices.push({ offset, count, selection: missing, ranges });
    } else {
      for (const i of missing)
        locations.push(volumePosition(bounds, offset + i));
    }
  }
  // A fully cold scan can try again after loading. Partial recovery must
  // preserve all previously observed positions, even if the world changed.
  const probeUniform =
    capabilities.supportsUniformRegions === true &&
    locations.length === 0 &&
    slices[0]?.offset === 0 &&
    canProbeUniform(bounds.min, bounds.max, indices.length) &&
    (!retry || (retry.size === slices.length && indices.every((i) => i === 0)));
  return { slices, locations, probeUniform };
}

interface MixedHint {
  expires: number;
  remaining: number;
}
const mixed = new WeakMap<World | AbortSignal, Map<string, MixedHint>>();

/** Cache only a scheduling decision. Every cell still comes from this scan.
 * Re-probe after eight uses, a minute, a possible write, or a single-material
 * scan. Cold reloads and partial recovery are planned independently. */
export function volumeStrategy(
  world: World,
  bounds: Bounds3,
  principal?: { role: string; principal: string }
) {
  const scope = world.connectionSignal ?? world;
  let hints = mixed.get(scope);
  if (!hints) mixed.set(scope, (hints = new Map()));
  const key = JSON.stringify([
    world.mutationEpoch,
    principal?.role,
    principal?.principal,
    bounds,
  ]);
  const hint = hints.get(key);
  const parallel = !!hint && hint.expires > Date.now() && hint.remaining > 0;
  if (parallel) hint.remaining--;
  return {
    parallel,
    observed(isMixed: boolean) {
      if (!isMixed) {
        hints.delete(key);
        return;
      }
      if (parallel) return;
      hints.delete(key);
      if (hints.size >= 128) hints.delete(hints.keys().next().value!);
      hints.set(key, { expires: Date.now() + 60_000, remaining: 8 });
    },
  };
}
