import { entityIsoBoxes } from "./entity-model.js";
/**
 * Image views of scan data, as PNGs the model can look at directly.
 *
 * Terrain (from `scan heightmap` columns):
 *  - `top`  — map-style top-down color map, hillshaded, with the player
 *             (arrow = facing) and nearby entities marked.
 *  - `iso*` — the same surface as a 3D terrain diorama.
 *
 * Voxels (from `scan structure` / `probe` cells):
 *  - `iso*`            — isometric 3D render; `cutY` slices off everything
 *                        above a level to expose the interior.
 *  - `top`             — top-down; with `cutY` it becomes a floor plan
 *                        (lower surfaces darker).
 *  - `north` … `west`  — orthographic elevation of that face (camera stands
 *                        on that side looking back); recessed cells darken
 *                        with depth and glass shows what's behind it.
 *
 * Pure — no game-side calls.
 */

import { RGB, mix, shade } from "./canvas.js";
import {
  blockColor,
  blockShape,
  blockSideColor,
  isTranslucent,
  isWater,
  terrainSideColor,
  BlockShape,
} from "./block-style.js";
import {
  renderGridImage,
  GridMarker,
  MarkerKind,
  MARKER_COLORS,
  RenderedImage,
} from "./grid-image.js";
import { renderIso, IsoBox, IsoCamera, IsoFaces, IsoPin } from "./iso-image.js";
import type { HeightmapColumn } from "./heightmap-ascii.js";
import type { ToolImage } from "../../types.js";

export type { RenderedImage } from "./grid-image.js";

export const ISO_VIEWS = [
  "iso",
  "iso_se",
  "iso_sw",
  "iso_ne",
  "iso_nw",
] as const;
export const TERRAIN_VIEWS = ["top", ...ISO_VIEWS] as const;
export const VOXEL_VIEWS = [
  ...TERRAIN_VIEWS,
  "north",
  "south",
  "east",
  "west",
] as const;
export type TerrainView = (typeof TERRAIN_VIEWS)[number];
export type VoxelView = (typeof VOXEL_VIEWS)[number];

export interface SceneEntity {
  id?: string;
  typeId: string;
  x: number;
  y: number;
  z: number;
  name?: string;
  visual?: EntityVisual;
}

export interface EntityVisual {
  yaw?: number;
  width?: number;
  height?: number;
  baby?: boolean;
  color?: number;
  variant?: number;
  sheared?: boolean;
  equipment?: Partial<
    Record<"head" | "chest" | "legs" | "feet" | "mainhand" | "offhand", string>
  >;
}

export interface ScenePlayer {
  x: number;
  y: number;
  z: number;
  /** Minecraft yaw in degrees (0 = +Z/south, 90 = -X/west). */
  yaw?: number;
}

const HOSTILE = new Set([
  "zombie",
  "husk",
  "drowned",
  "skeleton",
  "stray",
  "bogged",
  "creeper",
  "spider",
  "cave_spider",
  "enderman",
  "witch",
  "slime",
  "magma_cube",
  "phantom",
  "blaze",
  "ghast",
  "wither_skeleton",
  "piglin_brute",
  "hoglin",
  "zoglin",
  "zombie_pigman",
  "zombified_piglin",
  "pillager",
  "vindicator",
  "evocation_illager",
  "evoker",
  "ravager",
  "vex",
  "guardian",
  "elder_guardian",
  "shulker",
  "silverfish",
  "endermite",
  "warden",
  "breeze",
  "creaking",
  "wither",
  "ender_dragon",
  "zombie_villager",
  "zombie_villager_v2",
]);

const NON_MOB =
  /^(item|xp_orb|arrow|thrown_trident|snowball|egg|ender_pearl|fireball|small_fireball|dragon_fireball|wither_skull|wither_skull_dangerous|splash_potion|lingering_potion|fishing_hook|falling_block|tnt|tnt_minecart|minecart|chest_minecart|hopper_minecart|command_block_minecart|boat|chest_boat|armor_stand|painting|leash_knot|xp_bottle|wind_charge_projectile|breeze_wind_charge_projectile|area_effect_cloud|lightning_bolt|ender_crystal|eye_of_ender_signal|fireworks_rocket|shulker_bullet|llama_spit|evocation_fang)$/;

/** Marker class for an entity type id. */
export function entityKind(typeId: string): MarkerKind {
  const t = typeId.replace(/^minecraft:/, "");
  if (t === "player") return "player";
  if (HOSTILE.has(t)) return "hostile";
  if (NON_MOB.test(t)) return "item";
  return "passive";
}

/** Legend line for whatever marker kinds actually appear. */
export function markerLegend(kinds: Iterable<MarkerKind>): string {
  const names: Record<MarkerKind, string> = {
    self: "white disc+arrow=you (arrow=facing)",
    player: "blue=other player",
    hostile: "red=hostile mob",
    passive: "yellow=passive/neutral mob",
    item: "cyan=item/projectile/vehicle",
  };
  const seen = new Set(kinds);
  return (["self", "player", "hostile", "passive", "item"] as MarkerKind[])
    .filter((k) => seen.has(k))
    .map((k) => names[k])
    .join(", ");
}

function isoCamera(view: string): IsoCamera {
  const m = /^iso_(se|sw|ne|nw)$/.exec(view);
  return (m?.[1] as IsoCamera | undefined) ?? "se";
}

function headingOf(yaw: number): { dx: number; dz: number } {
  const r = (yaw * Math.PI) / 180;
  return { dx: -Math.sin(r), dz: Math.cos(r) };
}

/** Compass name for a Minecraft yaw. */
export function facingName(yaw: number): string {
  const names = ["S", "SW", "W", "NW", "N", "NE", "E", "SE"];
  const i = Math.round((((yaw % 360) + 360) % 360) / 45) % 8;
  return names[i]!;
}

/** Rendered PNGs → MCP image content for a ToolCallResult. */
export function toToolImages(images: RenderedImage[]): ToolImage[] {
  return images.map((img) => ({
    data: Buffer.from(img.png).toString("base64"),
    mimeType: "image/png",
  }));
}

/** One-line reading guide for a rendered view, for the text response. */
export function viewCaption(
  view: VoxelView,
  source: "terrain" | "voxel",
  cut: boolean
): string {
  if (view === "top") {
    return source === "terrain"
      ? "N up, +X→E right, +Z→S down; brighter = higher / sun-facing slope; water darker = deeper; hatched = unloaded/no data"
      : cut
        ? "floor plan: N up, +X right, +Z down; everything above the cut removed, lower surfaces darker"
        : "roof view: N up, +X right, +Z down; lower surfaces darker";
  }
  if (
    view === "north" ||
    view === "south" ||
    view === "east" ||
    view === "west"
  ) {
    return "orthographic elevation; axis labels give world coords; darker = set further back; sky blue = open; glass tinted over what's behind it";
  }
  const cam = isoCamera(view);
  const opposite = { se: "NW", sw: "NE", ne: "SW", nw: "SE" }[cam];
  return (
    `3D, camera ${cam.toUpperCase()} looking ${opposite}; compass shows N/E; entities use schematic models (generic player skins); ` +
    (source === "terrain"
      ? "columns = surface height"
      : `glass/water translucent${cut ? "; blocks above the cut removed" : ""}`)
  );
}

// ─── Terrain ─────────────────────────────────────────────────────────────────

export interface TerrainViewInput {
  bounds: { x: number; z: number; x2: number; z2: number };
  columns: HeightmapColumn[];
  views: readonly TerrainView[];
  player?: ScenePlayer;
  entities?: SceneEntity[];
  regions?: Array<{
    label: string;
    x0: number;
    z0: number;
    x1: number;
    z1: number;
    color?: RGB;
  }>;
}

export function renderTerrainViews(input: TerrainViewInput): RenderedImage[] {
  const minX = Math.min(input.bounds.x, input.bounds.x2);
  const maxX = Math.max(input.bounds.x, input.bounds.x2);
  const minZ = Math.min(input.bounds.z, input.bounds.z2);
  const maxZ = Math.max(input.bounds.z, input.bounds.z2);
  const cols = maxX - minX + 1;
  const rows = maxZ - minZ + 1;

  // Surface height used for shading: a plant/carpet sits on the ground
  // below it, so shade from the ground, not the tuft. Water/leaves columns
  // may also carry the solid ground beneath them.
  const surf = new Map<
    string,
    { y: number; block: string; groundY?: number; groundBlock?: string }
  >();
  let yMin = Infinity;
  let yMax = -Infinity;
  let floorMin = Infinity;
  for (const c of input.columns) {
    if (c.y === null || c.blockName === null) continue;
    const s = blockShape(c.blockName);
    const y = s === "plant" || s === "flat" ? c.y - 1 : c.y;
    surf.set(`${c.x},${c.z}`, {
      y,
      block: c.blockName,
      ...(c.groundY !== undefined && c.groundBlock
        ? { groundY: c.groundY, groundBlock: c.groundBlock }
        : {}),
    });
    yMin = Math.min(yMin, y);
    yMax = Math.max(yMax, y);
    floorMin = Math.min(floorMin, c.groundY ?? y);
  }
  const span = Math.max(1, yMax - yMin);
  const at = (x: number, z: number) => surf.get(`${x},${z}`);

  const out: RenderedImage[] = [];
  for (const view of input.views) {
    if (view === "top") {
      const markers: GridMarker[] = [];
      for (const e of input.entities ?? []) {
        markers.push({
          col: e.x - minX,
          row: e.z - minZ,
          kind: entityKind(e.typeId),
        });
      }
      if (input.player) {
        const h =
          input.player.yaw !== undefined ? headingOf(input.player.yaw) : null;
        markers.push({
          col: input.player.x - minX,
          row: input.player.z - minZ,
          kind: "self",
          ...(h ? { heading: { dx: h.dx, dy: h.dz } } : {}),
        });
      }
      out.push(
        renderGridImage({
          cols,
          rows,
          title: `TOP-DOWN  Y ${yMin === Infinity ? "?" : `${yMin}-${yMax}`}`,
          xAxis: { name: "X", origin: minX, step: 1 },
          yAxis: { name: "Z", origin: minZ, step: 1 },
          northUp: true,
          markers,
          regions: (input.regions ?? []).map((r) => ({
            col: r.x0 - minX,
            row: r.z0 - minZ,
            col2: r.x1 - minX,
            row2: r.z1 - minZ,
            label: r.label,
            ...(r.color ? { color: r.color } : {}),
          })),
          color: (c, r) => {
            const x = minX + c;
            const z = minZ + r;
            const s = at(x, z);
            if (!s) return null;
            const base = blockColor(s.block);
            // Water: darker = deeper, like an in-game map.
            if (isWater(s.block)) {
              const depth = s.groundY !== undefined ? s.y - s.groundY : 1;
              return shade(base, Math.max(0.5, 1.12 - 0.1 * depth));
            }
            const n = at(x, z - 1)?.y ?? s.y;
            const w = at(x - 1, z)?.y ?? s.y;
            const d = s.y - n + (s.y - w);
            const hill = Math.max(0.6, Math.min(1.28, 1 + 0.07 * d));
            const elev = 0.9 + 0.18 * ((s.y - yMin) / span);
            return shade(base, hill * elev);
          },
        })
      );
      continue;
    }

    // Iso terrain diorama: one column box per x/z, down to a common base.
    const cam = isoCamera(view);
    const base = (floorMin === Infinity ? 0 : floorMin) - 3;
    const boxes: IsoBox[] = [];
    const pins: IsoPin[] = [];
    const column = (
      x: number,
      z: number,
      y1: number,
      block: string,
      cy = 0
    ): IsoBox => ({
      cx: x,
      cy,
      cz: z,
      x0: x,
      x1: x + 1,
      y0: base,
      y1,
      z0: z,
      z1: z + 1,
      color: terrainSideColor(block),
      top: blockColor(block),
    });
    for (const [key, s] of surf) {
      const [xs, zs] = key.split(",");
      const x = Number(xs);
      const z = Number(zs);
      if (s.groundY !== undefined && s.groundBlock) {
        // Ground column, then the water body / tree canopy above it.
        boxes.push(column(x, z, s.groundY + 1, s.groundBlock));
        const water = isWater(s.block);
        const y0 = water ? s.groundY + 1 : Math.max(s.groundY + 1, s.y - 2);
        boxes.push({
          ...column(x, z, s.y + 1, s.block, 0.25),
          y0,
          color: blockColor(s.block),
          ...(water ? { alpha: 0.72 } : {}),
        });
        continue;
      }
      const shape = blockShape(s.block);
      boxes.push(
        column(x, z, shape === "flat" ? s.y + 1.125 : s.y + 1, s.block)
      );
    }
    const markerBox = (
      p: { x: number; y: number; z: number },
      kind: MarkerKind,
      w: number,
      h: number
    ): IsoBox | null => {
      const cx = Math.floor(p.x);
      const cz = Math.floor(p.z);
      const surfaceTop = (at(cx, cz)?.y ?? Math.floor(p.y) - 1) + 1;
      // Under a roof, canopy or water: hide the box, pin through the top.
      const covered = p.y + 0.5 < surfaceTop;
      const y0 = covered ? surfaceTop : Math.max(surfaceTop, p.y);
      pins.push({
        x: p.x,
        y: covered ? surfaceTop : y0 + h,
        z: p.z,
        color: MARKER_COLORS[kind],
        height: kind === "self" ? 3 : 1.5,
      });
      if (covered) return null;
      return {
        cx,
        cy: 0.5,
        cz,
        x0: p.x - w / 2,
        x1: p.x + w / 2,
        y0,
        y1: y0 + h,
        z0: p.z - w / 2,
        z1: p.z + w / 2,
        color: MARKER_COLORS[kind],
        ...(kind === "self" ? { top: [235, 35, 35] as RGB } : {}),
      };
    };
    for (const e of input.entities ?? []) {
      if (e.x < minX || e.x > maxX + 1 || e.z < minZ || e.z > maxZ + 1)
        continue;
      const surface = at(Math.floor(e.x), Math.floor(e.z))?.y;
      if (surface !== undefined && e.y + 0.5 < surface + 1) {
        markerBox(e, entityKind(e.typeId), 0.7, 0.9); // admin map pin for covered entities
      } else {
        // Terrain columns use a flat ordering layer (cy=0), regardless of world Y.
        boxes.push(
          ...entityIsoBoxes(e).map((b) => ({ ...b, cy: 0.5 + b.cy - e.y }))
        );
      }
    }
    if (input.player) {
      const b = markerBox(input.player, "self", 0.8, 2);
      if (b)
        boxes.push(
          ...entityIsoBoxes({
            typeId: "minecraft:player",
            ...input.player,
            visual: { yaw: input.player.yaw ?? 0 },
          }).map((part) => ({ ...part, cy: 0.5 + part.cy - input.player!.y }))
        );
    }
    out.push(
      renderIso({
        boxes,
        pins,
        camera: cam,
        title: `TERRAIN ISO FROM ${cam.toUpperCase()}`,
      })
    );
  }
  return out;
}

// ─── Voxels ──────────────────────────────────────────────────────────────────

export interface VoxelCellInput {
  x: number;
  y: number;
  z: number;
  block: string;
  states?: Record<string, string | number | boolean>;
}

export interface VoxelViewInput {
  origin: { x: number; y: number; z: number };
  /** Grid size in samples. */
  size: [number, number, number];
  /** Blocks per sample (coarse probe). */
  scale?: number;
  cells: VoxelCellInput[];
  /** Unread cells: opaque magenta markers, never inferred air. */
  unknown?: Array<{ x: number; y: number; z: number }>;
  views: readonly VoxelView[];
  /** World-coord crop box (inclusive); defaults to the whole grid. */
  crop?: {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
  };
  /** Hide everything above this world Y (cutaway / floor plan). */
  cutY?: number;
  player?: ScenePlayer;
  entities?: SceneEntity[];
}

interface Grid {
  sx: number;
  sy: number;
  sz: number;
  ids: Array<string | null>;
  shapes: BlockShape[];
}

const SKY: RGB = [152, 190, 232];
const VOID: RGB = [18, 18, 22];

/** Extents of a shape inside its unit cell. */
function shapeExtents(s: BlockShape): {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
} {
  switch (s) {
    case "slab_bottom":
      return { x0: 0, x1: 1, y0: 0, y1: 0.5 };
    case "slab_top":
      return { x0: 0, x1: 1, y0: 0.5, y1: 1 };
    case "flat":
      return { x0: 0, x1: 1, y0: 0, y1: 0.125 };
    case "plant":
      return { x0: 0.3, x1: 0.7, y0: 0, y1: 0.7 };
    case "post":
      return { x0: 0.35, x1: 0.65, y0: 0, y1: 1 };
    default:
      return { x0: 0, x1: 1, y0: 0, y1: 1 };
  }
}

export function renderVoxelViews(input: VoxelViewInput): RenderedImage[] {
  const [sx, sy, sz] = input.size;
  const SC = Math.max(1, Math.round(input.scale ?? 1));
  const { origin } = input;
  const grid: Grid = {
    sx,
    sy,
    sz,
    ids: Array.from({ length: sx * sy * sz }, () => null),
    shapes: Array.from({ length: sx * sy * sz }, (): BlockShape => "none"),
  };
  const idx = (xi: number, yi: number, zi: number) => xi + sx * (zi + sz * yi);
  for (const c of input.cells) {
    const xi = Math.round((c.x - origin.x) / SC);
    const yi = Math.round((c.y - origin.y) / SC);
    const zi = Math.round((c.z - origin.z) / SC);
    if (xi < 0 || yi < 0 || zi < 0 || xi >= sx || yi >= sy || zi >= sz)
      continue;
    const s = blockShape(c.block, c.states);
    if (s === "none") continue;
    grid.ids[idx(xi, yi, zi)] = c.block;
    grid.shapes[idx(xi, yi, zi)] = s;
  }
  for (const c of input.unknown ?? []) {
    const xi = Math.round((c.x - origin.x) / SC);
    const yi = Math.round((c.y - origin.y) / SC);
    const zi = Math.round((c.z - origin.z) / SC);
    if (xi < 0 || yi < 0 || zi < 0 || xi >= sx || yi >= sy || zi >= sz)
      continue;
    grid.ids[idx(xi, yi, zi)] = "mcp:unknown";
    grid.shapes[idx(xi, yi, zi)] = "cube";
  }

  // Crop + cut in sample indices.
  const toI = (w: number, o: number, n: number, round: "floor" | "ceil") =>
    Math.max(0, Math.min(n - 1, Math[round]((w - o) / SC)));
  const cr = input.crop;
  const x0 = cr ? toI(cr.x0, origin.x, sx, "floor") : 0;
  const x1 = cr ? toI(cr.x1, origin.x, sx, "ceil") : sx - 1;
  const y0 = cr ? toI(cr.y0, origin.y, sy, "floor") : 0;
  let y1 = cr ? toI(cr.y1, origin.y, sy, "ceil") : sy - 1;
  if (input.cutY !== undefined) {
    y1 = Math.min(y1, Math.floor((input.cutY - origin.y) / SC));
  }
  const wx = (i: number) => origin.x + i * SC;
  const wy = (i: number) => origin.y + i * SC;
  const wz = (i: number) => origin.z + i * SC;
  const z0 = cr ? toI(cr.z0, origin.z, sz, "floor") : 0;
  const z1 = cr ? toI(cr.z1, origin.z, sz, "ceil") : sz - 1;

  const inside = (xi: number, yi: number, zi: number) =>
    xi >= x0 && xi <= x1 && yi >= y0 && yi <= y1 && zi >= z0 && zi <= z1;
  const idAt = (xi: number, yi: number, zi: number): string | null =>
    inside(xi, yi, zi) ? (grid.ids[idx(xi, yi, zi)] ?? null) : null;
  const shapeAt = (xi: number, yi: number, zi: number): BlockShape =>
    inside(xi, yi, zi) ? (grid.shapes[idx(xi, yi, zi)] ?? "none") : "none";
  const opaqueCube = (xi: number, yi: number, zi: number) => {
    const id = idAt(xi, yi, zi);
    return !!id && shapeAt(xi, yi, zi) === "cube" && !isTranslucent(id);
  };

  const unknownNote = input.unknown?.length ? "  UNKNOWN=MAGENTA" : "";
  const cutNote =
    (input.cutY !== undefined &&
    y1 < (cr ? toI(cr.y1, origin.y, sy, "ceil") : sy - 1)
      ? `  CUT Y<=${wy(y1)}`
      : "") + unknownNote;
  const sample = (w: number, o: number) => (w - o) / SC;
  const out: RenderedImage[] = [];

  for (const view of input.views) {
    if (view === "top") {
      out.push(topView());
    } else if (
      view === "north" ||
      view === "south" ||
      view === "east" ||
      view === "west"
    ) {
      out.push(elevation(view));
    } else {
      out.push(isoView(isoCamera(view)));
    }
  }
  return out;

  function isoView(cam: IsoCamera): RenderedImage {
    const boxes: IsoBox[] = [];
    const pins: IsoPin[] = [];
    for (let yi = y0; yi <= y1; yi++)
      for (let zi = z0; zi <= z1; zi++)
        for (let xi = x0; xi <= x1; xi++) {
          const id = idAt(xi, yi, zi);
          if (!id) continue;
          const shape = shapeAt(xi, yi, zi);
          const translucent = isTranslucent(id);
          let faces: IsoFaces | undefined;
          if (shape === "cube") {
            const hides = (nx: number, ny: number, nz: number) =>
              opaqueCube(nx, ny, nz) ||
              (translucent &&
                idAt(nx, ny, nz) === id &&
                shapeAt(nx, ny, nz) === "cube");
            faces = {
              up: !hides(xi, yi + 1, zi),
              px: !hides(xi + 1, yi, zi),
              nx: !hides(xi - 1, yi, zi),
              pz: !hides(xi, yi, zi + 1),
              nz: !hides(xi, yi, zi - 1),
            };
            if (!faces.up && !faces.px && !faces.nx && !faces.pz && !faces.nz)
              continue;
          }
          const e = shapeExtents(shape);
          boxes.push({
            cx: xi,
            cy: yi,
            cz: zi,
            x0: xi + e.x0,
            x1: xi + e.x1,
            y0: yi + e.y0,
            y1: yi + e.y1,
            z0: zi + e.x0,
            z1: zi + e.x1,
            color: blockSideColor(id),
            top: blockColor(id),
            ...(translucent ? { alpha: isWater(id) ? 0.65 : 0.45 } : {}),
            ...(faces ? { faces } : {}),
          });
        }
    const marker = (
      p: { x: number; y: number; z: number },
      kind: MarkerKind,
      w: number,
      h: number
    ) => {
      const px = sample(p.x, origin.x);
      const py = sample(p.y, origin.y);
      const pz = sample(p.z, origin.z);
      const ci = Math.floor(px);
      const cj = Math.floor(py);
      const ck = Math.floor(pz);
      if (!inside(ci, cj, ck)) return;
      const hw = w / SC / 2;
      pins.push({
        x: px,
        y: py + h / SC,
        z: pz,
        color: MARKER_COLORS[kind],
        height: (kind === "self" ? 2.5 : 1.2) / SC,
      });
      boxes.push({
        cx: ci,
        cy: cj + 0.5,
        cz: ck,
        x0: px - hw,
        x1: px + hw,
        y0: py,
        y1: py + h / SC,
        z0: pz - hw,
        z1: pz + hw,
        color: MARKER_COLORS[kind],
        ...(kind === "self" ? { top: [235, 35, 35] as RGB } : {}),
      });
    };
    for (const e of input.entities ?? []) {
      if (
        !inside(
          Math.floor(sample(e.x, origin.x)),
          Math.floor(sample(e.y, origin.y)),
          Math.floor(sample(e.z, origin.z))
        )
      )
        continue;
      for (const box of entityIsoBoxes(e, SC, origin)) {
        if (input.cutY !== undefined) {
          box.y1 = Math.min(box.y1, (input.cutY + 1 - origin.y) / SC);
          if (box.y0 >= box.y1) continue;
        }
        boxes.push(box);
      }
    }
    if (input.player) marker(input.player, "self", 0.8, 1.8);
    return renderIso({
      boxes,
      pins,
      camera: cam,
      title: `ISO FROM ${cam.toUpperCase()}${cutNote}`,
    });
  }

  function topView(): RenderedImage {
    const cols = x1 - x0 + 1;
    const rows = z1 - z0 + 1;
    const tops = new Map<string, { yi: number; color: RGB }>();
    let hLo = Infinity;
    let hHi = -Infinity;
    for (let zi = z0; zi <= z1; zi++)
      for (let xi = x0; xi <= x1; xi++) {
        let glass: RGB | null = null;
        for (let yi = y1; yi >= y0; yi--) {
          const id = idAt(xi, yi, zi);
          if (!id) continue;
          const s = shapeAt(xi, yi, zi);
          if (s === "plant") continue;
          if (isTranslucent(id) && !glass) {
            glass = blockColor(id);
            continue;
          }
          if (isTranslucent(id)) continue;
          const base = blockColor(id);
          tops.set(`${xi},${zi}`, {
            yi,
            color: glass ? mix(base, glass, 0.55) : base,
          });
          hLo = Math.min(hLo, yi);
          hHi = Math.max(hHi, yi);
          break;
        }
        if (!tops.has(`${xi},${zi}`) && glass) {
          tops.set(`${xi},${zi}`, { yi: y0, color: glass });
          hLo = Math.min(hLo, y0);
          hHi = Math.max(hHi, y0);
        }
      }
    const hSpan = Math.max(1, hHi - hLo);
    const markers: GridMarker[] = [];
    for (const e of input.entities ?? []) {
      markers.push({
        col: sample(e.x, wx(x0)),
        row: sample(e.z, wz(z0)),
        kind: entityKind(e.typeId),
      });
    }
    if (input.player) {
      const h =
        input.player.yaw !== undefined ? headingOf(input.player.yaw) : null;
      markers.push({
        col: sample(input.player.x, wx(x0)),
        row: sample(input.player.z, wz(z0)),
        kind: "self",
        ...(h ? { heading: { dx: h.dx, dy: h.dz } } : {}),
      });
    }
    return renderGridImage({
      cols,
      rows,
      title:
        input.cutY !== undefined ? `PLAN${cutNote}` : `TOP-DOWN${unknownNote}`,
      xAxis: { name: "X", origin: wx(x0), step: SC },
      yAxis: { name: "Z", origin: wz(z0), step: SC },
      northUp: true,
      markers,
      color: (c, r) => {
        const xi = x0 + c;
        const zi = z0 + r;
        const t = tops.get(`${xi},${zi}`);
        if (!t) return VOID;
        const n = tops.get(`${xi},${zi - 1}`)?.yi ?? t.yi;
        const w = tops.get(`${xi - 1},${zi}`)?.yi ?? t.yi;
        const hill = Math.max(
          0.65,
          Math.min(1.25, 1 + 0.08 * (t.yi - n + (t.yi - w)))
        );
        const depth = 0.55 + 0.45 * ((t.yi - hLo) / hSpan);
        return shade(t.color, hill * depth);
      },
    });
  }

  function elevation(face: "north" | "south" | "east" | "west"): RenderedImage {
    // Screen column u → (x, z) at depth d, per camera side.
    const alongX = face === "north" || face === "south";
    const cols = alongX ? x1 - x0 + 1 : z1 - z0 + 1;
    const depthN = alongX ? z1 - z0 + 1 : x1 - x0 + 1;
    const rows = y1 - y0 + 1;
    const cell = (u: number, d: number): [number, number] => {
      switch (face) {
        case "north": // camera north looking south: screen right = west
          return [x1 - u, z0 + d];
        case "south": // looking north: right = east
          return [x0 + u, z1 - d];
        case "east": // looking west: right = north
          return [x1 - d, z1 - u];
        case "west": // looking east: right = south
          return [x0 + d, z0 + u];
      }
    };
    const hits: Array<{ d: number; color: RGB } | null> = [];
    let dMin = Infinity;
    for (let r = 0; r < rows; r++) {
      const yi = y1 - r;
      for (let u = 0; u < cols; u++) {
        let glass: RGB | null = null;
        let hit: { d: number; color: RGB } | null = null;
        for (let d = 0; d < depthN; d++) {
          const [xi, zi] = cell(u, d);
          const id = idAt(xi, yi, zi);
          if (!id) continue;
          const s = shapeAt(xi, yi, zi);
          if (s === "plant" || s === "flat") continue;
          if (isTranslucent(id)) {
            if (!glass) glass = blockColor(id);
            continue;
          }
          hit = { d, color: blockSideColor(id) };
          break;
        }
        if (hit) dMin = Math.min(dMin, hit.d);
        hits.push(
          hit
            ? {
                d: hit.d,
                color: glass ? mix(hit.color, glass, 0.5) : hit.color,
              }
            : glass
              ? { d: -1, color: mix(SKY, glass, 0.6) }
              : null
        );
      }
    }
    const names = { north: "N", south: "S", east: "E", west: "W" };
    const looking = { north: "S", south: "N", east: "W", west: "E" };
    const markers: GridMarker[] = [];
    if (input.player) {
      const p = input.player;
      const px = sample(p.x, origin.x);
      const pz = sample(p.z, origin.z);
      const col =
        face === "north"
          ? x1 + 1 - px
          : face === "south"
            ? px - x0
            : face === "east"
              ? z1 + 1 - pz
              : pz - z0;
      const row = y1 + 1 - (sample(p.y, origin.y) + 0.9 / SC);
      markers.push({ col, row, kind: "self" });
    }
    return renderGridImage({
      cols,
      rows,
      title: `${face.toUpperCase()} FACE (FROM ${names[face]}, LOOKING ${looking[face]})${cutNote}`,
      xAxis: alongX
        ? {
            name: "X",
            origin: face === "north" ? wx(x1) : wx(x0),
            step: face === "north" ? -SC : SC,
          }
        : {
            name: "Z",
            origin: face === "east" ? wz(z1) : wz(z0),
            step: face === "east" ? -SC : SC,
          },
      yAxis: { name: "Y", origin: wy(y1), step: -SC },
      markers,
      color: (c, r) => {
        const h = hits[r * cols + c];
        if (!h) return SKY;
        if (h.d < 0) return h.color;
        const f = Math.max(
          0.35,
          1 - 0.09 * (h.d - (dMin === Infinity ? 0 : dMin))
        );
        return shade(h.color, f);
      },
    });
  }
}
