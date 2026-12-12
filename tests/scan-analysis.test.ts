import { describe, expect, test } from "bun:test";
import {
  analyzeSurvey,
  siteReadBounds,
  validateSite,
} from "../src/scan/analysis.js";
import type {
  BlockSample,
  Bounds2,
  Bounds3,
  SiteRequirements,
  SurfaceObservation,
  VolumeObservation,
} from "../src/scan/types.js";
import type { HeightmapColumn } from "../src/utils/render/heightmap-ascii.js";

function surface(
  bounds: Bounds2 = { min: { x: 0, z: 0 }, max: { x: 8, z: 8 } },
  at: (x: number, z: number) => Partial<HeightmapColumn> = () => ({})
): SurfaceObservation {
  const columns: HeightmapColumn[] = [];
  for (let z = bounds.min.z; z <= bounds.max.z; z++)
    for (let x = bounds.min.x; x <= bounds.max.x; x++)
      columns.push({
        x,
        z,
        y: 63,
        blockName: "minecraft:grass_block",
        ...at(x, z),
      });
  return {
    kind: "surface",
    dimension: "minecraft:overworld",
    bounds,
    resolution: 1,
    coverage: {
      requested: columns.length,
      observed: columns.length,
      unknown: 0,
      complete: true,
    },
    capture: { startedAt: 1000, completedAt: 1001 },
    readCalls: 1,
    columns,
  };
}

const envelope: Bounds3 = {
  min: { x: 0, y: 64, z: 0 },
  max: { x: 2, y: 66, z: 2 },
};

function volume(
  requirements: SiteRequirements = { bounds: envelope },
  at: (point: BlockSample) => Partial<BlockSample> = () => ({})
): VolumeObservation {
  const bounds = siteReadBounds(requirements);
  const points: BlockSample[] = [];
  for (let y = bounds.min.y; y <= bounds.max.y; y++)
    for (let z = bounds.min.z; z <= bounds.max.z; z++)
      for (let x = bounds.min.x; x <= bounds.max.x; x++) {
        const point: BlockSample = {
          x,
          y,
          z,
          block:
            y < requirements.bounds.min.y ? "minecraft:stone" : "minecraft:air",
          states: {},
          loaded: true,
        };
        points.push({ ...point, ...at(point) });
      }
  return {
    kind: "volume",
    dimension: "minecraft:overworld",
    bounds,
    resolution: 1,
    coverage: {
      requested: points.length,
      observed: points.length,
      unknown: 0,
      complete: true,
    },
    capture: { startedAt: 1000, completedAt: 1001 },
    readCalls: 1,
    points,
  };
}

describe("survey analysis", () => {
  test("separates two processed-material roofs and a tree", () => {
    const observation = surface(undefined, (x, z) => {
      if (((x >= 1 && x <= 2) || (x >= 6 && x <= 7)) && z >= 1 && z <= 2)
        return { y: 68, blockName: "minecraft:oak_planks" };
      if (x === 4 && z === 5) return { y: 67, blockName: "minecraft:oak_log" };
      if (x === 4 && z === 6)
        return {
          y: 69,
          blockName: "minecraft:oak_leaves",
          groundY: 63,
          groundBlock: "minecraft:grass_block",
        };
      return {};
    });
    const analysis = analyzeSurvey(observation);
    expect(
      analysis.candidates.filter((c) => c.kind === "construction")
    ).toHaveLength(2);
    const tree = analysis.candidates.find((c) => c.kind === "vegetation")!;
    expect(tree.columns).toBe(2);
    expect(tree.materials).toEqual([
      "minecraft:oak_leaves",
      "minecraft:oak_log",
    ]);
    expect(tree.bounds).toEqual({
      min: { x: 4, y: 63, z: 5 },
      max: { x: 4, y: 69, z: 6 },
    });
    expect(analysis.candidates.every((c) => c.heuristic)).toBe(true);
  });

  test("joined construction remains explicitly heuristic; diagonal contacts stay separate", () => {
    const joined = analyzeSurvey(
      surface(undefined, (x, z) =>
        z === 2 && x >= 1 && x <= 7
          ? { y: 65, blockName: "minecraft:oak_fence" }
          : {}
      )
    );
    expect(
      joined.candidates.filter((c) => c.kind === "construction")
    ).toHaveLength(1);
    expect(joined.warnings.join(" ")).toContain("Paths can join buildings");
    const diagonal = analyzeSurvey(
      surface(undefined, (x, z) =>
        (x === 1 && z === 1) || (x === 2 && z === 2)
          ? { y: 65, blockName: "minecraft:stone_bricks" }
          : {}
      )
    );
    expect(
      diagonal.candidates.filter((c) => c.kind === "construction")
    ).toHaveLength(2);
    expect(diagonal.warnings.join(" ")).toContain("Diagonal contacts");
  });

  test("proposes at most five distinct flat rectangles with exact inclusive height", () => {
    const analysis = analyzeSurvey(surface(), {
      width: 3,
      depth: 2,
      height: 5,
    });
    expect(analysis.sites.length).toBeGreaterThan(0);
    expect(analysis.sites.length).toBeLessThanOrEqual(5);
    for (const site of analysis.sites) {
      expect(site.status).toBe("unvalidated");
      expect(site.bounds.max.x - site.bounds.min.x + 1).toBe(3);
      expect(site.bounds.max.z - site.bounds.min.z + 1).toBe(2);
      expect(site.bounds.min.y).toBe(64);
      expect(site.bounds.max.y).toBe(68);
      expect(site.reason).toContain("still require validation");
    }
  });

  test.each([
    { y: null, blockName: null },
    {
      y: 63,
      blockName: "minecraft:water",
      groundY: 61,
      groundBlock: "minecraft:stone",
    },
    {
      y: 68,
      blockName: "minecraft:oak_leaves",
      groundY: 63,
      groundBlock: "minecraft:grass_block",
    },
    { y: 67, blockName: "minecraft:stone_bricks" },
    { y: 64, blockName: "minecraft:grass_block" },
  ])(
    "does not propose a footprint crossing unknown, water, canopy, roof or height change: %j",
    (obstruction) => {
      const observation = surface(
        { min: { x: 0, z: 0 }, max: { x: 2, z: 2 } },
        (x, z) => (x === 1 && z === 1 ? obstruction : {})
      );
      expect(
        analyzeSurvey(observation, { width: 3, depth: 3, height: 4 }).sites
      ).toEqual([]);
    }
  );

  test("ranked footprints match exhaustive checks across ledges, holes and mixed ground", () => {
    const bounds = { min: { x: -5, z: -4 }, max: { x: 5, z: 4 } };
    const observation = surface(bounds, (x, z) => {
      if (x === -2 && z === 2) return { y: null, blockName: null };
      if (x === 3 && z === -3) return { blockName: "custom:stone" };
      if (x === 4 && z === 2) return { groundY: 62 };
      if (x === 0 && z === 0) return { y: 318 };
      return {
        y: x < 0 ? -10 : z < 0 ? 0 : 63,
        blockName: (x + z) % 2 ? "minecraft:grass_block" : "stone",
      };
    });
    for (let width = 1; width <= 6; width++)
      for (let depth = 1; depth <= 6; depth++) {
        const matches: Bounds3[] = [];
        for (const { x, y, z } of observation.columns) {
          if (y === null || y + 3 > 319) continue;
          const within = observation.columns.filter(
            (c) => c.x >= x && c.x < x + width && c.z >= z && c.z < z + depth
          );
          if (
            within.length === width * depth &&
            within.every(
              (c) =>
                c.y === y &&
                c.groundY === undefined &&
                (c.blockName === "minecraft:grass_block" ||
                  c.blockName === "stone")
            )
          )
            matches.push({
              min: { x, y: y + 1, z },
              max: { x: x + width - 1, y: y + 3, z: z + depth - 1 },
            });
        }
        const distance = (b: Bounds3) =>
          (b.min.x + b.max.x) ** 2 + (b.min.z + b.max.z) ** 2;
        // Stable sort preserves row order for equal distances to the origin.
        matches.sort((a, b) => distance(a) - distance(b));
        const expected: Bounds3[] = [];
        for (const b of matches) {
          if (
            expected.every(
              (c) =>
                c.max.x < b.min.x ||
                c.min.x > b.max.x ||
                c.max.z < b.min.z ||
                c.min.z > b.max.z
            )
          )
            expected.push(b);
          if (expected.length === 5) break;
        }
        expect(
          analyzeSurvey(observation, { width, depth, height: 3 }).sites.map(
            (s) => s.bounds
          )
        ).toEqual(expected);
      }
  });

  test("missing and conflicting columns remain unknown despite claimed complete coverage", () => {
    const observation = surface({ min: { x: 0, z: 0 }, max: { x: 2, z: 2 } });
    observation.columns.pop();
    observation.columns.push({
      x: 0,
      z: 0,
      y: 64,
      blockName: "minecraft:grass_block",
    });
    const result = analyzeSurvey(observation, {
      width: 3,
      depth: 3,
      height: 4,
    });
    expect(result.sites).toEqual([]);
    expect(result.warnings.join(" ")).toContain(
      "2 surface columns are unknown"
    );
  });

  test("keeps water as a separate obstacle component", () => {
    const result = analyzeSurvey(
      surface(undefined, (x, z) =>
        x === 4 && z === 4 ? { blockName: "minecraft:lava" } : {}
      )
    );
    expect(
      result.candidates.some(
        (c) =>
          c.kind === "terrain" &&
          c.columns === 1 &&
          c.materials.includes("minecraft:lava")
      )
    ).toBe(true);
  });

  test("applies reference side and exact empty-column setback", () => {
    const reference = {
      min: { x: 0, y: 64, z: 2 },
      max: { x: 2, y: 68, z: 4 },
    };
    const result = analyzeSurvey(
      surface(),
      { width: 2, depth: 2, height: 4 },
      { reference, side: "east", setback: 2 }
    );
    expect(result.sites.length).toBeGreaterThan(0);
    expect(result.sites.every((s) => s.bounds.min.x >= 5)).toBe(true);
  });

  test("limits candidates and reports clipped and truncated extents", () => {
    const result = analyzeSurvey(
      surface({ min: { x: 0, z: 0 }, max: { x: 12, z: 12 } }, (x, z) =>
        x % 2 === 0 && z % 2 === 0
          ? { y: 66, blockName: "minecraft:bricks" }
          : {}
      )
    );
    expect(result.candidates).toHaveLength(24);
    expect(result.warnings.join(" ")).toContain("Only 24 of");
    expect(result.warnings.join(" ")).toContain("survey boundary");
  });

  test("rejects malformed footprint, reversed bounds, and unanchored side", () => {
    expect(() =>
      analyzeSurvey(surface(), { width: 2.5, depth: 2, height: 4 })
    ).toThrow("integer");
    expect(() =>
      analyzeSurvey(
        surface(),
        { width: 2, depth: 2, height: 4 },
        { side: "north" }
      )
    ).toThrow("reference");
    const observation = surface();
    observation.bounds.min.x = 99;
    expect(() => analyzeSurvey(observation)).toThrow("must not exceed");
  });
});

describe("exact site validation", () => {
  test("checks every air cell and support cell at full resolution", () => {
    const result = validateSite(volume(), { bounds: envelope });
    expect(result.status).toBe("clear");
    expect(result.coverage).toEqual({
      requested: 36,
      observed: 36,
      unknown: 0,
      complete: true,
    });
    expect(result.checks).toEqual({
      clearance: true,
      support: true,
      exclusions: true,
    });
    expect(result.issues).toEqual([]);
  });

  test("detects a one-block interior obstacle missed by corner checks, including after the world changes", () => {
    const requirements = { bounds: envelope };
    const observation = volume();
    expect(validateSite(observation, requirements).status).toBe("clear");
    observation.points.find(
      (p) => p.x === 1 && p.y === 65 && p.z === 1
    )!.block = "minecraft:stone";
    const result = validateSite(observation, requirements);
    expect(result.status).toBe("blocked");
    expect(result.issues[0]).toMatchObject({
      x: 1,
      y: 65,
      z: 1,
      block: "minecraft:stone",
    });
  });

  test.each([
    "minecraft:water",
    "minecraft:lava",
    "minecraft:oak_leaves",
    "minecraft:oak_slab",
    "minecraft:oak_stairs",
    "minecraft:torch",
    "minecraft:air",
    "minecraft:dirt_path",
    "minecraft:pumpkin_stem",
    "minecraft:big_dripleaf_stem",
    "custom:solid_looking_block",
  ])("rejects unsupported foundation material %s", (block) => {
    const observation = volume(undefined, (p) =>
      p.y === 63 && p.x === 1 && p.z === 1 ? { block } : {}
    );
    const result = validateSite(observation, { bounds: envelope });
    expect(result.status).toBe("blocked");
    expect(result.checks.support).toBe(false);
    expect(result.checks.clearance).toBe(true);
  });

  test("does not certify missing, unread or conflicting cells as air", () => {
    for (const mutation of ["missing", "unread", "conflict"] as const) {
      const observation = volume();
      const point = observation.points.find(
        (p) => p.x === 1 && p.y === 65 && p.z === 1
      )!;
      if (mutation === "missing")
        observation.points = observation.points.filter((p) => p !== point);
      if (mutation === "unread") {
        point.loaded = false;
        point.block = null;
      }
      if (mutation === "conflict")
        observation.points.push({ ...point, block: "minecraft:stone" });
      const result = validateSite(observation, { bounds: envelope });
      expect(result.status).toBe("unknown");
      expect(result.coverage.unknown).toBe(1);
      expect(result.coverage.complete).toBe(false);
    }
  });

  test("duplicate identical replies count once; outside-bounds replies cannot fill missing cells", () => {
    const observation = volume();
    observation.points.push({ ...observation.points[0]! });
    expect(
      validateSite(observation, { bounds: envelope }).coverage.observed
    ).toBe(36);
    observation.bounds.max.y = 65;
    expect(
      validateSite(observation, { bounds: envelope }).coverage.unknown
    ).toBe(9);
  });

  test("observed blockers take precedence while unknown coverage remains explicit", () => {
    const observation = volume(undefined, (p) =>
      p.x === 1 && p.y === 65 && p.z === 1 ? { block: "minecraft:oak_log" } : {}
    );
    observation.points.pop();
    const result = validateSite(observation, { bounds: envelope });
    expect(result.status).toBe("blocked");
    expect(result.coverage.unknown).toBe(1);
    expect(result.coverage.complete).toBe(false);
  });

  test("keeps decisive evidence visible when many earlier samples are unknown", () => {
    const observation = volume(undefined, (p) =>
      p.y >= 64 ? { block: null, loaded: false } : {}
    );
    const blocker = observation.points.find(
      (p) => p.x === 2 && p.y === 66 && p.z === 2
    )!;
    blocker.loaded = true;
    blocker.block = "minecraft:stone";
    const result = validateSite(observation, { bounds: envelope });
    expect(result.status).toBe("blocked");
    expect(result.coverage.unknown).toBe(26);
    expect(result.issues).toHaveLength(12);
    expect(result.issues[0]?.block).toBe("minecraft:stone");
    expect(result.issueCount).toBe(27);
  });

  test("an unread center foundation cell prevents clearance despite complete corners", () => {
    const observation = volume(undefined, (p) =>
      p.y === 63 && p.x === 1 && p.z === 1 ? { block: null, loaded: false } : {}
    );
    const result = validateSite(observation, { bounds: envelope });
    expect(result.status).toBe("unknown");
    expect(result.coverage.unknown).toBe(1);
    expect(result.checks.support).toBe(false);
    expect(result.checks.clearance).toBe(true);
  });

  test("checks roof and side clearance without demanding support under the extra margin", () => {
    const requirements = { bounds: envelope, clearance: 1 };
    expect(siteReadBounds(requirements)).toEqual({
      min: { x: -1, y: 63, z: -1 },
      max: { x: 3, y: 67, z: 3 },
    });
    const observation = volume(requirements, (p) =>
      p.y === 63 && (p.x === -1 || p.x === 3 || p.z === -1 || p.z === 3)
        ? { block: null, loaded: false }
        : {}
    );
    expect(validateSite(observation, requirements).status).toBe("clear");
    expect(validateSite(observation, requirements).coverage.requested).toBe(
      109
    );
    observation.points.find(
      (p) => p.y === 67 && p.x === 1 && p.z === 1
    )!.block = "minecraft:oak_slab";
    expect(validateSite(observation, requirements).status).toBe("blocked");
    observation.points.find(
      (p) => p.y === 67 && p.x === 1 && p.z === 1
    )!.block = "minecraft:air";
    observation.points.find(
      (p) => p.y === 64 && p.x === -1 && p.z === 1
    )!.block = "minecraft:oak_fence";
    expect(validateSite(observation, requirements).status).toBe("blocked");
  });

  test("setback is an exact empty-column horizontal gap and zero permits adjacency", () => {
    const exclude = [
      { min: { x: 5, y: 90, z: 0 }, max: { x: 8, y: 96, z: 2 } },
    ];
    expect(
      validateSite(volume(), { bounds: envelope, exclude, setback: 2 }).status
    ).toBe("clear");
    expect(
      validateSite(volume(), { bounds: envelope, exclude, setback: 3 }).status
    ).toBe("blocked");
    const adjacent = [
      { min: { x: 3, y: 64, z: 0 }, max: { x: 8, y: 70, z: 2 } },
    ];
    expect(
      validateSite(volume(), {
        bounds: envelope,
        exclude: adjacent,
        setback: 0,
      }).status
    ).toBe("clear");
    expect(
      validateSite(volume(), {
        bounds: envelope,
        exclude: [envelope],
        setback: 0,
      }).status
    ).toBe("blocked");
  });

  test("validates declared overhang against exclusions, not only a wall footprint", () => {
    const requirements = {
      bounds: { min: { x: -1, y: 64, z: -1 }, max: { x: 3, y: 68, z: 3 } },
      exclude: [{ min: { x: 4, y: 64, z: 0 }, max: { x: 7, y: 69, z: 3 } }],
      setback: 1,
    };
    expect(validateSite(volume(requirements), requirements).status).toBe(
      "blocked"
    );
  });

  test("caps issues at twelve while retaining full failure count", () => {
    const result = validateSite(
      volume(undefined, (p) => (p.y >= 64 ? { block: "minecraft:stone" } : {})),
      { bounds: envelope }
    );
    expect(result.status).toBe("blocked");
    expect(result.issues).toHaveLength(12);
    expect(result.issueCount).toBe(27);
  });

  test.each([
    { bounds: { min: { x: 0.5, y: 64, z: 0 }, max: { x: 2, y: 66, z: 2 } } },
    { bounds: { min: { x: 0, y: -64, z: 0 }, max: { x: 2, y: -60, z: 2 } } },
    {
      bounds: { min: { x: 0, y: 318, z: 0 }, max: { x: 2, y: 319, z: 2 } },
      clearance: 1,
    },
    { bounds: envelope, clearance: -1 },
    { bounds: envelope, setback: 0.5 },
    { bounds: envelope, clearance: 50 },
  ])(
    "rejects noninteger, out-of-world and over-budget requirements: %j",
    (requirements) => {
      expect(() => siteReadBounds(requirements)).toThrow();
    }
  );
});

test("packed validation matches coordinate validation for clearance, support, unknowns and exclusions", () => {
  const requirements = { bounds: envelope, clearance: 1, exclude: [envelope] };
  const observation = volume(requirements, ({ x, y, z }) =>
    x === 1 && z === 0 && y === envelope.min.y
      ? { loaded: false, block: null }
      : x === 1 && z === 1
        ? { block: "minecraft:stone" }
        : {}
  );
  const { points, ...meta } = observation;
  const packed = {
    ...meta,
    indices: Uint16Array.from(points, (p) =>
      !p.loaded ? 0 : p.block === "minecraft:air" ? 1 : 2
    ),
    palette: [
      { block: "minecraft:air", states: {} },
      { block: "minecraft:stone", states: {} },
    ],
  };
  expect(validateSite(packed, requirements)).toEqual(
    validateSite(observation, requirements)
  );
  // A location just past the end of a row cannot alias the next row.
  const smaller = volume();
  const { points: other, ...info } = smaller;
  expect(
    validateSite(
      {
        ...info,
        indices: Uint16Array.from(other, (p) =>
          p.block === "minecraft:air" ? 1 : 2
        ),
        palette: packed.palette,
      },
      requirements
    )
  ).toEqual(validateSite(smaller, requirements));
});
