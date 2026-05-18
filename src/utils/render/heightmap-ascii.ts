/**
 * Textual rendering of a `scan heightmap` grid.
 *
 * The heightmap tool already fetches the surface-Y + surface-block of every
 * column in a box. That data is spatially rich but, as raw JSON, Claude has
 * to mentally rasterize it to judge shape, symmetry, or "where is the build".
 *
 * This layer turns the same data into two compact, anchored ASCII views:
 *
 *  - a RELIEF map  — one glyph/column on a low→high shading ramp, so the
 *    terrain's shape (hills, cliffs, flat pads, the roofline of a build)
 *    is readable at a glance.
 *  - a MATERIAL map — one letter/column keyed to a legend (water, grass,
 *    stone, wood, leaves, sand, built/other), so natural ground reads
 *    differently from a man-made structure.
 *
 * Both are oriented North-up (−Z top, +Z bottom, +X right) and labelled
 * with corner coordinates so a glyph maps back to a real (x,z).
 *
 * Pure formatting — no game-side calls, no world reads.
 */

export interface HeightmapColumn {
  x: number;
  z: number;
  y: number | null;
  blockName: string | null;
}

export interface HeightmapRenderInput {
  bounds: { x: number; z: number; x2: number; z2: number };
  columns: HeightmapColumn[];
  /** Optional player position to mark with `@` on both maps. */
  player?: { x: number; z: number };
  /** Hard cap on rendered grid edge; larger grids are block-downsampled. */
  maxEdge?: number;
}

export interface HeightmapRenderOutput {
  relief: string;
  material: string;
  legend: string;
  /** y range actually present (nulls excluded), for the caller's summary. */
  yRange: { min: number; max: number } | null;
}

/** Low→high relief ramp. Space = lowest, `@` = highest. */
const RELIEF_RAMP = " .:-=+*#%@";

/** Surface-block → material class. First substring match wins. */
const MATERIAL_RULES: Array<{ glyph: string; label: string; match: string[] }> =
  [
    { glyph: "~", label: "water", match: ["water"] },
    { glyph: "x", label: "lava", match: ["lava"] },
    {
      glyph: ".",
      label: "grass/dirt",
      match: ["grass", "dirt", "podzol", "mycelium", "moss"],
    },
    { glyph: ",", label: "sand/gravel", match: ["sand", "gravel", "clay"] },
    { glyph: "v", label: "foliage", match: ["leaves", "log", "wood", "vine"] },
    { glyph: "s", label: "snow/ice", match: ["snow", "ice"] },
    {
      glyph: "^",
      label: "stone/ore",
      match: ["stone", "ore", "deepslate", "granite", "diorite", "andesite"],
    },
    {
      glyph: "#",
      label: "built (planks/brick/concrete/etc.)",
      match: [
        "planks",
        "brick",
        "concrete",
        "glass",
        "wool",
        "terracotta",
        "slab",
        "stairs",
        "fence",
        "door",
        "iron",
        "copper",
        "quartz",
        "prismarine",
        "polished",
        "cut_",
        "smooth_",
        "tiles",
      ],
    },
  ];

function classify(block: string | null): { glyph: string; label: string } {
  if (!block) return { glyph: " ", label: "unknown/air" };
  const b = block.replace(/^minecraft:/, "");
  for (const rule of MATERIAL_RULES) {
    if (rule.match.some((m) => b.includes(m))) {
      return { glyph: rule.glyph, label: rule.label };
    }
  }
  return { glyph: "?", label: "other" };
}

/** Compose an axis-labelled grid block with a title and corner coords. */
function frame(
  title: string,
  rows: string[],
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number
): string {
  const head = `${title}  (N↑)  NW=(x${minX},z${minZ})  SE=(x${maxX},z${maxZ})  +X→E  +Z→S`;
  return `${head}\n` + rows.join("\n");
}

export function renderHeightmap(
  input: HeightmapRenderInput
): HeightmapRenderOutput {
  const { bounds, columns } = input;
  const minX = Math.min(bounds.x, bounds.x2);
  const maxX = Math.max(bounds.x, bounds.x2);
  const minZ = Math.min(bounds.z, bounds.z2);
  const maxZ = Math.max(bounds.z, bounds.z2);

  const grid = new Map<string, HeightmapColumn>();
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const c of columns) {
    grid.set(`${c.x},${c.z}`, c);
    if (c.y !== null) {
      if (c.y < yMin) yMin = c.y;
      if (c.y > yMax) yMax = c.y;
    }
  }
  const hasY = yMin !== Infinity;
  const span = hasY ? Math.max(1, yMax - yMin) : 1;

  // Downsample so the rendered grid never exceeds maxEdge on either axis.
  const maxEdge = input.maxEdge ?? 64;
  const wCols = maxX - minX + 1;
  const hCols = maxZ - minZ + 1;
  const step = Math.max(
    1,
    Math.ceil(Math.max(wCols, hCols) / maxEdge)
  );

  const reliefRows: string[] = [];
  const materialRows: string[] = [];
  const usedMaterials = new Map<string, string>();

  for (let z = minZ; z <= maxZ; z += step) {
    let reliefRow = "";
    let materialRow = "";
    for (let x = minX; x <= maxX; x += step) {
      // Block-downsample: take the highest column in the step×step cell so
      // a thin tall structure survives decimation instead of vanishing.
      let best: HeightmapColumn | undefined;
      for (let dz = 0; dz < step && z + dz <= maxZ; dz++) {
        for (let dx = 0; dx < step && x + dx <= maxX; dx++) {
          const c = grid.get(`${x + dx},${z + dz}`);
          if (!c) continue;
          if (!best || (c.y ?? -Infinity) > (best.y ?? -Infinity)) best = c;
        }
      }

      const isPlayer =
        input.player !== undefined &&
        Math.abs(input.player.x - x) < step &&
        Math.abs(input.player.z - z) < step;

      if (isPlayer) {
        reliefRow += "@";
        materialRow += "@";
        continue;
      }
      if (!best || best.y === null) {
        reliefRow += " ";
        materialRow += " ";
        continue;
      }
      const t = hasY ? (best.y - yMin) / span : 0;
      const ri = Math.min(
        RELIEF_RAMP.length - 1,
        Math.round(t * (RELIEF_RAMP.length - 1))
      );
      reliefRow += RELIEF_RAMP[ri];
      const m = classify(best.blockName);
      materialRow += m.glyph;
      if (m.glyph !== " ") usedMaterials.set(m.glyph, m.label);
    }
    reliefRows.push(reliefRow);
    materialRows.push(materialRow);
  }

  const legendParts = [...usedMaterials.entries()].map(
    ([g, l]) => `${g}=${l}`
  );
  const reliefScale = hasY
    ? `relief ramp "${RELIEF_RAMP.trim()}"  low=y${yMin}  high=y${yMax}`
    : "no surface found";
  const sampleNote =
    step > 1 ? `  (downsampled ${step}× — 1 glyph ≈ ${step}×${step} blocks)` : "";

  return {
    relief:
      frame("RELIEF", reliefRows, minX, minZ, maxX, maxZ) +
      `\n${reliefScale}${sampleNote}`,
    material:
      frame("MATERIAL", materialRows, minX, minZ, maxX, maxZ) +
      `\nlegend: ${legendParts.join("  ")}  @=player  (blank)=no data`,
    legend: legendParts.join("  "),
    yRange: hasY ? { min: yMin, max: yMax } : null,
  };
}

/**
 * Oblique 3D projection of the same heightmap grid.
 *
 * Each column is drawn as a vertical bar whose cap height tracks surface-Y.
 * Rows are sheared right + dropped down with depth (camera looking N from
 * the SE), and columns are painted far→near so nearer terrain occludes
 * what's behind it — giving a real 3D landform silhouette from the cheap
 * surface-only data. Still surface-only: it shows shape, not interiors.
 */
export function renderHeightmapIso(input: HeightmapRenderInput): {
  view: string;
  yRange: { min: number; max: number } | null;
} {
  const { bounds, columns } = input;
  const minX = Math.min(bounds.x, bounds.x2);
  const maxX = Math.max(bounds.x, bounds.x2);
  const minZ = Math.min(bounds.z, bounds.z2);
  const maxZ = Math.max(bounds.z, bounds.z2);

  const grid = new Map<string, HeightmapColumn>();
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const c of columns) {
    grid.set(`${c.x},${c.z}`, c);
    if (c.y !== null) {
      if (c.y < yMin) yMin = c.y;
      if (c.y > yMax) yMax = c.y;
    }
  }
  const hasY = yMin !== Infinity;
  const span = hasY ? Math.max(1, yMax - yMin) : 1;

  const maxEdge = input.maxEdge ?? 48;
  const wCols = maxX - minX + 1;
  const hCols = maxZ - minZ + 1;
  const step = Math.max(1, Math.ceil(Math.max(wCols, hCols) / maxEdge));

  const xs: number[] = [];
  for (let x = minX; x <= maxX; x += step) xs.push(x);
  const zs: number[] = [];
  for (let z = minZ; z <= maxZ; z += step) zs.push(z);

  const SHEAR = 1; // screen cols shifted right per depth row
  const DEPTH_DROP = 1; // screen rows dropped per depth row
  const MAX_H = 14; // tallest cap lift, in screen rows

  const totalCols = xs.length + (zs.length - 1) * SHEAR;
  const totalRows = MAX_H + (zs.length - 1) * DEPTH_DROP + 1;
  const buf: string[][] = Array.from({ length: totalRows }, () =>
    Array(totalCols).fill(" ")
  );

  const put = (r: number, c: number, ch: string) => {
    if (r >= 0 && r < totalRows && c >= 0 && c < totalCols) buf[r]![c] = ch;
  };

  // Far→near: later (nearer) bars overwrite, producing occlusion.
  for (let zi = 0; zi < zs.length; zi++) {
    const z = zs[zi]!;
    for (let xi = 0; xi < xs.length; xi++) {
      const x = xs[xi]!;
      let best: HeightmapColumn | undefined;
      for (let dz = 0; dz < step && z + dz <= maxZ; dz++) {
        for (let dx = 0; dx < step && x + dx <= maxX; dx++) {
          const cc = grid.get(`${x + dx},${z + dz}`);
          if (!cc) continue;
          if (!best || (cc.y ?? -Infinity) > (best.y ?? -Infinity)) best = cc;
        }
      }
      if (!best || best.y === null) continue;

      const norm = hasY ? (best.y - yMin) / span : 0;
      const hRows = Math.round(norm * MAX_H);
      const screenCol = xi + zi * SHEAR;
      const baseRow = MAX_H + zi * DEPTH_DROP;
      const topRow = baseRow - hRows;

      const ri = Math.min(
        RELIEF_RAMP.length - 1,
        Math.round(norm * (RELIEF_RAMP.length - 1))
      );
      const isPlayer =
        input.player !== undefined &&
        Math.abs(input.player.x - x) < step &&
        Math.abs(input.player.z - z) < step;

      for (let r = topRow + 1; r <= baseRow; r++) put(r, screenCol, ":");
      put(topRow, screenCol, isPlayer ? "&" : RELIEF_RAMP[ri] || ".");
    }
  }

  const rows = buf.map((r) => r.join("").replace(/\s+$/, ""));
  const head = `ISO 3D  camera looking N from SE  +X→right  far=N(top)  near=S(bottom)`;
  const scale = hasY
    ? `cap ramp "${RELIEF_RAMP.trim()}" low=y${yMin} high=y${yMax}  ":"=column face  &=player`
    : "no surface found";
  const note =
    step > 1 ? `  (downsampled ${step}× — 1 bar ≈ ${step}×${step} blocks)` : "";

  return {
    view: `${head}\n${rows.join("\n")}\n${scale}${note}`,
    yRange: hasY ? { min: yMin, max: yMax } : null,
  };
}
