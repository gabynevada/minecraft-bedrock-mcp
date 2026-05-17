import { expect, test, describe } from "bun:test";
import {
  WORLD_BOUNDS,
  normalizeCoordinate,
  validateCoordinates,
  calculateDistance,
  removeDuplicatePositions,
  bernsteinBasis,
} from "../src/utils/geometry/coordinate-utils.js";

describe("normalizeCoordinate", () => {
  test("rounds before clamping", () => {
    expect(normalizeCoordinate(2.4, 0, 10)).toBe(2);
    expect(normalizeCoordinate(2.6, 0, 10)).toBe(3);
  });

  test("clamps to the inclusive range", () => {
    expect(normalizeCoordinate(-5, 0, 10)).toBe(0);
    expect(normalizeCoordinate(99, 0, 10)).toBe(10);
    expect(normalizeCoordinate(7, 0, 10)).toBe(7);
  });
});

describe("validateCoordinates", () => {
  test("accepts coordinates exactly on the world bounds", () => {
    expect(
      validateCoordinates(
        WORLD_BOUNDS.X_MIN,
        WORLD_BOUNDS.Y_MIN,
        WORLD_BOUNDS.Z_MIN
      )
    ).toBe(true);
    expect(
      validateCoordinates(
        WORLD_BOUNDS.X_MAX,
        WORLD_BOUNDS.Y_MAX,
        WORLD_BOUNDS.Z_MAX
      )
    ).toBe(true);
  });

  test("rejects coordinates just outside any bound", () => {
    expect(validateCoordinates(0, WORLD_BOUNDS.Y_MIN - 1, 0)).toBe(false);
    expect(validateCoordinates(0, WORLD_BOUNDS.Y_MAX + 1, 0)).toBe(false);
    expect(validateCoordinates(WORLD_BOUNDS.X_MAX + 1, 0, 0)).toBe(false);
    expect(validateCoordinates(0, 0, WORLD_BOUNDS.Z_MIN - 1)).toBe(false);
  });

  test("accepts an ordinary in-world point", () => {
    expect(validateCoordinates(100, 64, -200)).toBe(true);
  });
});

describe("calculateDistance", () => {
  test("computes a 3-4-5 style Euclidean distance", () => {
    expect(calculateDistance(0, 0, 0, 3, 4, 0)).toBe(5);
  });

  test("is zero for identical points and symmetric", () => {
    expect(calculateDistance(1, 2, 3, 1, 2, 3)).toBe(0);
    expect(calculateDistance(0, 0, 0, 1, 2, 2)).toBe(
      calculateDistance(1, 2, 2, 0, 0, 0)
    );
  });
});

describe("removeDuplicatePositions", () => {
  test("drops duplicates while preserving first-seen order", () => {
    const out = removeDuplicatePositions([
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 1, z: 1 },
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 2, z: 2 },
      { x: 1, y: 1, z: 1 },
    ]);
    expect(out).toEqual([
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 1, z: 1 },
      { x: 2, y: 2, z: 2 },
    ]);
  });

  test("treats distinct axes independently (no key collisions)", () => {
    const out = removeDuplicatePositions([
      { x: 1, y: 2, z: 3 },
      { x: 3, y: 2, z: 1 },
    ]);
    expect(out).toHaveLength(2);
  });

  test("an empty array stays empty", () => {
    expect(removeDuplicatePositions([])).toEqual([]);
  });
});

describe("bernsteinBasis", () => {
  test("the basis functions sum to 1 for any t (partition of unity)", () => {
    const n = 4;
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      let sum = 0;
      for (let i = 0; i <= n; i++) sum += bernsteinBasis(i, n, t);
      expect(sum).toBeCloseTo(1, 10);
    }
  });

  test("endpoints are interpolated exactly", () => {
    const n = 3;
    // At t=0 only B(0) is 1; at t=1 only B(n) is 1.
    expect(bernsteinBasis(0, n, 0)).toBe(1);
    expect(bernsteinBasis(n, n, 1)).toBe(1);
    expect(bernsteinBasis(1, n, 0)).toBe(0);
    expect(bernsteinBasis(0, n, 1)).toBe(0);
  });

  test("matches the closed form for a known term", () => {
    // B(1,2,t) = 2 t (1 - t); at t = 0.5 → 0.5
    expect(bernsteinBasis(1, 2, 0.5)).toBeCloseTo(0.5, 12);
  });
});
