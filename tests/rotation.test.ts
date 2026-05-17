import { expect, test, describe } from "bun:test";
import {
  rotatePoint3D,
  rotatePointsArray,
} from "../src/utils/math/rotation-algorithms.js";
import {
  applyMultipleRotations,
  getRotationsFromDirection,
  applyDirectionalTransform,
} from "../src/utils/integration/rotation-transformer.js";
import type { Position } from "../src/utils/block-optimizer.js";

const ORIGIN: Position = { x: 0, y: 0, z: 0 };
const key = (p: Position) => `${p.x},${p.y},${p.z}`;
const toSet = (ps: Position[]) => new Set(ps.map(key));

describe("rotatePoint3D", () => {
  test("a 360° rotation is the identity (after rounding)", () => {
    for (const axis of ["x", "y", "z"] as const) {
      const p = { x: 7, y: -3, z: 11 };
      expect(rotatePoint3D(p, ORIGIN, axis, 360)).toEqual(p);
    }
  });

  test("a 0° rotation leaves the point untouched", () => {
    const p = { x: 4, y: 9, z: -2 };
    expect(rotatePoint3D(p, ORIGIN, "y", 0)).toEqual(p);
  });

  test("90° about Y maps +X to -Z", () => {
    expect(rotatePoint3D({ x: 1, y: 0, z: 0 }, ORIGIN, "y", 90)).toEqual({
      x: 0,
      y: 0,
      z: -1,
    });
  });

  test("90° about Z maps +X to +Y", () => {
    expect(rotatePoint3D({ x: 1, y: 0, z: 0 }, ORIGIN, "z", 90)).toEqual({
      x: 0,
      y: 1,
      z: 0,
    });
  });

  test("rotation about a non-origin pivot translates correctly", () => {
    // Point one block east of the pivot, rotated 90° about Y about (1,0,0).
    const r = rotatePoint3D(
      { x: 2, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      "y",
      90
    );
    expect(r).toEqual({ x: 1, y: 0, z: -1 });
  });

  test("the rotation axis is invariant", () => {
    // A point on the Y axis is unaffected by any rotation about Y.
    expect(rotatePoint3D({ x: 0, y: 5, z: 0 }, ORIGIN, "y", 137)).toEqual({
      x: 0,
      y: 5,
      z: 0,
    });
  });

  test("four 90° steps return to the start", () => {
    let p: Position = { x: 3, y: 0, z: 5 };
    for (let i = 0; i < 4; i++) p = rotatePoint3D(p, ORIGIN, "y", 90);
    expect(p).toEqual({ x: 3, y: 0, z: 5 });
  });
});

describe("rotatePointsArray", () => {
  test("equals an element-wise rotatePoint3D map", () => {
    const pts: Position[] = [
      { x: 1, y: 2, z: 3 },
      { x: -4, y: 0, z: 6 },
      { x: 0, y: 0, z: 0 },
    ];
    const expected = pts.map((p) => rotatePoint3D(p, ORIGIN, "x", 45));
    expect(rotatePointsArray(pts, ORIGIN, "x", 45)).toEqual(expected);
  });

  test("an empty array stays empty", () => {
    expect(rotatePointsArray([], ORIGIN, "z", 90)).toEqual([]);
  });
});

describe("getRotationsFromDirection", () => {
  test("+y is the default and needs no rotation", () => {
    expect(getRotationsFromDirection("+y", ORIGIN)).toEqual([]);
  });

  test("each cardinal direction maps to its documented rotation", () => {
    expect(getRotationsFromDirection("+x", ORIGIN)).toEqual([
      { axis: "z", angle: -90, origin: ORIGIN },
    ]);
    expect(getRotationsFromDirection("-x", ORIGIN)).toEqual([
      { axis: "z", angle: 90, origin: ORIGIN },
    ]);
    expect(getRotationsFromDirection("-y", ORIGIN)).toEqual([
      { axis: "z", angle: 180, origin: ORIGIN },
    ]);
    expect(getRotationsFromDirection("+z", ORIGIN)).toEqual([
      { axis: "x", angle: 90, origin: ORIGIN },
    ]);
    expect(getRotationsFromDirection("-z", ORIGIN)).toEqual([
      { axis: "x", angle: -90, origin: ORIGIN },
    ]);
  });

  test("an unknown direction yields no rotations", () => {
    expect(getRotationsFromDirection("sideways", ORIGIN)).toEqual([]);
  });
});

describe("applyMultipleRotations", () => {
  test("no rotations returns a positional copy", () => {
    const pts: Position[] = [{ x: 1, y: 2, z: 3 }];
    const out = applyMultipleRotations(pts, []);
    expect(out).toEqual(pts);
    expect(out).not.toBe(pts);
  });

  test("a rotation followed by its inverse round-trips", () => {
    const pts: Position[] = [
      { x: 2, y: 0, z: 0 },
      { x: 0, y: 0, z: 4 },
    ];
    const out = applyMultipleRotations(pts, [
      { axis: "y", angle: 90, origin: ORIGIN },
      { axis: "y", angle: -90, origin: ORIGIN },
    ]);
    expect(out).toEqual(pts);
  });

  test("never emits a negative zero (regression: signed-zero normalization)", () => {
    // The inverse step rounds a tiny negative to what would be -0; the
    // rotation code must normalize it so coordinate keys stay stable.
    const p = applyMultipleRotations(
      [{ x: 1, y: 0, z: 0 }],
      [
        { axis: "y", angle: 90, origin: ORIGIN },
        { axis: "y", angle: -90, origin: ORIGIN },
      ]
    )[0]!;
    expect(p).toEqual({ x: 1, y: 0, z: 0 });
    expect(Object.is(p.z, -0)).toBe(false);
  });
});

describe("applyDirectionalTransform", () => {
  test("empty input is a no-op with no transform info", () => {
    expect(applyDirectionalTransform([], { direction: "+x" })).toEqual({
      positions: [],
      transformInfo: "",
    });
  });

  test("+y direction leaves positions unchanged", () => {
    const pts: Position[] = [{ x: 1, y: 2, z: 3 }];
    const { positions, transformInfo } = applyDirectionalTransform(pts, {
      direction: "+y",
    });
    expect(positions).toEqual(pts);
    expect(transformInfo).toBe("");
  });

  test("a directional preset rotates about the centroid and reports it", () => {
    const pts: Position[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 4, z: 0 },
    ];
    const { positions, transformInfo } = applyDirectionalTransform(pts, {
      direction: "+x",
    });
    // The vertical pair becomes a horizontal pair along X.
    expect(toSet(positions)).not.toEqual(toSet(pts));
    expect(new Set(positions.map((p) => p.x)).size).toBe(2);
    expect(transformInfo).toContain("oriented to +x");
  });
});
