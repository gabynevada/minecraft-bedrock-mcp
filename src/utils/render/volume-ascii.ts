/**
 * Volumetric rendering of a `scan probe` box — for understanding the 3D
 * shape of an enclosed structure from *inside* it.
 *
 * Heightmap/iso are surface-only: standing in a house they see the roof.
 * This works on full voxel data (`probe` cells: block + states; cells
 * absent from the box are air) and produces what an architect reads:
 *
 *  - per-Y FLOOR PLANS (top-down slice of every level), so walls, room
 *    air, window glass and doors are readable level by level.
 *  - a vertical CROSS-SECTION (one plane cut, chosen through the most
 *    feature-rich plane or the player), so wall height, roof pitch and
 *    window/door height read at a glance.
 *  - a 3D flood-fill that separates ENCLOSED air (rooms) from OPEN air
 *    (outside), so "empty space" means *interior volume*, not sky.
 *  - a feature SUMMARY: counts, interior volume, which walls the windows
 *    are on, and unglazed shell openings (doorways/gaps) — all attributed
 *    relative to the *structure's* bounding box, not the probe box.
 *
 * The probe box must extend ≥1 block past the structure on every side so
 * exterior air touches the box boundary — that's what makes the
 * enclosed-vs-open classification correct. Output is auto-cropped back to
 * the structure (+1) so the empty margin doesn't dominate.
 */

import { SCAN_LIMITS } from "../constants/scan-limits.js";

export interface VoxelCell {
  x: number;
  y: number;
  z: number;
  block: string;
  states?: Record<string, string | number | boolean>;
}

export interface VolumeRenderInput {
  origin: { x: number; y: number; z: number };
  /** [sx, sy, sz] box size in blocks. */
  size: [number, number, number];
  /** Known non-air cells. Absence means air only outside the unknown mask. */
  cells: VoxelCell[];
  unknown?: Array<{ x: number; y: number; z: number }>;
  /** Optional player position, marked `&` and used to pick the section. */
  player?: { x: number; y: number; z: number };
  /** Hard cap on rendered plan edge; larger structures downsample. */
  maxEdge?: number;
  /**
   * Block-size each grid cell represents (coarse probe). 1 = full res.
   * When >1 the input grid is at 1-cell-per-`scale`-blocks; all world
   * coordinates reported back are multiplied out by this.
   */
  scale?: number;
  /** Compute heuristic room/opening analysis (default true for direct callers). */
  includeAnalysis?: boolean;
  /** Emit an ASCII cross-section (default true for direct callers). */
  includeSection?: boolean;
  /** Emit the full per-Y floor plans. When false, plans is "". */
  includePlans?: boolean;
}

type Class =
  | "unknown"
  | "open"
  | "room"
  | "solid"
  | "glass"
  | "door"
  | "panel"
  | "light"
  | "ground"
  | "other";

const GLYPH: Record<Class, string> = {
  unknown: "!",
  open: " ",
  room: "·",
  solid: "#",
  glass: "G",
  door: "D",
  panel: "=",
  light: "*",
  ground: ":",
  other: "?",
};

const LEGEND =
  "#=wall/solid  ·=room(enclosed air)  (blank)=open air  G=glass/window  " +
  "D=door  ==panel(slab/stair/trapdoor)  *=light  :=ground  ?=other  !=unread  &=player";

/** Classes that count as "the structure" for bounding-box purposes. */
const STRUCTURAL = new Set<Class>(["solid", "glass", "door", "panel", "light"]);

function classifyBlock(block: string): Exclude<Class, "open" | "room"> {
  const b = block.replace(/^minecraft:/, "");
  // Specific fixtures first.
  if (b.includes("glass")) return "glass";
  if (b.includes("door") || b.includes("fence_gate")) return "door";
  if (b.includes("trapdoor") || b.includes("slab") || b.includes("stairs"))
    return "panel";
  if (
    /torch|lantern|glowstone|sea_lantern|lamp|candle|campfire|shroomlight|froglight/.test(
      b
    )
  )
    return "light";
  // Built/processed materials BEFORE natural — "stone_bricks",
  // "smooth_stone", "cobblestone" are construction, not terrain.
  if (
    /plank|log|stripped|stem|brick|concrete|wool|terracotta|quartz|copper|iron_block|prismarine|purpur|polished|chiseled|cut_|smooth_|tile|cobble|nylium|blackstone|deepslate_|basalt|sandstone|planks|fence|wall$|pillar|glazed/.test(
      b
    )
  )
    return "solid";
  // Natural terrain (anchored / exact tokens so "stone_bricks" can't hit).
  if (
    /^(stone|cobblestone|grass_block|dirt|podzol|mycelium|moss_block|coarse_dirt|rooted_dirt|sand|red_sand|gravel|clay|water|flowing_water|lava|granite|diorite|andesite|tuff|calcite|bedrock|mud|deepslate|netherrack|end_stone|snow|snow_layer|ice|packed_ice|blue_ice|grass_path|dirt_path)$/.test(
      b
    )
  )
    return "ground";
  return "other";
}

interface BBox {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
}

export interface OpeningInfo {
  face: string;
  kind: "window" | "door" | "hole";
  size: string;
  box: {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
  };
}

export interface VolumeRenderOutput {
  plans: string;
  section: string;
  summary: string;
  /** Bounds warning and executable recovery advice, independent of analysis. */
  boundsWarning: string;
  /** Structure bbox in world coords (null if nothing structural found). */
  bbox: BBox | null;
  /** Every detected opening with its world-coord box (A). */
  openings: OpeningInfo[];
  /** Faces where the build ran off the probe box (B). */
  clipped: string[];
  /** Bounded follow-up scan that expands the visible extent, if possible. */
  nextScan: {
    x: number;
    y: number;
    z: number;
    radius: number;
    up: number;
    down: number;
    coarse?: number;
  } | null;
  /** True when extent is padded/provisional from a coarse probe (C). */
  extentProvisional: boolean;
}

export function renderVolume(input: VolumeRenderInput): VolumeRenderOutput {
  const { origin, size } = input;
  // Incomplete observations cannot establish rooms, openings or their absence.
  const includeAnalysis =
    input.includeAnalysis !== false && !input.unknown?.length;
  const includeSection = input.includeSection !== false;
  const [sx, sy, sz] = size;
  const idx = (xi: number, yi: number, zi: number) => xi + sx * (zi + sz * yi);
  // World-coord helpers (scale-aware: 1 grid cell = SC blocks).
  const SC = Math.max(1, Math.round(input.scale ?? 1));
  const wx = (i: number) => origin.x + i * SC;
  const wy = (i: number) => origin.y + i * SC;
  const wz = (i: number) => origin.z + i * SC;

  const cls = Array.from({ length: sx * sy * sz }, (): Class => "open");
  for (const c of input.cells) {
    const xi = Math.round((c.x - origin.x) / SC);
    const yi = Math.round((c.y - origin.y) / SC);
    const zi = Math.round((c.z - origin.z) / SC);
    if (xi < 0 || yi < 0 || zi < 0 || xi >= sx || yi >= sy || zi >= sz)
      continue;
    cls[idx(xi, yi, zi)] = classifyBlock(c.block);
  }
  for (const c of input.unknown ?? []) {
    const xi = Math.round((c.x - origin.x) / SC);
    const yi = Math.round((c.y - origin.y) / SC);
    const zi = Math.round((c.z - origin.z) / SC);
    if (xi >= 0 && yi >= 0 && zi >= 0 && xi < sx && yi < sy && zi < sz)
      cls[idx(xi, yi, zi)] = "unknown";
  }

  // Track each level independently so an overhanging roof does not move
  // the wall planes at window/door height.
  const layers: Array<BBox | undefined> = [];
  // ---- Structure bounding box (structural cells only). ----
  let bb: BBox | null = null;
  for (let yi = 0; yi < sy; yi++)
    for (let zi = 0; zi < sz; zi++)
      for (let xi = 0; xi < sx; xi++) {
        if (!STRUCTURAL.has(cls[idx(xi, yi, zi)] ?? "open")) continue;
        const layer = layers[yi];
        if (!layer)
          layers[yi] = { x0: xi, y0: yi, z0: zi, x1: xi, y1: yi, z1: zi };
        else {
          layer.x0 = Math.min(layer.x0, xi);
          layer.x1 = Math.max(layer.x1, xi);
          layer.z0 = Math.min(layer.z0, zi);
          layer.z1 = Math.max(layer.z1, zi);
        }
        if (!bb) bb = { x0: xi, y0: yi, z0: zi, x1: xi, y1: yi, z1: zi };
        else {
          bb.x0 = Math.min(bb.x0, xi);
          bb.y0 = Math.min(bb.y0, yi);
          bb.z0 = Math.min(bb.z0, zi);
          bb.x1 = Math.max(bb.x1, xi);
          bb.y1 = Math.max(bb.y1, yi);
          bb.z1 = Math.max(bb.z1, zi);
        }
      }

  // ---- Room = air strictly inside the structure bbox. ----
  // Bbox-interior (not flood-fill) so a single unglazed hole can't "leak"
  // and reclassify a whole storey as outside. Air outside bbox = open.
  let roomCount = 0;
  if (bb && includeAnalysis) {
    for (let yi = bb.y0 + 1; yi < bb.y1; yi++)
      for (let zi = bb.z0 + 1; zi < bb.z1; zi++)
        for (let xi = bb.x0 + 1; xi < bb.x1; xi++) {
          const i = idx(xi, yi, zi);
          if (cls[i] === "open") {
            cls[i] = "room";
            roomCount++;
          }
        }
  }

  // ---- Clip detection: which structure faces hit the probe-box edge. ----
  // A bbox face flush with the probe boundary means the build continues
  // past the scan — openings on that face are box-clipping, not real.
  const clipped = new Set<string>();
  if (bb) {
    if (bb.x0 === 0) clipped.add("W");
    if (bb.x1 === sx - 1) clipped.add("E");
    if (bb.z0 === 0) clipped.add("N");
    if (bb.z1 === sz - 1) clipped.add("S");
    if (bb.y1 === sy - 1) clipped.add("roof");
    if (bb.y0 === 0) clipped.add("floor");
  }

  const pl = input.player;
  const plc = pl
    ? {
        x: Math.round((pl.x - origin.x) / SC),
        y: Math.round((pl.y - origin.y) / SC),
        z: Math.round((pl.z - origin.z) / SC),
      }
    : null;
  const isPlayer = (xi: number, yi: number, zi: number) =>
    !!plc && plc.x === xi && plc.y === yi && plc.z === zi;
  const glyphAt = (xi: number, yi: number, zi: number) =>
    isPlayer(xi, yi, zi) ? "&" : GLYPH[cls[idx(xi, yi, zi)] ?? "open"];

  // Factual views retain the requested bounds, including unknown cells beyond
  // a known object's extent. Only optional architectural analysis crops.
  const crop = includeAnalysis ? bb : null;
  const cx0 = crop ? Math.max(0, crop.x0 - 1) : 0;
  const cx1 = crop ? Math.min(sx - 1, crop.x1 + 1) : sx - 1;
  const cy0 = crop ? Math.max(0, crop.y0 - 1) : 0;
  const cy1 = crop ? Math.min(sy - 1, crop.y1 + 1) : sy - 1;
  const cz0 = crop ? Math.max(0, crop.z0 - 1) : 0;
  const cz1 = crop ? Math.min(sz - 1, crop.z1 + 1) : sz - 1;

  const cropW = cx1 - cx0 + 1;
  const cropD = cz1 - cz0 + 1;
  const step = Math.max(
    1,
    Math.ceil(Math.max(cropW, cropD) / (input.maxEdge ?? 64))
  );
  const sampled = (xi: number, yi: number, zi: number) => {
    // Highest-priority glyph in the step×step cell so a thin wall/window
    // survives decimation (priority: player>door>glass>solid>panel>...).
    const order: Record<string, number> = {
      "!": 10,
      "&": 9,
      D: 8,
      G: 7,
      "#": 6,
      "=": 5,
      "*": 4,
      "?": 3,
      ":": 2,
      "·": 1,
      " ": 0,
    };
    let bestCh = " ";
    for (let dz = 0; dz < step && zi + dz <= cz1; dz++)
      for (let dx = 0; dx < step && xi + dx <= cx1; dx++) {
        const g = glyphAt(xi + dx, yi, zi + dz);
        if ((order[g] ?? 0) > (order[bestCh] ?? 0)) bestCh = g;
      }
    return bestCh;
  };

  // ---- FLOOR PLANS: one grid per Y, cropped + sampled. ----
  // Consecutive identical levels are RLE-collapsed so a tall building
  // doesn't emit a dozen byte-identical storeys.
  const levels: Array<{ yi: number; body: string }> = [];
  for (let yi = cy0; input.includePlans && yi <= cy1; yi++) {
    const rows: string[] = [];
    let interesting = false; // has structure or room — not just ground/open
    for (let zi = cz0; zi <= cz1; zi += step) {
      let row = "";
      for (let xi = cx0; xi <= cx1; xi += step) {
        const g = sampled(xi, yi, zi);
        if (g !== " " && g !== ":") interesting = true;
        row += g;
      }
      rows.push(row);
    }
    if (!interesting) continue;
    levels.push({ yi, body: rows.join("\n") });
  }
  const planBlocks: string[] = [];
  for (let i = 0; i < levels.length;) {
    const cur = levels[i]!;
    let j = i;
    while (j + 1 < levels.length && levels[j + 1]!.body === cur.body) j++;
    const label =
      j > i
        ? `y=${wy(cur.yi)}..${wy(levels[j]!.yi)} (×${j - i + 1} identical)`
        : `y=${wy(cur.yi)}`;
    planBlocks.push(`${label}\n${cur.body}`);
    i = j + 1;
  }

  // ---- CROSS-SECTION: through the player's Z if known, else the plane
  // richest in structure/openings (tie-break toward the crop centre). ----
  let section = "";
  if (includeSection) {
    let zCut: number;
    if (plc && plc.z >= cz0 && plc.z <= cz1) {
      zCut = plc.z;
    } else {
      const mid = (cz0 + cz1) / 2;
      let bestScore = -Infinity;
      zCut = Math.floor(mid);
      for (let zi = cz0; zi <= cz1; zi++) {
        let score = 0;
        for (let yi = cy0; yi <= cy1; yi++)
          for (let xi = cx0; xi <= cx1; xi++) {
            const c = cls[idx(xi, yi, zi)];
            if (c === "door") score += 6;
            else if (c === "glass") score += 4;
            else if (c === "solid" || c === "panel") score += 2;
            else if (c === "room") score += 1;
          }
        score -= Math.abs(zi - mid) * 0.01; // tie-break: prefer central
        if (score > bestScore) {
          bestScore = score;
          zCut = zi;
        }
      }
    }
    const secRows: string[] = [];
    for (let yi = cy1; yi >= cy0; yi--) {
      let row = "";
      for (let xi = cx0; xi <= cx1; xi += step) row += sampled(xi, yi, zCut);
      secRows.push(`y${String(wy(yi)).padStart(5)} ${row}`);
    }
    section =
      `CROSS-SECTION at z=${wz(zCut)}  (Y↑, +X→E)\n` + secRows.join("\n");
  }

  // ---- Bulk counts. ----
  let solid = 0,
    glass = 0,
    door = 0,
    light = 0;
  for (let i = 0; includeAnalysis && i < cls.length; i++) {
    const c = cls[i];
    if (c === "solid" || c === "panel") solid++;
    else if (c === "door") door++;
    else if (c === "light") light++;
    else if (c === "glass") glass++;
  }

  // ---- Openings: connected components per shell face. ----
  // Wall planes follow each level’s extent, independently of roof eaves.
  // A face cell is a "passage"
  // if it's not opaque structure AND its inward neighbour is a room (so it
  // actually serves the interior). 4-connected components in the plane =
  // discrete openings, classified window(glass) / door / hole(air gap).
  type Opening = {
    face: string;
    kind: "window" | "door" | "hole";
    cells: number;
    /** Inclusive world-coord bounding box of the opening. */
    box: {
      x0: number;
      y0: number;
      z0: number;
      x1: number;
      y1: number;
      z1: number;
    };
    size: string;
  };
  const openings: Opening[] = [];
  const at = (xi: number, yi: number, zi: number): Class | null =>
    xi >= 0 && yi >= 0 && zi >= 0 && xi < sx && yi < sy && zi < sz
      ? (cls[idx(xi, yi, zi)] ?? null)
      : null;
  if (bb && includeAnalysis) {
    const faces: Array<{
      name: string;
      fix: "x" | "y" | "z";
      p: number;
      inw: [number, number, number];
    }> = [
      { name: "W", fix: "x", p: bb.x0, inw: [1, 0, 0] },
      { name: "E", fix: "x", p: bb.x1, inw: [-1, 0, 0] },
      { name: "N", fix: "z", p: bb.z0, inw: [0, 0, 1] },
      { name: "S", fix: "z", p: bb.z1, inw: [0, 0, -1] },
      { name: "roof", fix: "y", p: bb.y1, inw: [0, -1, 0] },
      { name: "floor", fix: "y", p: bb.y0, inw: [0, 1, 0] },
    ];
    for (const f of faces) {
      // Skip clipped faces: a build that runs off the probe box has no
      // determinable shell there, so any "openings" would be box-edge
      // artefacts, not real windows/doors/holes.
      if (clipped.has(f.name)) continue;
      // (a,b) span the two free axes of this face plane.
      const aRange: [number, number] =
        f.fix === "x" ? [bb.y0, bb.y1] : [bb.x0, bb.x1];
      const bRange: [number, number] =
        f.fix === "y"
          ? [bb.z0, bb.z1]
          : f.fix === "x"
            ? [bb.z0, bb.z1]
            : [bb.y0, bb.y1];
      const cellAt = (a: number, b: number): [number, number, number] => {
        if (f.fix === "y") return [a, f.p, b];
        const layer = layers[f.fix === "x" ? a : b];
        const p = layer
          ? f.name === "W"
            ? layer.x0
            : f.name === "E"
              ? layer.x1
              : f.name === "N"
                ? layer.z0
                : layer.z1
          : f.p;
        return f.fix === "x" ? [p, a, b] : [a, b, p];
      };
      const isPassage = (a: number, b: number): boolean => {
        const [xi, yi, zi] = cellAt(a, b);
        const layer = layers[yi];
        if (
          f.fix !== "y" &&
          (!layer ||
            xi < layer.x0 ||
            xi > layer.x1 ||
            zi < layer.z0 ||
            zi > layer.z1)
        )
          return false;
        const c = at(xi, yi, zi);
        if (c !== "open" && c !== "room" && c !== "glass" && c !== "door")
          return false;
        const inn = at(xi + f.inw[0], yi + f.inw[1], zi + f.inw[2]);
        return inn === "room" || c === "glass" || c === "door";
      };
      const seen = new Set<string>();
      for (let a = aRange[0]; a <= aRange[1]; a++)
        for (let b = bRange[0]; b <= bRange[1]; b++) {
          if (seen.has(`${a},${b}`) || !isPassage(a, b)) continue;
          let n = 0;
          let hasGlass = false;
          let hasDoor = false;
          let mnX = Infinity,
            mnY = Infinity,
            mnZ = Infinity,
            mxX = -Infinity,
            mxY = -Infinity,
            mxZ = -Infinity;
          const st: Array<[number, number]> = [[a, b]];
          while (st.length) {
            const cur = st.pop();
            if (!cur) break;
            const [ca, cb] = cur;
            const key = `${ca},${cb}`;
            if (seen.has(key)) continue;
            if (
              ca < aRange[0] ||
              ca > aRange[1] ||
              cb < bRange[0] ||
              cb > bRange[1] ||
              !isPassage(ca, cb)
            )
              continue;
            seen.add(key);
            n++;
            const [xi, yi, zi] = cellAt(ca, cb);
            mnX = Math.min(mnX, xi);
            mnY = Math.min(mnY, yi);
            mnZ = Math.min(mnZ, zi);
            mxX = Math.max(mxX, xi);
            mxY = Math.max(mxY, yi);
            mxZ = Math.max(mxZ, zi);
            const cc = at(xi, yi, zi);
            if (cc === "glass") hasGlass = true;
            if (cc === "door") hasDoor = true;
            st.push([ca + 1, cb], [ca - 1, cb], [ca, cb + 1], [ca, cb - 1]);
          }
          if (n > 0) {
            const box = {
              x0: wx(mnX),
              y0: wy(mnY),
              z0: wz(mnZ),
              x1: wx(mxX),
              y1: wy(mxY),
              z1: wz(mxZ),
            };
            const w = box.x1 - box.x0 + 1;
            const h = box.y1 - box.y0 + 1;
            const d = box.z1 - box.z0 + 1;
            openings.push({
              face: f.name,
              kind: hasGlass ? "window" : hasDoor ? "door" : "hole",
              cells: n,
              box,
              size: `${w}×${h}×${d}`,
            });
          }
        }
    }
  }
  const tally = (kind: Opening["kind"]) => {
    const byFace = new Map<string, number>();
    for (const o of openings)
      if (o.kind === kind) byFace.set(o.face, (byFace.get(o.face) ?? 0) + 1);
    return [...byFace.entries()].map(([fc, c]) => `${c}×${fc}`).join(" ");
  };
  const windows = tally("window");
  const doors = tally("door");
  const holes = tally("hole");

  // ---- C: never-underestimate coarse extent. A strided probe can miss a
  // 1-block wall between samples, so a coarse bbox is padded outward by one
  // cell (= SC blocks) per side and flagged provisional. ----
  const extentProvisional = SC > 1 && !!bb;
  let rb = bb;
  if (bb && extentProvisional) {
    rb = {
      x0: Math.max(0, bb.x0 - 1),
      y0: Math.max(0, bb.y0 - 1),
      z0: Math.max(0, bb.z0 - 1),
      x1: Math.min(sx - 1, bb.x1 + 1),
      y1: Math.min(sy - 1, bb.y1 + 1),
      z1: Math.min(sz - 1, bb.z1 + 1),
    };
  }
  const bboxWorld = rb
    ? {
        x0: wx(rb.x0),
        y0: wy(rb.y0),
        z0: wz(rb.z0),
        x1: wx(rb.x1),
        y1: wy(rb.y1),
        z1: wz(rb.z1),
      }
    : null;
  const bw = bboxWorld
    ? `${bboxWorld.x1 - bboxWorld.x0 + 1}×${bboxWorld.y1 - bboxWorld.y0 + 1}×` +
      `${bboxWorld.z1 - bboxWorld.z0 + 1} @ (${bboxWorld.x0},${bboxWorld.y0},` +
      `${bboxWorld.z0})${extentProvisional ? " ±provisional" : ""}`
    : "none found";

  const notes: string[] = [];
  if (SC > 1) notes.push(`coarse: 1 glyph ≈ ${SC}³ blocks`);
  else if (step > 1)
    notes.push(`render downsampled ${step}× — 1 glyph ≈ ${step}×${step}`);

  // Give executable recovery advice: stay within world/schema limits and
  // include a coarse stride whenever the expanded box needs it.
  const clipList = [...clipped].join(",");
  let nextScan: VolumeRenderOutput["nextScan"] = null;
  let clipLine = "";
  let boundsWarning = "";
  if (clipped.size && bboxWorld) {
    const pX0 = wx(0),
      pX1 = wx(sx - 1);
    const pY0 = wy(0),
      pY1 = wy(sy - 1);
    const pZ0 = wz(0),
      pZ1 = wz(sz - 1);
    const grow = (s: number) => Math.ceil(s * 0.75) + 4;
    // Share available room between clipped sides. Never shrink the old box
    // to make a suggestion fit: that merely hides a different clipped face.
    const expand = (
      lo: number,
      hi: number,
      low: boolean,
      high: boolean,
      maxSpan: number
    ): [number, number] => {
      const span = hi - lo + 1;
      const allowance = Math.max(0, maxSpan - span);
      const sides = Number(low) + Number(high);
      const amount = Math.min(grow(span), Math.floor(allowance / (sides || 1)));
      return [lo - (low ? amount : 0), hi + (high ? amount : 0)];
    };
    const [nx0, nx1] = expand(pX0, pX1, clipped.has("W"), clipped.has("E"), 49);
    const [nz0, nz1] = expand(pZ0, pZ1, clipped.has("N"), clipped.has("S"), 49);
    const [rawY0, rawY1] = expand(
      pY0,
      pY1,
      clipped.has("floor"),
      clipped.has("roof"),
      81
    );
    const ny0 = Math.max(-64, rawY0),
      ny1 = Math.min(319, rawY1);
    const cx = Math.round((nx0 + nx1) / 2);
    const cz = Math.round((nz0 + nz1) / 2);
    const cy = Math.floor((ny0 + ny1) / 2);
    const radius = Math.max(2, nx1 - cx, cx - nx0, nz1 - cz, cz - nz0);
    const up = ny1 - cy,
      down = cy - ny0;
    const expanded =
      nx0 < pX0 ||
      nx1 > pX1 ||
      nz0 < pZ0 ||
      nz1 > pZ1 ||
      ny0 < pY0 ||
      ny1 > pY1;
    if (
      expanded &&
      radius <= 24 &&
      up >= 1 &&
      up <= 40 &&
      down <= 40 &&
      ny0 <= pY0 &&
      ny1 >= pY1
    ) {
      for (let coarse = 1; coarse <= 4; coarse++) {
        const cells =
          Math.ceil((2 * radius + 1) / coarse) ** 2 *
          Math.ceil((up + down + 1) / coarse);
        if (cells > SCAN_LIMITS.MAX_PROBE_CELLS) continue;
        nextScan = {
          x: cx,
          y: cy,
          z: cz,
          radius,
          up,
          down,
          ...(coarse > 1 ? { coarse } : {}),
        };
        break;
      }
    }
    let advice: string;
    if (nextScan) {
      advice =
        ` Next: scan structure x=${nextScan.x} y=${nextScan.y} z=${nextScan.z}` +
        ` radius=${nextScan.radius} up=${nextScan.up} down=${nextScan.down}` +
        (nextScan.coarse ? ` coarse=${nextScan.coarse}` : "");
    } else {
      advice =
        " No larger enclosing scan fits the world/tool limits; scan a smaller section if needed.";
    }
    clipLine =
      `\n  ⚠ EXCEEDS PROBE BOX on ${clipList} — openings on those faces suppressed.` +
      advice;
    boundsWarning =
      `⚠ Build materials touch the scan boundary on ${clipList}; the structure may extend beyond this scan.` +
      advice;
  }

  // ---- A: list every hole with its world-coord box. ----
  const holeLines = openings
    .filter((o) => o.kind === "hole")
    .map(
      (o) =>
        `    • ${o.face} ${o.size} @ (${o.box.x0},${o.box.y0},${o.box.z0})..` +
        `(${o.box.x1},${o.box.y1},${o.box.z1})`
    );

  const summary =
    `SUMMARY  probe ${sx * SC}×${sy * SC}×${sz * SC}  structure ${bw}\n` +
    `  structural:${solid}  glass:${glass}  doors:${door}  lights:${light}` +
    `  interior-air:${roomCount}\n` +
    `  windows: ${windows || "none"}\n` +
    `  doorways: ${doors || "none"}\n` +
    `  open holes: ${holes || "none"}` +
    (holeLines.length ? `\n${holeLines.join("\n")}` : "") +
    clipLine +
    (notes.length ? `\n  (${notes.join("; ")})` : "");

  const plans = input.includePlans
    ? `FLOOR PLANS (N↑, +X→E)  ${planBlocks.length} level group(s)\n` +
      `legend: ${LEGEND}\n\n` +
      planBlocks.join("\n\n")
    : "";

  return {
    plans,
    section,
    summary: input.unknown?.length
      ? "Architectural analysis unavailable: observation contains unread cells (!)."
      : includeAnalysis
        ? summary
        : "",
    boundsWarning,
    bbox: bboxWorld,
    openings: openings.map((o) => ({
      face: o.face,
      kind: o.kind,
      size: o.size,
      box: o.box,
    })),
    clipped: [...clipped],
    nextScan,
    extentProvisional,
  };
}
