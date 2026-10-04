interface Location {
  x: number;
  y: number;
  z: number;
}

export interface RegionReadiness {
  loaded: boolean;
  checked: number;
}

const MAX_PROBES = 4096;

/**
 * Check every intersecting chunk and vertical section without reading block
 * permutations or walking the region's volume. The exact lower/upper Y bounds
 * are included: a loaded ground-level section does not prove a sky build ready.
 * Native unloaded/out-of-world exceptions are conservatively not ready.
 */
export async function probeLoadedRegion(
  from: Location,
  to: Location,
  isValid: (location: Location) => boolean,
  checkpoint: () => Promise<void> | undefined
): Promise<RegionReadiness> {
  const lower = {
    x: Math.floor(Math.min(from.x, to.x)),
    y: Math.floor(Math.min(from.y, to.y)),
    z: Math.floor(Math.min(from.z, to.z)),
  };
  const upper = {
    x: Math.floor(Math.max(from.x, to.x)),
    y: Math.floor(Math.max(from.y, to.y)),
    z: Math.floor(Math.max(from.z, to.z)),
  };
  if (
    ![lower.x, lower.y, lower.z, upper.x, upper.y, upper.z].every(
      Number.isSafeInteger
    )
  ) {
    return { loaded: false, checked: 0 };
  }

  const firstX = Math.floor(lower.x / 16);
  const lastX = Math.floor(upper.x / 16);
  const firstY = Math.floor(lower.y / 16);
  const lastY = Math.floor(upper.y / 16);
  const firstZ = Math.floor(lower.z / 16);
  const lastZ = Math.floor(upper.z / 16);
  const extraTop = upper.y !== Math.max(lower.y, lastY * 16);
  const count =
    (lastX - firstX + 1) *
    (lastZ - firstZ + 1) *
    (lastY - firstY + 1 + Number(extraTop));
  if (count > MAX_PROBES) return { loaded: false, checked: 0 };

  const heights: number[] = [];
  for (let sectionY = firstY; sectionY <= lastY; sectionY++) {
    heights.push(Math.max(lower.y, sectionY * 16));
  }
  if (extraTop) heights.push(upper.y);

  let checked = 0;
  for (let chunkX = firstX; chunkX <= lastX; chunkX++) {
    const x = Math.max(lower.x, chunkX * 16);
    for (let chunkZ = firstZ; chunkZ <= lastZ; chunkZ++) {
      const z = Math.max(lower.z, chunkZ * 16);
      for (const y of heights) {
        if (checked % 16 === 0) {
          const pause = checkpoint();
          if (pause) await pause;
        }
        checked++;
        try {
          if (isValid({ x, y, z }) !== true) return { loaded: false, checked };
        } catch {
          return { loaded: false, checked };
        }
      }
    }
  }
  return { loaded: true, checked };
}
