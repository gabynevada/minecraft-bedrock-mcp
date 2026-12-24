/**
 * How a block looks in the image renderers: an average-texture color, a
 * coarse shape (full cube, slab, flat, plant, post), and whether it is
 * see-through.
 *
 * Bedrock's scripting API exposes no map color, so colors come from a
 * hand-tuned table of common blocks, then family rules (dye colors, wood
 * species, `_stairs`/`_slab`/`_wall` variants of a base block), then
 * keyword fallbacks, and finally a stable muted hash color so an unknown
 * block is at least consistent between renders.
 *
 * Pure — no game-side calls.
 */

import type { RGB } from "./canvas.js";

type States = Record<string, string | number | boolean>;

const EXACT: Record<string, RGB> = {
  // Terrain
  grass_block: [109, 153, 48],
  dirt: [134, 96, 67],
  coarse_dirt: [119, 85, 59],
  rooted_dirt: [144, 103, 76],
  podzol: [91, 63, 24],
  mycelium: [111, 99, 105],
  farmland: [81, 44, 15],
  grass_path: [148, 122, 65],
  dirt_path: [148, 122, 65],
  mud: [60, 57, 60],
  sand: [219, 207, 163],
  red_sand: [190, 102, 33],
  suspicious_sand: [219, 207, 163],
  gravel: [131, 127, 126],
  suspicious_gravel: [131, 127, 126],
  clay: [160, 166, 179],
  stone: [125, 125, 125],
  cobblestone: [122, 122, 122],
  mossy_cobblestone: [110, 118, 94],
  granite: [149, 103, 85],
  diorite: [188, 188, 188],
  andesite: [136, 136, 137],
  deepslate: [80, 80, 82],
  cobbled_deepslate: [77, 77, 80],
  tuff: [108, 109, 102],
  calcite: [223, 224, 220],
  dripstone_block: [134, 107, 92],
  bedrock: [85, 85, 85],
  obsidian: [15, 10, 24],
  crying_obsidian: [32, 10, 60],
  moss_block: [89, 109, 45],
  moss_carpet: [89, 109, 45],
  sandstone: [216, 203, 155],
  red_sandstone: [186, 99, 29],
  netherrack: [97, 38, 38],
  soul_sand: [81, 62, 50],
  soul_soil: [75, 57, 46],
  crimson_nylium: [130, 31, 31],
  warped_nylium: [43, 114, 101],
  end_stone: [219, 222, 158],
  magma: [142, 63, 31],
  amethyst_block: [133, 97, 191],
  budding_amethyst: [132, 96, 186],
  // Fluids / cold
  water: [63, 118, 228],
  flowing_water: [63, 118, 228],
  lava: [207, 92, 20],
  flowing_lava: [207, 92, 20],
  snow: [249, 254, 254],
  snow_layer: [249, 254, 254],
  powder_snow: [248, 253, 253],
  ice: [145, 183, 253],
  packed_ice: [141, 180, 250],
  blue_ice: [116, 167, 253],
  // Ores
  coal_ore: [105, 105, 105],
  iron_ore: [136, 129, 122],
  copper_ore: [124, 125, 120],
  gold_ore: [145, 133, 106],
  redstone_ore: [133, 107, 107],
  lapis_ore: [99, 110, 132],
  diamond_ore: [121, 141, 140],
  emerald_ore: [117, 136, 124],
  nether_gold_ore: [115, 54, 42],
  quartz_ore: [117, 65, 62],
  ancient_debris: [96, 64, 56],
  // Built stone
  stone_bricks: [122, 121, 122],
  mossy_stone_bricks: [115, 121, 105],
  cracked_stone_bricks: [118, 117, 118],
  chiseled_stone_bricks: [120, 119, 120],
  smooth_stone: [159, 159, 159],
  bricks: [151, 98, 83],
  brick_block: [151, 98, 83],
  mud_bricks: [137, 103, 79],
  packed_mud: [142, 106, 80],
  deepslate_bricks: [70, 70, 71],
  deepslate_tiles: [54, 54, 55],
  polished_deepslate: [72, 72, 73],
  tuff_bricks: [98, 102, 95],
  polished_tuff: [97, 104, 99],
  polished_granite: [154, 106, 89],
  polished_diorite: [193, 193, 195],
  polished_andesite: [132, 134, 133],
  quartz_block: [236, 230, 223],
  smooth_quartz: [236, 230, 223],
  quartz_bricks: [234, 229, 221],
  quartz_pillar: [235, 230, 224],
  chiseled_quartz_block: [231, 226, 218],
  purpur_block: [170, 126, 170],
  purpur_pillar: [171, 129, 171],
  prismarine: [99, 156, 151],
  prismarine_bricks: [99, 171, 158],
  dark_prismarine: [51, 91, 75],
  nether_brick: [44, 21, 26],
  nether_bricks: [44, 21, 26],
  red_nether_brick: [69, 7, 9],
  red_nether_bricks: [69, 7, 9],
  blackstone: [42, 36, 41],
  polished_blackstone: [53, 48, 56],
  polished_blackstone_bricks: [48, 42, 49],
  basalt: [80, 81, 86],
  polished_basalt: [99, 98, 100],
  smooth_basalt: [72, 72, 78],
  end_bricks: [218, 224, 162],
  end_stone_bricks: [218, 224, 162],
  smooth_sandstone: [223, 214, 170],
  cut_sandstone: [217, 206, 159],
  smooth_red_sandstone: [181, 97, 31],
  cut_red_sandstone: [189, 101, 31],
  // Metal / mineral blocks
  iron_block: [220, 220, 220],
  gold_block: [246, 208, 61],
  diamond_block: [98, 237, 228],
  emerald_block: [42, 203, 87],
  lapis_block: [30, 67, 140],
  redstone_block: [175, 24, 5],
  coal_block: [16, 15, 15],
  netherite_block: [66, 61, 63],
  copper_block: [192, 107, 79],
  exposed_copper: [161, 125, 103],
  weathered_copper: [108, 153, 110],
  oxidized_copper: [82, 162, 132],
  raw_iron_block: [166, 135, 107],
  raw_gold_block: [221, 169, 46],
  raw_copper_block: [154, 105, 79],
  bone_block: [229, 225, 207],
  // Utility / furniture
  hay_block: [166, 136, 38],
  bookshelf: [117, 94, 59],
  crafting_table: [120, 80, 50],
  furnace: [110, 110, 110],
  blast_furnace: [95, 95, 97],
  smoker: [95, 83, 69],
  chest: [160, 110, 40],
  trapped_chest: [160, 110, 40],
  barrel: [134, 100, 58],
  ender_chest: [30, 45, 45],
  anvil: [68, 68, 68],
  cauldron: [60, 60, 62],
  tnt: [180, 60, 40],
  jukebox: [94, 64, 47],
  noteblock: [88, 58, 40],
  beacon: [117, 220, 215],
  enchanting_table: [80, 30, 40],
  glowstone: [171, 131, 84],
  sea_lantern: [172, 199, 190],
  redstone_lamp: [150, 90, 50],
  lit_redstone_lamp: [210, 150, 90],
  shroomlight: [240, 146, 70],
  ochre_froglight: [250, 245, 206],
  verdant_froglight: [229, 244, 228],
  pearlescent_froglight: [245, 240, 239],
  torch: [250, 200, 80],
  soul_torch: [110, 220, 230],
  redstone_torch: [210, 40, 20],
  lantern: [200, 150, 70],
  soul_lantern: [90, 170, 180],
  campfire: [160, 90, 50],
  glass: [200, 220, 230],
  glass_pane: [200, 220, 230],
  tinted_glass: [44, 38, 46],
  iron_bars: [140, 140, 140],
  ladder: [150, 115, 70],
  rail: [125, 110, 90],
  golden_rail: [150, 125, 80],
  detector_rail: [120, 100, 90],
  activator_rail: [130, 90, 80],
  scaffolding: [175, 145, 80],
  cobweb: [228, 233, 234],
  web: [228, 233, 234],
  // Plants
  short_grass: [95, 145, 55],
  tallgrass: [95, 145, 55],
  tall_grass: [95, 145, 55],
  fern: [85, 130, 50],
  large_fern: [85, 130, 50],
  deadbush: [120, 90, 40],
  dead_bush: [120, 90, 40],
  vine: [60, 110, 30],
  waterlily: [32, 128, 48],
  lily_pad: [32, 128, 48],
  reeds: [148, 192, 101],
  sugar_cane: [148, 192, 101],
  cactus: [85, 127, 43],
  pumpkin: [198, 118, 24],
  carved_pumpkin: [198, 118, 24],
  lit_pumpkin: [214, 140, 30],
  melon_block: [111, 145, 30],
  wheat: [170, 160, 70],
  carrots: [80, 140, 40],
  potatoes: [80, 140, 40],
  beetroot: [80, 130, 40],
  bamboo: [93, 144, 19],
  seagrass: [50, 120, 40],
  kelp: [60, 120, 40],
  brown_mushroom: [150, 110, 80],
  red_mushroom: [200, 40, 40],
  brown_mushroom_block: [149, 111, 81],
  red_mushroom_block: [200, 46, 45],
  sweet_berry_bush: [60, 100, 40],
  azalea: [100, 125, 50],
  flowering_azalea: [150, 120, 140],
  big_dripleaf: [95, 140, 40],
  small_dripleaf_block: [95, 140, 40],
  spore_blossom: [210, 110, 170],
  hanging_roots: [160, 115, 90],
  glow_lichen: [110, 130, 120],
  pointed_dripstone: [130, 105, 90],
  sculk: [13, 30, 36],
  sculk_vein: [13, 30, 36],
  sculk_sensor: [20, 60, 70],
  sculk_catalyst: [30, 50, 55],
  sculk_shrieker: [190, 190, 170],
  // Misc
  terracotta: [152, 94, 68],
  hardened_clay: [152, 94, 68],
  honey_block: [240, 170, 40],
  honeycomb_block: [229, 148, 29],
  slime: [110, 190, 90],
  sponge: [195, 192, 74],
  wet_sponge: [171, 181, 70],
  dried_kelp_block: [50, 58, 38],
  target: [226, 170, 157],
  bell: [230, 190, 60],
  flower_pot: [120, 65, 50],
  // Bedrock legacy: bare door/trapdoor/fence-gate ids are oak
  wooden_door: [162, 131, 79],
  trapdoor: [162, 131, 79],
  fence_gate: [162, 131, 79],
  wooden_slab: [162, 131, 79],
  double_wooden_slab: [162, 131, 79],
  iron_door: [200, 200, 200],
  iron_trapdoor: [200, 200, 200],
};

const DYE: Record<string, RGB> = {
  white: [207, 213, 214],
  orange: [224, 97, 1],
  magenta: [169, 48, 159],
  light_blue: [36, 137, 199],
  yellow: [241, 175, 21],
  lime: [94, 169, 24],
  pink: [214, 101, 143],
  gray: [55, 58, 62],
  light_gray: [125, 125, 115],
  silver: [125, 125, 115],
  cyan: [21, 119, 136],
  purple: [100, 32, 156],
  blue: [45, 47, 143],
  brown: [96, 60, 32],
  green: [73, 91, 36],
  red: [142, 33, 33],
  black: [8, 10, 15],
};

const TERRACOTTA: Record<string, RGB> = {
  white: [210, 178, 161],
  orange: [162, 84, 38],
  magenta: [150, 88, 109],
  light_blue: [113, 109, 138],
  yellow: [186, 133, 35],
  lime: [104, 118, 53],
  pink: [162, 78, 79],
  gray: [58, 42, 36],
  light_gray: [135, 107, 98],
  silver: [135, 107, 98],
  cyan: [87, 91, 91],
  purple: [118, 70, 86],
  blue: [74, 60, 91],
  brown: [77, 51, 36],
  green: [76, 83, 42],
  red: [143, 61, 47],
  black: [37, 23, 17],
};

const WOOD: Record<string, { planks: RGB; bark: RGB; leaves: RGB }> = {
  pale_oak: {
    planks: [228, 217, 216],
    bark: [88, 77, 74],
    leaves: [160, 165, 150],
  },
  dark_oak: { planks: [67, 43, 20], bark: [60, 46, 26], leaves: [50, 95, 25] },
  oak: { planks: [162, 131, 79], bark: [109, 85, 50], leaves: [60, 110, 30] },
  spruce: {
    planks: [115, 85, 49],
    bark: [58, 37, 16],
    leaves: [55, 90, 55],
  },
  birch: {
    planks: [192, 175, 121],
    bark: [216, 215, 210],
    leaves: [80, 110, 45],
  },
  jungle: {
    planks: [160, 115, 81],
    bark: [85, 68, 25],
    leaves: [50, 120, 25],
  },
  acacia: {
    planks: [168, 90, 50],
    bark: [103, 96, 86],
    leaves: [70, 110, 25],
  },
  mangrove: {
    planks: [117, 54, 48],
    bark: [84, 66, 36],
    leaves: [70, 110, 30],
  },
  cherry: {
    planks: [226, 178, 172],
    bark: [54, 33, 44],
    leaves: [230, 170, 200],
  },
  bamboo: {
    planks: [194, 173, 80],
    bark: [127, 142, 58],
    leaves: [93, 144, 19],
  },
  crimson: {
    planks: [101, 48, 70],
    bark: [92, 25, 29],
    leaves: [130, 20, 20],
  },
  warped: {
    planks: [43, 104, 99],
    bark: [58, 58, 77],
    leaves: [22, 120, 120],
  },
};

const DYE_RE =
  /^(light_blue|light_gray|white|orange|magenta|yellow|lime|pink|gray|silver|cyan|purple|blue|brown|green|red|black)_(.+)$/;
const WOOD_RE =
  /(pale_oak|dark_oak|oak|spruce|birch|jungle|acacia|mangrove|cherry|bamboo|crimson|warped)/;
const VARIANT_RE =
  /_(stairs|double_slab|slab|wall|fence|fence_gate|pressure_plate|button)$/;

function strip(id: string): string {
  return id.replace(/^minecraft:/, "");
}

function hashColor(name: string): RGB {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // Muted mid-tone so an unknown never masquerades as water/lava/grass.
  const r = 90 + ((h >>> 0) % 80);
  const g = 90 + ((h >>> 8) % 80);
  const b = 90 + ((h >>> 16) % 80);
  return [r, g, b];
}

function lighten(c: RGB, t: number): RGB {
  return [
    Math.round(c[0] + (255 - c[0]) * t),
    Math.round(c[1] + (255 - c[1]) * t),
    Math.round(c[2] + (255 - c[2]) * t),
  ];
}

function dyeFamily(b: string): RGB | null {
  const m = DYE_RE.exec(b);
  if (!m) return null;
  const dye = m[1]!;
  const rest = m[2]!;
  if (rest.includes("terracotta") && !rest.includes("glazed"))
    return TERRACOTTA[dye] ?? null;
  const base = DYE[dye];
  if (!base) return null;
  if (rest === "wool" || rest === "carpet") return lighten(base, 0.12);
  if (rest === "concrete_powder") return lighten(base, 0.22);
  if (rest.includes("glazed_terracotta")) return lighten(base, 0.1);
  if (
    /concrete|stained_glass|candle|bed|banner|shulker_box|stained_hardened_clay/.test(
      rest
    )
  )
    return base;
  // e.g. red_mushroom, red_sand, blue_ice — not a dye family.
  return null;
}

function woodFamily(b: string): RGB | null {
  const m = WOOD_RE.exec(b);
  if (!m) return null;
  const wood = WOOD[m[1]!];
  if (!wood) return null;
  if (b.includes("leaves") || b.includes("wart_block")) return wood.leaves;
  if (b.startsWith("stripped_")) return lighten(wood.planks, 0.05);
  if (/_(log|wood|stem|hyphae)$/.test(b) || b === `${m[1]}_block`)
    return wood.bark;
  if (
    /planks|stairs|slab|fence|door|trapdoor|button|pressure_plate|sign|shelf/.test(
      b
    )
  )
    return wood.planks;
  if (b.includes("sapling") || b.includes("propagule")) return wood.leaves;
  return null;
}

/** Own entries only: `constructor` and the like are not colors. */
function exactColor(name: string): RGB | undefined {
  return Object.prototype.hasOwnProperty.call(EXACT, name)
    ? EXACT[name]
    : undefined;
}

/** Look up a block's base material after stripping a shape suffix. */
function variantBase(b: string): RGB | null {
  if (!VARIANT_RE.test(b)) return null;
  const base = b.replace(VARIANT_RE, "");
  return (
    exactColor(base) ??
    exactColor(`${base}s`) ??
    exactColor(`${base}_block`) ??
    exactColor(base.replace(/^smooth_/, "")) ??
    null
  );
}

const KEYWORDS: Array<[RegExp, RGB]> = [
  [/water/, EXACT["water"]!],
  [/lava/, EXACT["lava"]!],
  [/glass/, EXACT["glass"]!],
  [/leaves/, [60, 110, 30]],
  [/copper/, EXACT["copper_block"]!],
  [/deepslate/, EXACT["deepslate"]!],
  [/blackstone/, EXACT["blackstone"]!],
  [/_ore$/, EXACT["stone"]!],
  [/sandstone/, EXACT["sandstone"]!],
  [/brick/, EXACT["bricks"]!],
  [/quartz/, EXACT["quartz_block"]!],
  [/stone/, EXACT["stone"]!],
  [/sand/, EXACT["sand"]!],
  [/dirt/, EXACT["dirt"]!],
  [/snow/, EXACT["snow"]!],
  [/ice/, EXACT["ice"]!],
  [/coral/, [200, 80, 120]],
  [/tulip|poppy|rose/, [200, 50, 50]],
  [/dandelion|sunflower/, [240, 210, 40]],
  [/cornflower/, [70, 100, 220]],
  [/allium|lilac|orchid/, [180, 110, 200]],
  [/daisy|bluet|lily_of_the_valley/, [230, 230, 220]],
  [/peony|pink_petals/, [230, 160, 190]],
  [/flower/, [200, 90, 140]],
  [/sapling|bush|roots|sprouts|grass|plant/, [90, 140, 50]],
  [/candle/, [220, 200, 160]],
  [/rail/, EXACT["rail"]!],
];

const colorCache = new Map<string, RGB>();

/** Average-texture color for a block id (namespace optional). */
export function blockColor(id: string): RGB {
  // Rendering-only coverage marker; never a Minecraft block or export value.
  if (id === "mcp:unknown") return [225, 55, 210];
  const cached = colorCache.get(id);
  if (cached) return cached;
  const b = strip(id);
  let c: RGB | null =
    exactColor(b) ?? dyeFamily(b) ?? woodFamily(b) ?? variantBase(b) ?? null;
  if (!c) {
    for (const [re, col] of KEYWORDS) {
      if (re.test(b)) {
        c = col;
        break;
      }
    }
  }
  let out = c ?? hashColor(b);
  // Doors share their planks' texture color; darken them so a doorway
  // still reads in a wall of the same wood.
  if (b.endsWith("door") && !b.endsWith("trapdoor")) {
    out = [
      Math.round(out[0] * 0.62),
      Math.round(out[1] * 0.62),
      Math.round(out[2] * 0.62),
    ];
  }
  colorCache.set(id, out);
  return out;
}

export type BlockShape =
  | "cube"
  | "slab_bottom"
  | "slab_top"
  | "flat"
  | "plant"
  | "post"
  | "none";

const NONE_RE =
  /^(air|cave_air|void_air|light_block(_\d+)?|structure_void|barrier)$/;
const FLAT_RE =
  /carpet|trapdoor|^snow_layer$|rail$|pressure_plate|^waterlily$|^lily_pad$|redstone_wire|pink_petals|^frame$|^glow_frame$|leaf_litter/;
const PLANT_RE =
  /^(short_grass|tallgrass|tall_grass|fern|large_fern|deadbush|dead_bush|seagrass|kelp|vine|reeds|sugar_cane|wheat|carrots|potatoes|beetroot|sweet_berry_bush|brown_mushroom|red_mushroom|cobweb|web|fire|soul_fire|lever|tripwire|tripwire_hook|ladder|bamboo|hanging_roots|glow_lichen|sculk_vein|pointed_dripstone|spore_blossom|nether_sprouts|crimson_roots|warped_roots|twisting_vines|weeping_vines|cave_vines.*|flower_pot|small_dripleaf_block|big_dripleaf)$|torch|flower|sapling|propagule|tulip|poppy|dandelion|orchid|allium|bluet|daisy|cornflower|lily_of_the_valley|lilac|rose_bush|peony|sunflower|candle|button|coral_fan|coral$|sign$|banner|^(soul_)?lantern$|_head$|^skull$/;
const POST_RE = /fence$|_wall$|^cobblestone_wall$|chain$|end_rod|lightning_rod/;

/** Coarse render shape. States refine slabs (top vs bottom half). */
export function blockShape(id: string, states?: States): BlockShape {
  const b = strip(id);
  if (NONE_RE.test(b)) return "none";
  if (b.includes("slab") && !b.includes("double")) {
    const half = states?.["minecraft:vertical_half"];
    const topBit = states?.["top_slot_bit"];
    return half === "top" || topBit === true ? "slab_top" : "slab_bottom";
  }
  if (FLAT_RE.test(b)) return "flat";
  if (PLANT_RE.test(b)) return "plant";
  if (POST_RE.test(b) && !b.includes("fence_gate")) return "post";
  return "cube";
}

/** See-through blocks: neighbours behind them stay visible. */
export function isTranslucent(id: string): boolean {
  const b = strip(id);
  return (
    (b.includes("glass") && b !== "tinted_glass") ||
    b === "ice" ||
    b === "water" ||
    b === "flowing_water" ||
    b === "iron_bars" ||
    b === "slime" ||
    b === "honey_block"
  );
}

export function isWater(id: string): boolean {
  const b = strip(id);
  return b === "water" || b === "flowing_water";
}

const DIRT_SIDED =
  /^(grass_block|mycelium|podzol|grass_path|dirt_path|farmland)$/;

/** Side color of a single block: grass-type blocks have dirt flanks. */
export function blockSideColor(id: string): RGB {
  return DIRT_SIDED.test(strip(id)) ? EXACT["dirt"]! : blockColor(id);
}

/**
 * Side color for a terrain column whose top is `id` — grass/snow/plant
 * capped columns show dirt on their flanks rather than a solid pillar.
 */
export function terrainSideColor(id: string): RGB {
  const b = strip(id);
  if (DIRT_SIDED.test(b) || b === "snow_layer" || b === "snow")
    return EXACT["dirt"]!;
  const s = blockShape(b);
  if (s === "plant" || s === "flat") return EXACT["dirt"]!;
  return blockColor(b);
}
