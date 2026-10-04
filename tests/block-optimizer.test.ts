import { expect, test, describe } from "bun:test";
import {
  optimizeBlocks,
  calculateVolume,
  getOptimizationStats,
  type Position,
  type Rectangle,
} from "../src/utils/block-optimizer.js";

const key = (p: Position) => `${p.x},${p.y},${p.z}`;

/** Expand a rectangle into every coordinate it covers (inclusive bounds). */
function expand(rect: Rectangle): Position[] {
  const out: Position[] = [];
  for (let x = rect.from.x; x <= rect.to.x; x++) {
    for (let y = rect.from.y; y <= rect.to.y; y++) {
      for (let z = rect.from.z; z <= rect.to.z; z++) {
        out.push({ x, y, z });
      }
    }
  }
  return out;
}

describe("calculateVolume", () => {
  test("counts inclusive bounds", () => {
    expect(
      calculateVolume({ from: { x: 0, y: 0, z: 0 }, to: { x: 1, y: 1, z: 1 } })
    ).toBe(8);
    expect(
      calculateVolume({ from: { x: 5, y: 5, z: 5 }, to: { x: 5, y: 5, z: 5 } })
    ).toBe(1);
  });
});

describe("optimizeBlocks", () => {
  test("duplicate curve samples count as one destination", () => {
    const r = optimizeBlocks([
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    ]);
    expect(r.originalBlockCount).toBe(2);
    expect(r.fillOperationCount).toBe(1);
    expect(r.compressionRatio).toBe(2);
  });
  test("empty input yields an empty, neutral result", () => {
    const r = optimizeBlocks([]);
    expect(r.rectangles).toEqual([]);
    expect(r.originalBlockCount).toBe(0);
    expect(r.fillOperationCount).toBe(0);
    expect(r.compressionRatio).toBe(1);
  });

  test("a solid cuboid collapses to a single fill operation", () => {
    const positions: Position[] = [];
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 5; y++)
        for (let z = 0; z < 5; z++) positions.push({ x, y, z });

    const r = optimizeBlocks(positions);
    expect(r.originalBlockCount).toBe(125);
    expect(r.fillOperationCount).toBe(1);
    expect(r.compressionRatio).toBe(125);
    expect(r.rectangles[0]).toEqual({
      from: { x: 0, y: 0, z: 0 },
      to: { x: 4, y: 4, z: 4 },
    });
  });

  test("rectangles exactly reconstruct the input with no gaps or overlaps", () => {
    // An L-shaped region that cannot be a single cuboid.
    const positions: Position[] = [];
    for (let x = 0; x < 6; x++) positions.push({ x, y: 0, z: 0 });
    for (let z = 1; z < 4; z++) positions.push({ x: 0, y: 0, z });

    const r = optimizeBlocks(positions);
    const covered: string[] = [];
    for (const rect of r.rectangles) {
      for (const p of expand(rect)) covered.push(key(p));
    }
    // No overlaps: every covered cell is unique.
    expect(new Set(covered).size).toBe(covered.length);
    // Exact coverage: covered set equals the input set.
    expect(new Set(covered)).toEqual(new Set(positions.map(key)));
    expect(r.fillOperationCount).toBeLessThan(positions.length);
  });

  // Regression: the greedy optimizer reasons in grid-index space but emits
  // rectangles in world-coordinate space. Two points that share two axes but
  // have a gap on the third must NOT be merged into one rectangle that fills
  // every cell between them (that would place 51 blocks for 2 requested).
  // Fixed by the world-contiguity guard in the expansion loops.
  test("does not over-cover two distant collinear points", () => {
    const r = optimizeBlocks([
      { x: 0, y: 0, z: 0 },
      { x: 50, y: 0, z: 0 },
    ]);
    const covered = r.rectangles.flatMap(expand).map(key);
    expect(new Set(covered)).toEqual(new Set(["0,0,0", "50,0,0"]));
  });

  test("a sparse scatter cannot be compressed below one fill per block", () => {
    const positions: Position[] = [
      { x: 0, y: 0, z: 0 },
      { x: 10, y: 5, z: 2 },
      { x: -7, y: 3, z: 9 },
    ];
    const r = optimizeBlocks(positions);
    expect(r.fillOperationCount).toBe(3);
    expect(r.compressionRatio).toBe(1);
  });

  test("large sparse diagonals preserve exact coverage, order and input", () => {
    const positions = Array.from({ length: 512 }, (_, i) => ({
      x: i,
      y: (i % 256) - 60,
      z: 0 - i,
    }));
    const input = [...positions].reverse();
    input.push(positions[0]!); // duplicate must not produce an extra fill
    const before = structuredClone(input);
    const result = optimizeBlocks(input);
    expect(result.originalBlockCount).toBe(512);
    expect(result.rectangles).toEqual(
      positions.map((p) => ({ from: p, to: p }))
    );
    expect(input).toEqual(before);
  });

  test("mixed sparse cuboids preserve deterministic non-overlapping coverage", () => {
    let seed = 12345;
    for (let trial = 0; trial < 40; trial++) {
      const positions: Position[] = [];
      for (let x = -3; x <= 3; x++)
        for (let y = -2; y <= 2; y++)
          for (let z = -3; z <= 3; z++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            if (seed % 3) positions.push({ x, y, z });
          }
      const r = optimizeBlocks(positions);
      const covered = r.rectangles.flatMap(expand).map(key);
      expect(new Set(covered).size).toBe(covered.length);
      expect(new Set(covered)).toEqual(new Set(positions.map(key)));
      expect(optimizeBlocks([...positions].reverse()).rectangles).toEqual(
        r.rectangles
      );
    }
  });
});

describe("getOptimizationStats", () => {
  test("describes a high-efficiency compression", () => {
    const positions: Position[] = [];
    for (let x = 0; x < 10; x++)
      for (let y = 0; y < 10; y++)
        for (let z = 0; z < 10; z++) positions.push({ x, y, z });
    const stats = getOptimizationStats(optimizeBlocks(positions));
    expect(stats).toContain("High-efficiency");
  });

  test("describes a linear (incompressible) structure", () => {
    // Three mutually isolated points: no two share an axis pair, so each
    // needs its own fill operation (compression ratio 1.0).
    const stats = getOptimizationStats(
      optimizeBlocks([
        { x: 0, y: 0, z: 0 },
        { x: 10, y: 5, z: 2 },
        { x: -7, y: 3, z: 9 },
      ])
    );
    expect(stats).toContain("Linear structure");
  });
});
