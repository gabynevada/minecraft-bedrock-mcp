import { expect, test, describe } from "bun:test";
import type { Position } from "../src/utils/block-optimizer.js";
import { calculateCubePositions } from "../src/utils/geometry/cube-calculator.js";
import { calculateSpherePositions } from "../src/utils/geometry/sphere-calculator.js";
import { calculateLinePositions } from "../src/utils/geometry/line-calculator.js";
import {
  calculateCylinderPositions,
  calculateCirclePositions,
} from "../src/utils/geometry/cylinder-calculator.js";
import { calculateEllipsoidPositions } from "../src/utils/geometry/ellipsoid-calculator.js";
import { calculateTorusPositions } from "../src/utils/geometry/torus-calculator.js";
import { calculateHelixPositions } from "../src/utils/geometry/helix-calculator.js";
import { calculateParaboloidPositions } from "../src/utils/geometry/paraboloid-calculator.js";
import { calculateHyperboloidPositions } from "../src/utils/geometry/hyperboloid-calculator.js";
import { calculateBezierPositions } from "../src/utils/geometry/bezier-calculator.js";

const key = (p: Position) => `${p.x},${p.y},${p.z}`;
const toSet = (ps: Position[]) => new Set(ps.map(key));
const has = (ps: Position[], p: Position) => toSet(ps).has(key(p));

describe("cube-calculator", () => {
  test("solid cube has exactly (dx+1)(dy+1)(dz+1) blocks", () => {
    const ps = calculateCubePositions(
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 3, z: 4 }
    );
    expect(ps.length).toBe(3 * 4 * 5);
  });

  test("corner order does not matter", () => {
    const a = calculateCubePositions(
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 2, z: 2 }
    );
    const b = calculateCubePositions(
      { x: 2, y: 2, z: 2 },
      { x: 0, y: 0, z: 0 }
    );
    expect(toSet(a)).toEqual(toSet(b));
  });

  test("hollow cube is the shell only and is a subset of the solid cube", () => {
    const solid = calculateCubePositions(
      { x: 0, y: 0, z: 0 },
      { x: 3, y: 3, z: 3 }
    );
    const hollow = calculateCubePositions(
      { x: 0, y: 0, z: 0 },
      { x: 3, y: 3, z: 3 },
      true
    );
    expect(hollow.length).toBeLessThan(solid.length);
    // A 4x4x4 cube minus its 2x2x2 interior = 64 - 8 = 56.
    expect(hollow.length).toBe(56);
    for (const p of hollow) expect(has(solid, p)).toBe(true);
    // Interior point must be excluded.
    expect(has(hollow, { x: 1, y: 1, z: 1 })).toBe(false);
  });
});

describe("sphere-calculator", () => {
  test("includes the center and stays within the radius", () => {
    const center = { x: 10, y: 20, z: 30 };
    const r = 5;
    const ps = calculateSpherePositions(center, r);
    expect(has(ps, center)).toBe(true);
    for (const p of ps) {
      const d = Math.hypot(p.x - center.x, p.y - center.y, p.z - center.z);
      expect(d).toBeLessThanOrEqual(r);
    }
  });

  test("is symmetric about the center", () => {
    const ps = calculateSpherePositions({ x: 0, y: 0, z: 0 }, 4);
    const set = toSet(ps);
    for (const p of ps) {
      expect(set.has(key({ x: -p.x, y: -p.y, z: -p.z }))).toBe(true);
    }
  });

  test("hollow sphere is a strict subset of the solid sphere", () => {
    const solid = calculateSpherePositions({ x: 0, y: 0, z: 0 }, 6);
    const hollow = calculateSpherePositions({ x: 0, y: 0, z: 0 }, 6, true);
    expect(hollow.length).toBeLessThan(solid.length);
    for (const p of hollow) expect(has(solid, p)).toBe(true);
    expect(has(hollow, { x: 0, y: 0, z: 0 })).toBe(false);
  });
});

test("a sphere with a fractional radius has whole, symmetric blocks", () => {
  const ps = calculateSpherePositions({ x: 5, y: 70, z: -3 }, 2.5);
  expect(ps.length).toBe(81);
  for (const p of ps) {
    expect([p.x, p.y, p.z].every(Number.isInteger)).toBe(true);
    expect(has(ps, { x: 10 - p.x, y: 140 - p.y, z: -6 - p.z })).toBe(true);
  }
});

/** The same blocks with the upright axis turned to `axis`. */
const turned = (ps: Position[], axis: "x" | "z") =>
  toSet(
    ps.map(({ x, y, z }) =>
      axis === "x" ? { x: y, y: x, z } : { x, y: z, z: y }
    )
  );

test("rings, bowls and towers turn to the requested axis", () => {
  const o = { x: 0, y: 0, z: 0 };
  for (const hollow of [false, true])
    for (const axis of ["x", "z"] as const) {
      expect(toSet(calculateTorusPositions(o, 6, 2, hollow, axis))).toEqual(
        turned(calculateTorusPositions(o, 6, 2, hollow), axis)
      );
      expect(
        toSet(calculateHyperboloidPositions(o, 5, 9, 0.4, hollow, axis))
      ).toEqual(
        turned(calculateHyperboloidPositions(o, 5, 9, 0.4, hollow), axis)
      );
      for (const side of ["positive", "negative"] as const)
        expect(
          toSet(calculateParaboloidPositions(o, 5, 6, side, hollow, axis))
        ).toEqual(
          turned(calculateParaboloidPositions(o, 5, 6, side, hollow), axis)
        );
    }
});

describe("line-calculator (3D Bresenham)", () => {
  test("a single point when start equals end", () => {
    const ps = calculateLinePositions(
      { x: 1, y: 2, z: 3 },
      { x: 1, y: 2, z: 3 }
    );
    expect(ps).toEqual([{ x: 1, y: 2, z: 3 }]);
  });

  test("includes both endpoints", () => {
    const start = { x: 0, y: 0, z: 0 };
    const end = { x: 10, y: -4, z: 7 };
    const ps = calculateLinePositions(start, end);
    expect(ps[0]).toEqual(start);
    expect(ps[ps.length - 1]).toEqual(end);
  });

  test("an axis-aligned line is dense and correctly sized", () => {
    const ps = calculateLinePositions(
      { x: 0, y: 0, z: 0 },
      { x: 9, y: 0, z: 0 }
    );
    expect(ps.length).toBe(10);
  });

  test("consecutive points are contiguous (Chebyshev step of 1)", () => {
    const ps = calculateLinePositions(
      { x: 0, y: 0, z: 0 },
      { x: 7, y: 13, z: -5 }
    );
    for (let i = 1; i < ps.length; i++) {
      const cur = ps[i]!;
      const prev = ps[i - 1]!;
      const dx = Math.abs(cur.x - prev.x);
      const dy = Math.abs(cur.y - prev.y);
      const dz = Math.abs(cur.z - prev.z);
      expect(Math.max(dx, dy, dz)).toBe(1);
    }
  });
});

describe("cylinder-calculator", () => {
  test("a flat circle stays within the radius on its plane", () => {
    const center = { x: 0, y: 0, z: 0 };
    const r = 5;
    const ps = calculateCirclePositions(center, r, "y");
    for (const p of ps) {
      expect(p.y).toBe(0);
      expect(Math.hypot(p.x, p.z)).toBeLessThanOrEqual(r + 0.5);
    }
  });

  test("a cylinder stacks `height` distinct layers", () => {
    const ps = calculateCylinderPositions({ x: 0, y: 0, z: 0 }, 4, 6, "y");
    const layers = new Set(ps.map((p) => p.y));
    expect(layers.size).toBe(6);
  });

  test("axis choice does not change the block count", () => {
    const yc = calculateCylinderPositions({ x: 0, y: 0, z: 0 }, 4, 6, "y");
    const xc = calculateCylinderPositions({ x: 0, y: 0, z: 0 }, 4, 6, "x");
    expect(xc.length).toBe(yc.length);
  });
});

describe("ellipsoid-calculator", () => {
  test("equal radii match the equivalent sphere", () => {
    const ell = calculateEllipsoidPositions({ x: 0, y: 0, z: 0 }, 5, 5, 5);
    const sph = calculateSpherePositions({ x: 0, y: 0, z: 0 }, 5);
    expect(toSet(ell)).toEqual(toSet(sph));
  });

  test("every point satisfies the normalized ellipsoid equation", () => {
    const c = { x: 0, y: 0, z: 0 };
    const [rx, ry, rz] = [6, 3, 4];
    const ps = calculateEllipsoidPositions(c, rx, ry, rz);
    expect(has(ps, c)).toBe(true);
    for (const p of ps) {
      const nd = Math.hypot(p.x / rx, p.y / ry, p.z / rz);
      expect(nd).toBeLessThanOrEqual(1 + 1e-9);
    }
  });
});

describe("torus-calculator", () => {
  test("every point lies within the tube around the major ring", () => {
    const center = { x: 0, y: 0, z: 0 };
    const R = 8;
    const r = 2;
    const ps = calculateTorusPositions(center, R, r);
    expect(ps.length).toBeGreaterThan(0);
    for (const p of ps) {
      const ringDist = Math.hypot(p.x - center.x, p.z - center.z);
      const tubeDist = Math.hypot(ringDist - R, p.y - center.y);
      // Allow 1 block of slack for integer rounding.
      expect(tubeDist).toBeLessThanOrEqual(r + 1);
    }
  });
});

describe("helix-calculator", () => {
  test("maintains its radius and spans the requested height", () => {
    const start = { x: 0, y: 0, z: 0 };
    const radius = 5;
    const height = 20;
    const ps = calculateHelixPositions(start, height, radius, 3, "y");
    expect(ps.length).toBeGreaterThan(0);
    for (const p of ps) {
      const dist = Math.hypot(p.x - start.x, p.z - start.z);
      expect(Math.abs(dist - radius)).toBeLessThanOrEqual(1.5);
      expect(p.y).toBeGreaterThanOrEqual(start.y);
      expect(p.y).toBeLessThanOrEqual(start.y + height);
    }
  });

  test("grows either way and turns either way", () => {
    const o = { x: 0, y: 0, z: 0 };
    for (const axis of ["x", "y", "z"] as const) {
      const helix = (side: "positive" | "negative", mirrored: boolean) =>
        calculateHelixPositions(o, 12, 4, 2, axis, side, mirrored);
      const right = helix("positive", false);
      expect(right).toEqual(calculateHelixPositions(o, 12, 4, 2, axis));
      // The second coordinate of the circle is the one that the sine moves.
      const side = axis === "z" ? "y" : "z";
      const flip = (ps: Position[], ...names: Array<"x" | "y" | "z">) =>
        toSet(
          ps.map((p) => {
            const q = { ...p };
            for (const name of names) q[name] = 0 - q[name];
            return q;
          })
        );
      expect(toSet(helix("positive", true))).not.toEqual(toSet(right));
      // Rounding of exact halves may move single blocks, so compare most.
      const alike = (a: Set<string>, b: Set<string>) =>
        [...a].filter((k) => b.has(k)).length / Math.max(a.size, b.size);
      expect(
        alike(toSet(helix("positive", true)), flip(right, side))
      ).toBeGreaterThan(0.85);
      // Two flips keep the handedness.
      expect(
        alike(toSet(helix("negative", false)), flip(right, side, axis))
      ).toBeGreaterThan(0.85);
    }
  });

  test("contains no duplicate coordinates", () => {
    const ps = calculateHelixPositions({ x: 0, y: 0, z: 0 }, 30, 4, 5, "y");
    expect(toSet(ps).size).toBe(ps.length);
  });
});

describe("paraboloid-calculator", () => {
  test("spans the requested height and widens from the apex", () => {
    const ps = calculateParaboloidPositions({ x: 0, y: 0, z: 0 }, 8, 10);
    expect(ps.length).toBeGreaterThan(0);
    const ys = ps.map((p) => p.y);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([0, 9]);
    const layer = (y: number) => ps.filter((p) => p.y === y).length;
    expect(layer(0)).toBe(1);
    expect(layer(9)).toBeGreaterThan(layer(4));
  });

  test("a single layer is a full disc", () => {
    const o = { x: 0, y: 0, z: 0 };
    expect(calculateParaboloidPositions(o, 2, 1).length).toBe(13);
  });

  test("both directions produce the same block count", () => {
    const up = calculateParaboloidPositions(
      { x: 0, y: 0, z: 0 },
      8,
      10,
      "positive"
    );
    const down = calculateParaboloidPositions(
      { x: 0, y: 0, z: 0 },
      8,
      10,
      "negative"
    );
    expect(down.length).toBe(up.length);
  });
});

describe("hyperboloid-calculator", () => {
  test("is narrowest at the waist and widest at the ends", () => {
    const center = { x: 0, y: 0, z: 0 };
    const height = 20;
    const ps = calculateHyperboloidPositions(center, 6, height, 0.3);
    expect(ps.length).toBeGreaterThan(0);

    const radiusAt = (targetY: number) => {
      const layer = ps.filter((p) => p.y === targetY);
      return Math.max(...layer.map((p) => Math.hypot(p.x, p.z)));
    };
    const midRadius = radiusAt(height / 2);
    expect(midRadius).toBeLessThan(radiusAt(0));
    expect(midRadius).toBeLessThan(radiusAt(height - 1));
  });

  test("stands on its base with whole blocks for odd heights", () => {
    const ps = calculateHyperboloidPositions({ x: 3, y: 60, z: -4 }, 6, 7, 0.3);
    expect(ps.every((p) => Number.isInteger(p.y))).toBe(true);
    expect([...new Set(ps.map((p) => p.y))]).toEqual([
      60, 61, 62, 63, 64, 65, 66,
    ]);
  });
});

describe("bezier-calculator", () => {
  test("with no control points it degenerates to a straight path", () => {
    const start = { x: 0, y: 0, z: 0 };
    const end = { x: 20, y: 0, z: 0 };
    const ps = calculateBezierPositions(start, end, [], 40);
    expect(ps.length).toBeGreaterThan(0);
    expect(has(ps, start)).toBe(true);
    expect(has(ps, end)).toBe(true);
    for (const p of ps) {
      expect(p.y).toBe(0);
      expect(p.z).toBe(0);
    }
  });

  test("a flat curve has no blocks beside its plane", () => {
    const at = (x: number, y: number) => ({ x, y, z: 7 });
    for (const segments of [50, 137, 1000]) {
      const ps = calculateBezierPositions(
        at(0, 70),
        at(60, 70),
        [at(20, 95), at(33, 41), at(40, 60)],
        segments
      );
      expect(ps.filter((p) => p.z !== 7)).toEqual([]);
    }
  });

  test("passes through its endpoints with a control point", () => {
    const start = { x: 0, y: 0, z: 0 };
    const end = { x: 30, y: 0, z: 30 };
    const ps = calculateBezierPositions(
      start,
      end,
      [{ x: 15, y: 20, z: 0 }],
      50
    );
    expect(has(ps, start)).toBe(true);
    expect(has(ps, end)).toBe(true);
  });
});
