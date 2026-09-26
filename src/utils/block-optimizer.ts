/**
 * Block coordinate optimization library
 * Decomposes a set of coordinates into the minimum number of cuboids
 * to speed up builds using fillBlocks.
 */

export interface Position {
  x: number;
  y: number;
  z: number;
}

export interface Rectangle {
  from: Position;
  to: Position;
}

export interface OptimizationResult {
  rectangles: Rectangle[];
  originalBlockCount: number;
  fillOperationCount: number;
  compressionRatio: number;
}

/**
 * Decomposes a set of coordinates into the minimum number of cuboids (greedy algorithm).
 * Achieves significant speedup by using the Socket-BE API's fillBlocks.
 */
export function optimizeBlocks(positions: Position[]): OptimizationResult {
  if (positions.length === 0) {
    return {
      rectangles: [],
      originalBlockCount: 0,
      fillOperationCount: 0,
      compressionRatio: 1,
    };
  }

  // Sort coordinates and build a grid
  const xs = [...new Set(positions.map((p) => p.x))].sort((a, b) => a - b);
  const ys = [...new Set(positions.map((p) => p.y))].sort((a, b) => a - b);
  const zs = [...new Set(positions.map((p) => p.z))].sort((a, b) => a - b);

  // Set used to check whether a block exists
  const blocks = new Set(positions.map((p) => `${p.x},${p.y},${p.z}`));
  // Curves can round several sample points onto the same block. Count the
  // unique destinations before the greedy pass consumes the set.
  const originalCount = blocks.size;
  const rectangles: Rectangle[] = [];

  // Greedily search for large cuboids first
  for (let x1 = 0; x1 < xs.length; x1++) {
    for (let y1 = 0; y1 < ys.length; y1++) {
      for (let z1 = 0; z1 < zs.length; z1++) {
        // Check whether the start point is still available
        const x1v = xs[x1];
        const y1v = ys[y1];
        const z1v = zs[z1];
        if (x1v === undefined || y1v === undefined || z1v === undefined)
          continue;
        const startKey = `${x1v},${y1v},${z1v}`;
        if (!blocks.has(startKey)) continue;

        // Find the largest cuboid starting from this point
        let maxX = x1,
          maxY = y1,
          maxZ = z1;

        // Expand along the X axis
        for (let x2 = x1; x2 < xs.length; x2++) {
          // The grid only stores coordinates that contain blocks, so two
          // grid-adjacent values may be far apart in world space. A fill is
          // contiguous, so refuse to span a gap (would over-cover the void).
          if (x2 > x1) {
            const prev = xs[x2 - 1];
            const cur = xs[x2];
            if (prev === undefined || cur === undefined || cur !== prev + 1)
              break;
          }
          let canExpand = true;
          for (let y = y1; y <= maxY; y++) {
            for (let z = z1; z <= maxZ; z++) {
              if (!blocks.has(`${xs[x2]},${ys[y]},${zs[z]}`)) {
                canExpand = false;
                break;
              }
            }
            if (!canExpand) break;
          }
          if (canExpand) maxX = x2;
          else break;
        }

        // Expand along the Y axis
        for (let y2 = y1; y2 < ys.length; y2++) {
          if (y2 > y1) {
            const prev = ys[y2 - 1];
            const cur = ys[y2];
            if (prev === undefined || cur === undefined || cur !== prev + 1)
              break;
          }
          let canExpand = true;
          for (let x = x1; x <= maxX; x++) {
            for (let z = z1; z <= maxZ; z++) {
              if (!blocks.has(`${xs[x]},${ys[y2]},${zs[z]}`)) {
                canExpand = false;
                break;
              }
            }
            if (!canExpand) break;
          }
          if (canExpand) maxY = y2;
          else break;
        }

        // Expand along the Z axis
        for (let z2 = z1; z2 < zs.length; z2++) {
          if (z2 > z1) {
            const prev = zs[z2 - 1];
            const cur = zs[z2];
            if (prev === undefined || cur === undefined || cur !== prev + 1)
              break;
          }
          let canExpand = true;
          for (let x = x1; x <= maxX; x++) {
            for (let y = y1; y <= maxY; y++) {
              if (!blocks.has(`${xs[x]},${ys[y]},${zs[z2]}`)) {
                canExpand = false;
                break;
              }
            }
            if (!canExpand) break;
          }
          if (canExpand) maxZ = z2;
          else break;
        }

        // Create the cuboid
        const maxXv = xs[maxX];
        const maxYv = ys[maxY];
        const maxZv = zs[maxZ];
        if (maxXv === undefined || maxYv === undefined || maxZv === undefined)
          continue;
        const rect: Rectangle = {
          from: { x: x1v, y: y1v, z: z1v },
          to: { x: maxXv, y: maxYv, z: maxZv },
        };
        rectangles.push(rect);

        // Remove the blocks that were used
        for (let x = x1; x <= maxX; x++) {
          for (let y = y1; y <= maxY; y++) {
            for (let z = z1; z <= maxZ; z++) {
              blocks.delete(`${xs[x]},${ys[y]},${zs[z]}`);
            }
          }
        }
      }
    }
  }

  const fillCount = rectangles.length;

  return {
    rectangles,
    originalBlockCount: originalCount,
    fillOperationCount: fillCount,
    compressionRatio: originalCount / fillCount,
  };
}

/**
 * Calculates the volume of a cuboid.
 */
export function calculateVolume(rect: Rectangle): number {
  return (
    (rect.to.x - rect.from.x + 1) *
    (rect.to.y - rect.from.y + 1) *
    (rect.to.z - rect.from.z + 1)
  );
}

/**
 * Produces statistics about the optimization result.
 */
export function getOptimizationStats(result: OptimizationResult): string {
  if (result.compressionRatio >= 10) {
    return `High-efficiency optimization: ${result.compressionRatio.toFixed(1)}x compression (${result.fillOperationCount} fillBlocks operations)`;
  } else if (result.compressionRatio >= 2) {
    return `Optimization: ${result.compressionRatio.toFixed(2)}x compression (${result.fillOperationCount} fillBlocks operations)`;
  } else {
    return `Linear structure, so compression ratio is ${result.compressionRatio.toFixed(2)}x (placed individually)`;
  }
}
