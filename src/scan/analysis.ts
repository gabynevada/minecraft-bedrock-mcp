import { volumeIndex } from "./grid.js";
import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import type { HeightmapColumn } from "../utils/render/heightmap-ascii.js";
import type {
  BlockSample,
  Bounds2,
  Bounds3,
  Footprint,
  SiteIssue,
  SiteProposal,
  SiteRequirements,
  SiteValidation,
  StructureCandidate,
  SurfaceObservation,
  SurveyAnalysis,
  VolumeObservation,
  PackedVolume,
} from "./types.js";

const MIN_Y = -64;
const MAX_Y = 319;
const MAX_COORD = 30_000_000;
const MAX_CANDIDATES = 24;
const MAX_ISSUES = 12;
const AIR = new Set(["air", "cave_air", "void_air"]);
const NATURAL_GROUND = new Set([
  "stone",
  "granite",
  "diorite",
  "andesite",
  "deepslate",
  "tuff",
  "calcite",
  "grass_block",
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "podzol",
  "mycelium",
  "moss_block",
  "sand",
  "red_sand",
  "gravel",
  "clay",
  "bedrock",
  "netherrack",
  "end_stone",
  "snow_block",
  "ice",
  "packed_ice",
  "blue_ice",
]);
const FULL_CUBES = new Set([
  ...NATURAL_GROUND,
  "cobblestone",
  "mossy_cobblestone",
  "smooth_stone",
  "stone_bricks",
  "mossy_stone_bricks",
  "cracked_stone_bricks",
  "chiseled_stone_bricks",
  "polished_granite",
  "polished_diorite",
  "polished_andesite",
  "polished_tuff",
  "polished_deepslate",
  "cobbled_deepslate",
  "deepslate_tiles",
  "blackstone",
  "polished_blackstone",
  "basalt",
  "polished_basalt",
  "smooth_basalt",
  "obsidian",
  "crying_obsidian",
  "sandstone",
  "red_sandstone",
  "cut_sandstone",
  "cut_red_sandstone",
  "smooth_sandstone",
  "smooth_red_sandstone",
  "glass",
  "tinted_glass",
  "glowstone",
  "sea_lantern",
  "prismarine",
  "dark_prismarine",
  "purpur_block",
  "purpur_pillar",
  "quartz_block",
  "quartz_pillar",
  "smooth_quartz",
  "coal_block",
  "iron_block",
  "gold_block",
  "diamond_block",
  "emerald_block",
  "lapis_block",
  "redstone_block",
  "netherite_block",
  "amethyst_block",
  "copper_block",
  "raw_iron_block",
  "raw_gold_block",
  "raw_copper_block",
  "packed_mud",
  "bamboo_block",
  "stripped_bamboo_block",
  "dried_kelp_block",
  "crimson_stem",
  "warped_stem",
  "stripped_crimson_stem",
  "stripped_warped_stem",
  "mushroom_stem",
]);

function vanilla(block: string): string | null {
  if (block.startsWith("minecraft:")) return block.slice(10);
  return block.includes(":") ? null : block;
}

/** Intentionally conservative: unrecognized/custom blocks need manual review. */
function supportsBuilding(block: string): boolean {
  const id = vanilla(block);
  return (
    id !== null &&
    (FULL_CUBES.has(id) ||
      /_(planks|bricks|concrete|terracotta|wool|stained_glass|log|wood|hyphae|ore)$/.test(
        id
      ))
  );
}

function integer(value: number, name: string, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
}

function validateBounds2(bounds: Bounds2, name: string): void {
  for (const axis of ["x", "z"] as const) {
    integer(bounds.min[axis], `${name}.min.${axis}`, -MAX_COORD, MAX_COORD);
    integer(bounds.max[axis], `${name}.max.${axis}`, -MAX_COORD, MAX_COORD);
    if (bounds.min[axis] > bounds.max[axis])
      throw new Error(`${name}.min.${axis} must not exceed max.${axis}.`);
  }
}

function validateBounds(bounds: Bounds3, name: string): void {
  validateBounds2(bounds, name);
  integer(bounds.min.y, `${name}.min.y`, MIN_Y, MAX_Y);
  integer(bounds.max.y, `${name}.max.y`, MIN_Y, MAX_Y);
  if (bounds.min.y > bounds.max.y)
    throw new Error(`${name}.min.y must not exceed max.y.`);
}

function inside2(p: { x: number; z: number }, bounds: Bounds2): boolean {
  return (
    p.x >= bounds.min.x &&
    p.x <= bounds.max.x &&
    p.z >= bounds.min.z &&
    p.z <= bounds.max.z
  );
}

function key2(x: number, z: number): string {
  return `${x},${z}`;
}
function key3(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

/** Number of empty columns between inclusive rectangles; diagonal gaps use
 * Chebyshev distance. Zero permits adjacency, but never horizontal overlap. */
function separated(a: Bounds2, b: Bounds2, setback: number): boolean {
  const dx = Math.max(b.min.x - a.max.x - 1, a.min.x - b.max.x - 1);
  const dz = Math.max(b.min.z - a.max.z - 1, a.min.z - b.max.z - 1);
  return (dx >= 0 || dz >= 0) && Math.max(dx, dz) >= setback;
}

function category(block: string): {
  kind: StructureCandidate["kind"];
  group: string;
} {
  const id = vanilla(block) ?? block;
  if (
    /(^|_)(leaves|log|wood|stem|hyphae|sapling|flower|tulip|roots|vine|vines|fern|grass|bush)$/.test(
      id
    ) ||
    /^(bamboo|cactus|sugar_cane|mangrove_roots|azalea|flowering_azalea|dandelion|poppy|deadbush)$/.test(
      id
    )
  )
    return { kind: "vegetation", group: "vegetation" };
  if (/water|lava|fire|magma|powder_snow/.test(id))
    return { kind: "terrain", group: "hazard" };
  if (
    /plank|brick|concrete|terracotta|wool|glass|copper|quartz|prismarine|purpur|polished|chiseled|smooth_|cut_|cobble|deepslate_tile|door|slab|stairs|fence|wall$|lantern|torch|rail|chest/.test(
      id
    )
  )
    return { kind: "construction", group: "construction" };
  return {
    kind: "terrain",
    group: NATURAL_GROUND.has(id) ? "ground" : "other",
  };
}

function surfaceColumns(
  observation: SurfaceObservation
): Map<string, HeightmapColumn | null> {
  const columns = new Map<string, HeightmapColumn | null>();
  for (const column of observation.columns) {
    if (
      !Number.isSafeInteger(column.x) ||
      !Number.isSafeInteger(column.z) ||
      !inside2(column, observation.bounds)
    )
      continue;
    const key = key2(column.x, column.z);
    const known =
      Number.isSafeInteger(column.y) &&
      column.y !== null &&
      column.y >= MIN_Y &&
      column.y <= MAX_Y &&
      typeof column.blockName === "string" &&
      column.blockName.length > 0 &&
      !AIR.has(vanilla(column.blockName) ?? "") &&
      (column.groundY === undefined ||
        (Number.isSafeInteger(column.groundY) &&
          column.groundY >= MIN_Y &&
          column.groundY <= column.y));
    const previous = columns.get(key);
    const next = known ? column : null;
    if (!columns.has(key)) columns.set(key, next);
    else if (
      previous === null ||
      next === null ||
      previous?.y !== next.y ||
      previous.blockName !== next.blockName ||
      previous.groundY !== next.groundY ||
      previous.groundBlock !== next.groundBlock
    )
      columns.set(key, null);
  }
  return columns;
}

/** Scan once in row order. A valid width-long run ending at x extends
 * the rectangle above it only when both rows have the same ground height.
 * Each column is tested once, with just one row of scratch space. */
function* flatFootprints(
  columns: Map<string, HeightmapColumn | null>,
  { min, max }: Bounds2,
  { width, depth, height }: Footprint
): Generator<Bounds3> {
  const rowSize = max.x - min.x + 1;
  if (width > rowSize || depth > max.z - min.z + 1) return;
  const heights = new Int16Array(rowSize);
  const depths = new Uint16Array(rowSize);
  for (let z = min.z; z <= max.z; z++) {
    let run = 0;
    let rowY: number | undefined;
    for (let x = min.x; x <= max.x; x++) {
      const i = x - min.x;
      const c = columns.get(key2(x, z));
      const id = c?.blockName ? vanilla(c.blockName) : null;
      if (
        !c ||
        c.y === null ||
        c.y + height > MAX_Y ||
        id === null ||
        !NATURAL_GROUND.has(id) ||
        (c.groundY !== undefined && c.groundY !== c.y)
      ) {
        run = 0;
        depths[i] = 0;
        continue;
      }
      run = rowY === c.y ? run + 1 : 1;
      rowY = c.y;
      if (run < width) {
        depths[i] = 0;
        continue;
      }
      const rows = heights[i] === c.y ? depths[i]! + 1 : 1;
      depths[i] = rows;
      heights[i] = c.y;
      if (rows >= depth)
        yield {
          min: { x: x - width + 1, y: c.y + 1, z: z - depth + 1 },
          max: { x, y: c.y + height, z },
        };
    }
  }
}

export function analyzeSurvey(
  observation: SurfaceObservation,
  footprint?: Footprint,
  options: {
    reference?: Bounds3;
    side?: "north" | "south" | "east" | "west";
    setback?: number;
  } = {}
): SurveyAnalysis {
  if (
    observation.dimension !== "minecraft:overworld" ||
    observation.resolution !== 1
  )
    throw new Error("Survey requires full-resolution Overworld observations.");
  validateBounds2(observation.bounds, "survey bounds");
  const { min, max } = observation.bounds;
  const area = (max.x - min.x + 1) * (max.z - min.z + 1);
  if (area > SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS)
    throw new Error("Survey exceeds the surface column limit.");
  if (footprint)
    for (const key of ["width", "depth", "height"] as const)
      integer(
        footprint[key],
        `footprint.${key}`,
        1,
        key === "height" ? MAX_Y - MIN_Y + 1 : MAX_COORD
      );
  const setback = options.setback ?? 0;
  integer(setback, "setback", 0, MAX_COORD);
  if (options.reference) validateBounds(options.reference, "reference");
  if (options.side && !options.reference)
    throw new Error("A preferred side requires reference bounds.");
  const columns = surfaceColumns(observation);
  const warnings = [
    "Candidates are heuristic surface components, not verified buildings or full building volumes. Paths can join buildings; natural-material buildings and vegetation can be ambiguous.",
  ];
  const known = [...columns.values()].filter((c) => c !== null).length;
  if (known < area)
    warnings.push(
      `${area - known} surface columns are unknown; unknown columns cannot support a site proposal.`
    );
  const seen = new Set<string>();
  const candidates: StructureCandidate[] = [];
  let diagonal = false;
  for (let z = min.z; z <= max.z; z++)
    for (let x = min.x; x <= max.x; x++) {
      const startKey = key2(x, z);
      const start = columns.get(startKey);
      if (!start || seen.has(startKey)) continue;
      const type = category(start.blockName!);
      const queue = [start];
      seen.add(startKey);
      const bounds: Bounds3 = {
        min: { x, y: start.groundY ?? start.y!, z },
        max: { x, y: start.y!, z },
      };
      const materials = new Set<string>();
      for (let i = 0; i < queue.length; i++) {
        const c = queue[i]!;
        materials.add(c.blockName!);
        bounds.min.x = Math.min(bounds.min.x, c.x);
        bounds.min.y = Math.min(bounds.min.y, c.groundY ?? c.y!);
        bounds.min.z = Math.min(bounds.min.z, c.z);
        bounds.max.x = Math.max(bounds.max.x, c.x);
        bounds.max.y = Math.max(bounds.max.y, c.y!);
        bounds.max.z = Math.max(bounds.max.z, c.z);
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const neighborKey = key2(c.x + dx!, c.z + dz!);
          const neighbor = columns.get(neighborKey);
          if (
            !neighbor ||
            seen.has(neighborKey) ||
            category(neighbor.blockName!).group !== type.group
          )
            continue;
          seen.add(neighborKey);
          queue.push(neighbor);
        }
        if (type.kind !== "terrain")
          for (const dx of [-1, 1])
            for (const dz of [-1, 1]) {
              const neighbor = columns.get(key2(c.x + dx, c.z + dz));
              if (
                neighbor &&
                category(neighbor.blockName!).group === type.group &&
                category(columns.get(key2(c.x + dx, c.z))?.blockName ?? "")
                  .group !== type.group &&
                category(columns.get(key2(c.x, c.z + dz))?.blockName ?? "")
                  .group !== type.group
              )
                diagonal = true;
            }
      }
      const clipped =
        bounds.min.x === min.x ||
        bounds.max.x === max.x ||
        bounds.min.z === min.z ||
        bounds.max.z === max.z;
      candidates.push({
        id: "",
        kind: type.kind,
        bounds,
        columns: queue.length,
        materials: [...materials].sort(),
        clipped,
        heuristic: true,
      });
    }
  const priority = { construction: 0, vegetation: 1, terrain: 2 };
  candidates.sort(
    (a, b) =>
      priority[a.kind] - priority[b.kind] ||
      b.columns - a.columns ||
      a.bounds.min.z - b.bounds.min.z ||
      a.bounds.min.x - b.bounds.min.x
  );
  candidates.forEach((c, i) => {
    c.id = `candidate-${i + 1}`;
  });
  if (diagonal)
    warnings.push(
      "Diagonal contacts remain separate surface components; object identity is ambiguous."
    );
  if (candidates.some((c) => c.clipped))
    warnings.push(
      "Some candidates touch the survey boundary and may continue beyond it."
    );
  if (candidates.length > MAX_CANDIDATES)
    warnings.push(
      `Only ${MAX_CANDIDATES} of ${candidates.length} candidates are returned.`
    );
  const sites: SiteProposal[] = [];
  if (footprint) {
    const proposals: SiteProposal[] = [];
    const ref = options.reference;
    for (const bounds of flatFootprints(
      columns,
      observation.bounds,
      footprint
    )) {
      if (
        ref &&
        (!separated(bounds, ref, setback) ||
          (options.side === "north" && bounds.max.z >= ref.min.z - setback) ||
          (options.side === "south" && bounds.min.z <= ref.max.z + setback) ||
          (options.side === "west" && bounds.max.x >= ref.min.x - setback) ||
          (options.side === "east" && bounds.min.x <= ref.max.x + setback))
      )
        continue;
      proposals.push({
        bounds,
        status: "unvalidated",
        groundY: bounds.min.y - 1,
        reason:
          "Flat, dry, fully observed natural surface. Exact support and volume clearance still require validation.",
      });
    }
    const target = ref ?? observation.bounds;
    const centerX = (target.min.x + target.max.x) / 2;
    const centerZ = (target.min.z + target.max.z) / 2;
    const distance = (s: SiteProposal) =>
      ((s.bounds.min.x + s.bounds.max.x) / 2 - centerX) ** 2 +
      ((s.bounds.min.z + s.bounds.max.z) / 2 - centerZ) ** 2;
    proposals.sort(
      (a, b) =>
        distance(a) - distance(b) ||
        a.bounds.min.z - b.bounds.min.z ||
        a.bounds.min.x - b.bounds.min.x
    );
    for (const site of proposals) {
      if (sites.every((other) => separated(site.bounds, other.bounds, 0)))
        sites.push(site);
      if (sites.length === 5) break;
    }
    if (!sites.length)
      warnings.push(
        "No fully observed flat natural-ground rectangle fits the requested footprint and constraints."
      );
  }
  return { candidates: candidates.slice(0, MAX_CANDIDATES), sites, warnings };
}

/** Enclosing read box; only the original footprint needs foundation support. */
export function siteReadBounds(requirements: SiteRequirements): Bounds3 {
  validateBounds(requirements.bounds, "site bounds");
  const clearance = requirements.clearance ?? 0;
  integer(clearance, "clearance", 0, MAX_COORD);
  integer(requirements.setback ?? 0, "setback", 0, MAX_COORD);
  for (const bounds of requirements.exclude ?? [])
    validateBounds(bounds, "excluded bounds");
  const { min, max } = requirements.bounds;
  const bounds = {
    min: { x: min.x - clearance, y: min.y - 1, z: min.z - clearance },
    max: { x: max.x + clearance, y: max.y + clearance, z: max.z + clearance },
  };
  validateBounds(bounds, "site read bounds");
  const volume =
    (bounds.max.x - bounds.min.x + 1) *
    (bounds.max.y - bounds.min.y + 1) *
    (bounds.max.z - bounds.min.z + 1);
  if (volume > SCAN_LIMITS.MAX_VOLUME_CELLS)
    throw new Error(
      `Site check requires ${volume} cells; limit is ${SCAN_LIMITS.MAX_VOLUME_CELLS}. Reduce the envelope or clearance.`
    );
  return bounds;
}

function sameSample(a: BlockSample, b: BlockSample): boolean {
  if (a.block !== b.block) return false;
  const aStates = Object.entries(a.states).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  const bStates = Object.entries(b.states).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return JSON.stringify(aStates) === JSON.stringify(bStates);
}

export function validateSite(
  observation: VolumeObservation | PackedVolume,
  requirements: SiteRequirements
): SiteValidation {
  const checkedBounds = siteReadBounds(requirements);
  validateBounds(observation.bounds, "observation bounds");
  const samples = new Map<string, BlockSample | null>();
  for (const point of "points" in observation ? observation.points : []) {
    if (
      ![point.x, point.y, point.z].every(Number.isSafeInteger) ||
      !inside2(point, observation.bounds) ||
      point.y < observation.bounds.min.y ||
      point.y > observation.bounds.max.y ||
      !inside2(point, checkedBounds) ||
      point.y < checkedBounds.min.y ||
      point.y > checkedBounds.max.y
    )
      continue;
    const key = key3(point.x, point.y, point.z);
    const known =
      observation.dimension === "minecraft:overworld" &&
      observation.resolution === 1 &&
      point.loaded === true &&
      typeof point.block === "string" &&
      point.block.length > 0 &&
      point.states !== null &&
      typeof point.states === "object";
    const previous = samples.get(key);
    if (!samples.has(key)) samples.set(key, known ? point : null);
    else if (
      !known ||
      previous === null ||
      !previous ||
      !sameSample(previous, point)
    )
      samples.set(key, null);
  }
  const blockingIssues: SiteIssue[] = [];
  const unknownIssues: SiteIssue[] = [];
  let issueCount = 0;
  let requested = 0;
  let observed = 0;
  let blocked = false;
  const checks = { clearance: true, support: true, exclusions: true };
  const addIssue = (issue: SiteIssue, decisive = false) => {
    issueCount++;
    const issues = decisive ? blockingIssues : unknownIssues;
    if (issues.length < MAX_ISSUES) issues.push(issue);
  };
  const inspect = (x: number, y: number, z: number, support: boolean) => {
    requested++;
    const { min, max } = observation.bounds;
    const sample =
      "indices" in observation
        ? observation.dimension === "minecraft:overworld" &&
          observation.resolution === 1 &&
          x >= min.x &&
          x <= max.x &&
          y >= min.y &&
          y <= max.y &&
          z >= min.z &&
          z <= max.z
          ? observation.palette[
              observation.indices[volumeIndex(observation.bounds, x, y, z)]! - 1
            ]
          : undefined
        : samples.get(key3(x, y, z));
    const check = support ? "support" : "clearance";
    if (!sample?.block) {
      checks[check] = false;
      addIssue({
        x,
        y,
        z,
        reason: support
          ? "Foundation support is unknown."
          : "Required air clearance is unknown.",
        block: null,
      });
      return;
    }
    observed++;
    const allowed = support
      ? supportsBuilding(sample.block)
      : AIR.has(vanilla(sample.block) ?? "");
    if (!allowed) {
      checks[check] = false;
      blocked = true;
      addIssue(
        {
          x,
          y,
          z,
          reason: support
            ? "Foundation requires a known full support block."
            : "Required construction or clearance volume is occupied.",
          block: sample.block,
        },
        true
      );
    }
  };
  for (let y = requirements.bounds.min.y; y <= checkedBounds.max.y; y++)
    for (let z = checkedBounds.min.z; z <= checkedBounds.max.z; z++)
      for (let x = checkedBounds.min.x; x <= checkedBounds.max.x; x++)
        inspect(x, y, z, false);
  for (let z = requirements.bounds.min.z; z <= requirements.bounds.max.z; z++)
    for (let x = requirements.bounds.min.x; x <= requirements.bounds.max.x; x++)
      inspect(x, requirements.bounds.min.y - 1, z, true);
  for (const bounds of requirements.exclude ?? [])
    if (!separated(requirements.bounds, bounds, requirements.setback ?? 0)) {
      blocked = true;
      checks.exclusions = false;
      addIssue(
        {
          ...bounds.min,
          reason:
            "The construction envelope overlaps an exclusion or violates its horizontal setback (empty-column Chebyshev gap).",
        },
        true
      );
    }
  const unknown = requested - observed;
  return {
    status: blocked ? "blocked" : unknown ? "unknown" : "clear",
    coverage: { requested, observed, unknown, complete: unknown === 0 },
    bounds: requirements.bounds,
    checkedBounds,
    issues: [...blockingIssues, ...unknownIssues].slice(0, MAX_ISSUES),
    issueCount,
    checks,
  };
}
