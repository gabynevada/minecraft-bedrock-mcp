/**
 * Pure helpers for the `biome` tool: name resolution against the game's
 * biome registry, dimension inference, compass bearings and the widening
 * search ladder used to keep each native search bounded.
 */

export interface BiomeInfo {
  id: string;
  tags: string[];
}

export type BiomeDimension = "overworld" | "nether" | "the_end";

/** Java Edition names for biomes whose Bedrock ids differ. */
const JAVA_ALIASES: Record<string, string> = {
  badlands: "mesa",
  eroded_badlands: "mesa_bryce",
  wooded_badlands: "mesa_plateau_stone",
  mushroom_fields: "mushroom_island",
  nether_wastes: "hell",
  windswept_hills: "extreme_hills",
  windswept_forest: "extreme_hills_plus_trees",
  windswept_gravelly_hills: "extreme_hills_mutated",
  windswept_savanna: "savanna_mutated",
  dark_forest: "roofed_forest",
  old_growth_pine_taiga: "mega_taiga",
  old_growth_spruce_taiga: "redwood_taiga_mutated",
  old_growth_birch_forest: "birch_forest_mutated",
  snowy_plains: "ice_plains",
  ice_spikes: "ice_plains_spikes",
  snowy_taiga: "cold_taiga",
  stony_shore: "stone_beach",
  snowy_beach: "cold_beach",
  sparse_jungle: "jungle_edge",
  swamp: "swampland",
  end: "the_end",
};

const MAX_SUGGESTIONS = 6;

function shortId(id: string): string {
  return id.replace(/^minecraft:/, "");
}

/** "Cherry Grove", "cherry-grove" and "minecraft:cherry_grove" → "cherry_grove". */
export function normalizeBiomeQuery(query: string): string {
  return shortId(query.trim().toLowerCase()).replace(/[\s-]+/g, "_");
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j] ?? 0;
      row[j] = Math.min(
        cur + 1,
        (row[j - 1] ?? 0) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      prev = cur;
    }
  }
  return row[b.length] ?? 0;
}

/**
 * Resolves a user-supplied biome name. Exact ids and Java aliases resolve
 * directly; a fragment that matches exactly one id resolves to it. Anything
 * else returns suggestions instead of guessing.
 */
export function resolveBiome(
  query: string,
  biomes: BiomeInfo[]
): { biome: BiomeInfo | null; suggestions: string[] } {
  const q = normalizeBiomeQuery(query);
  const byShort = new Map(biomes.map((b) => [shortId(b.id), b]));
  const exact = byShort.get(q) ?? byShort.get(JAVA_ALIASES[q] ?? "");
  if (exact) return { biome: exact, suggestions: [] };

  const containing = [...byShort.keys()].filter((id) => id.includes(q));
  if (q.length > 0 && containing.length === 1)
    return {
      biome: byShort.get(containing[0] as string) ?? null,
      suggestions: [],
    };

  const ranked = [...byShort.keys()]
    .map((id) => ({
      id,
      score: id.includes(q) ? 0 : editDistance(q, id),
    }))
    .filter((r) => r.score <= Math.max(3, Math.floor(q.length / 3)))
    .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
    .slice(0, MAX_SUGGESTIONS)
    .map((r) => `minecraft:${r.id}`);
  return { biome: null, suggestions: ranked };
}

/** Nether and End biomes carry their dimension as a tag. */
export function biomeDimension(biome: BiomeInfo): BiomeDimension {
  if (biome.tags.includes("nether")) return "nether";
  if (biome.tags.includes("the_end")) return "the_end";
  return "overworld";
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

/** Horizontal distance and bearing; Minecraft north is -Z, east is +X. */
export function bearing(
  from: { x: number; z: number },
  to: { x: number; z: number }
): { distance: number; degrees: number; compass: string } {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const degrees =
    (Math.round((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360;
  return {
    distance: Math.round(Math.hypot(dx, dz)),
    degrees,
    compass: COMPASS[Math.round(degrees / 45) % 8] as string,
  };
}

/** Search box edges, doubling from `first` up to 2 × maxRadius. */
export function searchSizes(maxRadius: number, first = 512): number[] {
  const last = Math.max(128, Math.ceil(maxRadius * 2));
  const sizes: number[] = [];
  for (let s = first; s < last; s *= 2) sizes.push(s);
  sizes.push(last);
  return sizes;
}
