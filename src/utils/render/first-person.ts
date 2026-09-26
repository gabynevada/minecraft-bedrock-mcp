/**
 * First-person view: turns the pack's per-pixel block rays into an image of
 * what a player standing at the camera would see.
 *
 * Each ray reports the block it hit, which face, and how far away. The
 * renderer shades faces the way Minecraft does (tops brightest, east/west
 * darkest), outlines block edges where neighbouring rays hit different
 * blocks or faces, fades distant blocks into the sky, tints what was seen
 * through glass, and projects nearby entities onto the frame — skipping any
 * a block is in front of.
 *
 * Pure — no game-side calls.
 */

import { Canvas, RGB, mix, shade } from "./canvas.js";
import { blockColor, blockSideColor } from "./block-style.js";
import { MARKER_COLORS, RenderedImage } from "./grid-image.js";
import { entityKind, SceneEntity } from "./views.js";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CameraBasis {
  forward: Vec3;
  right: Vec3;
  up: Vec3;
}

/** Ints per ray on the wire (matches VIEW_STRIDE in the behavior pack). */
export const VIEW_STRIDE = 6;
const FACES = ["Up", "Down", "North", "South", "East", "West"] as const;
export type FaceName = (typeof FACES)[number];

/**
 * Camera axes for a Minecraft yaw/pitch in degrees (yaw 0 = +Z/south,
 * 90 = -X/west; positive pitch looks down). Pitch is clamped short of
 * straight up/down so "right" stays defined.
 */
export function cameraBasis(yaw: number, pitch: number): CameraBasis {
  const y = (yaw * Math.PI) / 180;
  const p = (Math.max(-89, Math.min(89, pitch)) * Math.PI) / 180;
  const forward = {
    x: -Math.sin(y) * Math.cos(p),
    y: -Math.sin(p),
    z: Math.cos(y) * Math.cos(p),
  };
  // right = forward × worldUp, up = right × forward
  const rl = Math.hypot(forward.z, forward.x) || 1;
  const right = { x: -forward.z / rl, y: 0, z: forward.x / rl };
  const up = {
    x: right.y * forward.z - right.z * forward.y,
    y: right.z * forward.x - right.x * forward.z,
    z: right.x * forward.y - right.y * forward.x,
  };
  return { forward, right, up };
}

/** Yaw/pitch (Minecraft convention) that points `from` at `to`. */
export function lookAngles(
  from: Vec3,
  to: Vec3
): { yaw: number; pitch: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  return {
    yaw: (Math.atan2(-dx, dz) * 180) / Math.PI,
    pitch: (-Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI,
  };
}

export interface ViewFrame {
  width: number;
  height: number;
  palette: string[];
  /** width*height*VIEW_STRIDE ints, row-major. */
  rays: ArrayLike<number>;
}

export interface FirstPersonInput {
  eye: Vec3;
  yaw: number;
  pitch: number;
  /** tan(half FOV) horizontally / vertically, as sent to the pack. */
  tanX: number;
  tanY: number;
  maxDistance: number;
  frame: ViewFrame;
  entities?: SceneEntity[];
  title: string;
  /** Target output width in px (default 960). */
  maxW?: number;
}

export interface RayHit {
  block: string;
  face: FaceName;
  x: number;
  y: number;
  z: number;
  distance: number;
  throughGlass: boolean;
}

export interface SeenEntity {
  entity: SceneEntity;
  distance: number;
}

export interface FirstPersonOutput {
  image: RenderedImage;
  /** What the crosshair is on. */
  center: RayHit | null;
  /** Blocks by share of hit pixels, most first. */
  blocks: Array<{ block: string; pct: number }>;
  skyPct: number;
  nearest: number | null;
  visible: SeenEntity[];
  hidden: SeenEntity[];
}

const INK: RGB = [236, 236, 236];
const BAND: RGB = [24, 24, 28];
const HORIZON: RGB = [190, 216, 240];
const ZENITH: RGB = [104, 154, 222];
/** Ground past the ray range: what fogged terrain fades to at max distance. */
const BELOW: RGB = [165, 184, 196];
const GLASS: RGB = [200, 225, 240];
const FACE_SHADE: Record<FaceName, number> = {
  Up: 1.0,
  Down: 0.55,
  North: 0.82,
  South: 0.82,
  East: 0.66,
  West: 0.66,
};
const HEADINGS: Array<[number, string]> = [
  [0, "S"],
  [45, "SW"],
  [90, "W"],
  [135, "NW"],
  [180, "N"],
  [225, "NE"],
  [270, "E"],
  [315, "SE"],
];

function wrap180(a: number): number {
  return ((((a + 180) % 360) + 360) % 360) - 180;
}

function jitter(x: number, y: number, z: number): number {
  let h = (x * 73856093) ^ (y * 19349663) ^ (z * 83492791);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return 0.95 + (((h >>> 0) % 1000) / 1000) * 0.1;
}

/** Decode one ray; null for a miss. */
export function rayAt(frame: ViewFrame, i: number, j: number): RayHit | null {
  const k = (j * frame.width + i) * VIEW_STRIDE;
  const pal = frame.rays[k] ?? 0;
  if (pal === 0) return null;
  const faceBits = frame.rays[k + 1] ?? 0;
  return {
    block: frame.palette[pal - 1] ?? "minecraft:unknown",
    face: FACES[faceBits & 7] ?? "Up",
    x: frame.rays[k + 2] ?? 0,
    y: frame.rays[k + 3] ?? 0,
    z: frame.rays[k + 4] ?? 0,
    distance: (frame.rays[k + 5] ?? 0) / 10,
    throughGlass: (faceBits & 8) !== 0,
  };
}

function shortName(typeId: string): string {
  return typeId
    .replace(/^minecraft:/, "")
    .replace(/_v2$/, "")
    .replace(/_/g, " ");
}

export function renderFirstPerson(input: FirstPersonInput): FirstPersonOutput {
  const { frame, eye, tanX, tanY, maxDistance } = input;
  const W = frame.width;
  const H = frame.height;
  const scale = Math.max(2, Math.floor((input.maxW ?? 960) / W));
  const th = Canvas.textHeight(2);
  const band = 8 + th + 8;
  const cv = new Canvas(W * scale, H * scale + band, BAND);
  const basis = cameraBasis(input.yaw, input.pitch);

  const rayDirY = (i: number, j: number) => {
    const sx = ((2 * (i + 0.5)) / W - 1) * tanX;
    const sy = (1 - (2 * (j + 0.5)) / H) * tanY;
    const dy = basis.forward.y + sx * basis.right.y + sy * basis.up.y;
    const len = Math.hypot(
      basis.forward.x + sx * basis.right.x + sy * basis.up.x,
      dy,
      basis.forward.z + sx * basis.right.z + sy * basis.up.z
    );
    return dy / (len || 1);
  };
  const sky = (dirY: number): RGB =>
    dirY < -0.02
      ? BELOW
      : mix(HORIZON, ZENITH, Math.max(0, Math.min(1, dirY * 1.6)));

  // ── Pixels ─────────────────────────────────────────────────────────────
  const counts = new Map<string, number>();
  let hits = 0;
  let skyRays = 0;
  let nearest = Infinity;
  const keys = new Float64Array(W * H);
  const depth = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const hit = rayAt(frame, i, j);
      const k = (j * frame.width + i) * VIEW_STRIDE;
      const glassMiss = !hit && ((frame.rays[k + 1] ?? 0) & 8) !== 0;
      let c: RGB;
      if (!hit) {
        const dirY = rayDirY(i, j);
        c = sky(dirY);
        if (glassMiss) c = mix(c, GLASS, 0.35);
        if (dirY >= -0.02) skyRays++;
        keys[j * W + i] = -1;
        depth[j * W + i] = Infinity;
      } else {
        hits++;
        counts.set(hit.block, (counts.get(hit.block) ?? 0) + 1);
        nearest = Math.min(nearest, hit.distance);
        const base =
          hit.face === "Up" ? blockColor(hit.block) : blockSideColor(hit.block);
        c = shade(base, FACE_SHADE[hit.face] * jitter(hit.x, hit.y, hit.z));
        if (hit.throughGlass) c = mix(c, GLASS, 0.3);
        const fog = Math.max(
          0,
          Math.min(
            1,
            (hit.distance - 0.55 * maxDistance) / (0.45 * maxDistance)
          )
        );
        c = mix(c, HORIZON, fog * 0.75);
        // Block identity + face, for edge outlines.
        keys[j * W + i] =
          ((hit.x * 73856093) ^ (hit.y * 19349663) ^ (hit.z * 83492791)) * 8 +
          FACES.indexOf(hit.face);
        depth[j * W + i] = hit.distance;
      }
      cv.fillRect(i * scale, band + j * scale, scale, scale, c);
    }
  }

  // ── Edges: outline where neighbouring rays see different blocks/faces ──
  const edge = Math.max(1, Math.round(scale / 5));
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const a = keys[j * W + i]!;
      const da = depth[j * W + i]!;
      const strength = (b: number, db: number) => {
        if (a === b) return 0;
        if (a === -1 || b === -1) return 0.5;
        const gap = Math.abs(da - db);
        // Same block, other face = a crease; different blocks = an edge.
        if (Math.floor(a / 8) === Math.floor(b / 8)) return 0.22;
        return gap > 1.5 ? 0.55 : 0.32;
      };
      if (i + 1 < W) {
        const s = strength(keys[j * W + i + 1]!, depth[j * W + i + 1]!);
        if (s > 0) {
          const fade =
            1 - Math.min(1, Math.min(da, depth[j * W + i + 1]!) / maxDistance);
          cv.fillRect(
            (i + 1) * scale - edge,
            band + j * scale,
            edge,
            scale,
            [0, 0, 0],
            s * (0.35 + 0.65 * fade)
          );
        }
      }
      if (j + 1 < H) {
        const s = strength(keys[(j + 1) * W + i]!, depth[(j + 1) * W + i]!);
        if (s > 0) {
          const fade =
            1 -
            Math.min(1, Math.min(da, depth[(j + 1) * W + i]!) / maxDistance);
          cv.fillRect(
            i * scale,
            band + (j + 1) * scale - edge,
            scale,
            edge,
            [0, 0, 0],
            s * (0.35 + 0.65 * fade)
          );
        }
      }
    }
  }

  // ── Entities: project, depth-test against the ray that pixel cast ──────
  const visible: SeenEntity[] = [];
  const hidden: SeenEntity[] = [];
  const { forward: f, right: r, up: u } = basis;
  const toDraw: Array<{
    px: number;
    py: number;
    dist: number;
    e: SceneEntity;
  }> = [];
  for (const e of input.entities ?? []) {
    const cy = e.typeId === "minecraft:player" ? 0.9 : 0.6;
    const v = { x: e.x - eye.x, y: e.y + cy - eye.y, z: e.z - eye.z };
    const dist = Math.hypot(v.x, v.y, v.z);
    const zc = v.x * f.x + v.y * f.y + v.z * f.z;
    if (zc <= 0.3 || dist > maxDistance) continue;
    const ndcX = (v.x * r.x + v.y * r.y + v.z * r.z) / (zc * tanX);
    const ndcY = (v.x * u.x + v.y * u.y + v.z * u.z) / (zc * tanY);
    if (Math.abs(ndcX) > 1 || Math.abs(ndcY) > 1) continue;
    const i = Math.min(W - 1, Math.floor(((ndcX + 1) / 2) * W));
    const j = Math.min(H - 1, Math.floor(((1 - ndcY) / 2) * H));
    const seen = { entity: e, distance: Math.round(dist * 10) / 10 };
    if (depth[j * W + i]! < dist - 0.7) {
      hidden.push(seen);
      continue;
    }
    visible.push(seen);
    toDraw.push({
      px: ((ndcX + 1) / 2) * W * scale,
      py: band + ((1 - ndcY) / 2) * H * scale,
      dist,
      e,
    });
  }
  toDraw.sort((a, b) => b.dist - a.dist); // far first, near on top
  for (const d of toDraw) {
    const kind = entityKind(d.e.typeId);
    const color = MARKER_COLORS[kind === "self" ? "player" : kind];
    const rad = Math.max(4, Math.min(18, 60 / d.dist));
    cv.fillCircle(d.px, d.py, rad + 2, [0, 0, 0]);
    cv.fillCircle(d.px, d.py, rad, color);
    const label = d.e.name || shortName(d.e.typeId);
    const ls = d.dist < 14 ? 2 : 1;
    const lw = Canvas.textWidth(label, ls);
    cv.label(
      Math.round(Math.max(2, Math.min(cv.width - lw - 2, d.px - lw / 2))),
      Math.round(Math.max(band + 2, d.py - rad - 6 - Canvas.textHeight(ls))),
      label,
      INK,
      ls
    );
  }

  // ── HUD: compass tape, crosshair, title ────────────────────────────────
  for (const [h, name] of HEADINGS) {
    const d = wrap180(h - input.yaw);
    if (Math.abs(d) >= 89) continue;
    const ndc = Math.tan((d * Math.PI) / 180) / tanX;
    if (Math.abs(ndc) > 0.97) continue;
    const x = ((ndc + 1) / 2) * W * scale;
    const s = 2;
    const tw = Canvas.textWidth(name, s);
    cv.fillRect(Math.round(x), band, 1, 6, INK);
    cv.label(Math.round(x - tw / 2), band + 9, name, INK, s);
  }
  const cx = Math.round((W * scale) / 2);
  const cy = Math.round(band + (H * scale) / 2);
  cv.fillRect(cx - 9, cy - 2, 19, 5, [0, 0, 0], 0.6);
  cv.fillRect(cx - 2, cy - 9, 5, 19, [0, 0, 0], 0.6);
  cv.fillRect(cx - 8, cy - 1, 17, 3, INK);
  cv.fillRect(cx - 1, cy - 8, 3, 17, INK);
  cv.text(8, 8, input.title, INK, 2);

  const center = rayAt(frame, Math.floor(W / 2), Math.floor(H / 2));
  const total = Math.max(1, hits);
  const blocks = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([block, n]) => ({
      block: block.replace(/^minecraft:/, ""),
      pct: Math.round((n / total) * 100),
    }));

  return {
    image: {
      title: input.title,
      png: cv.toPng(),
      width: cv.width,
      height: cv.height,
    },
    center,
    blocks,
    skyPct: Math.round((skyRays / (W * H)) * 100),
    nearest: nearest === Infinity ? null : Math.round(nearest * 10) / 10,
    visible,
    hidden,
  };
}
