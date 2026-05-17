import { expect, test, describe } from "bun:test";
import {
  calculateCentroid,
  calculateDistance,
} from "../src/utils/math/vector-utils.js";

describe("vector-utils smoke tests", () => {
  test("calculateCentroid returns origin for empty input", () => {
    expect(calculateCentroid([])).toEqual({ x: 0, y: 0, z: 0 });
  });

  test("calculateCentroid averages and rounds coordinates", () => {
    const result = calculateCentroid([
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 4, z: 6 },
    ]);
    expect(result).toEqual({ x: 1, y: 2, z: 3 });
  });

  test("calculateDistance computes Euclidean distance", () => {
    const d = calculateDistance({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 0 });
    expect(d).toBe(5);
  });
});
