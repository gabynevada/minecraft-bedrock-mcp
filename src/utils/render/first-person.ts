import { entityModel, hitPart } from "./entity-model.js";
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
import { RenderedImage } from "./grid-image.js";
import { SceneEntity } from "./views.js";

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
  relative?: boolean;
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

  // Entity geometry is sampled more finely than terrain. Each sample still
  // uses the corresponding native block ray for conservative occlusion.
  const visible: SeenEntity[] = [];
  const hidden: SeenEntity[] = [];
  const factor = Math.min(scale, 2),
    EW = W * factor,
    EH = H * factor;
  const pixelScale = scale / factor;
  const entityDepth = new Float32Array(EW * EH).fill(Infinity);
  const owners = new Int32Array(EW * EH).fill(-1);
  const entities = input.entities ?? [];
  const projected = new Set<number>();
  const distances = new Map<number, number>();
  const { forward: f, right: r, up: u } = basis;
  for (let ei = 0; ei < entities.length; ei++) {
    const e = entities[ei]!,
      m = entityModel(e);
    const c = Math.cos(m.yaw),
      s = Math.sin(m.yaw);
    const dx = eye.x - e.x,
      dz = eye.z - e.z;
    const origin = { x: dx * c + dz * s, y: eye.y - e.y, z: -dx * s + dz * c };
    distances.set(
      ei,
      Math.round(Math.hypot(dx, eye.y - e.y - m.height / 2, dz) * 10) / 10
    );
    for (const part of m.parts) {
      let minX = EW,
        minY = EH,
        maxX = -1,
        maxY = -1;
      let nearClip = false,
        anyFront = false;
      for (const x of [part.x0, part.x1])
        for (const y of [part.y0, part.y1])
          for (const z of [part.z0, part.z1]) {
            const v = {
              x: e.x + x * c - z * s - eye.x,
              y: e.y + y - eye.y,
              z: e.z + x * s + z * c - eye.z,
            };
            const zc = v.x * f.x + v.y * f.y + v.z * f.z;
            if (zc <= 0.02) {
              nearClip = true;
              continue;
            }
            anyFront = true;
            const px =
              (((v.x * r.x + v.y * r.y + v.z * r.z) / (zc * tanX) + 1) * EW) /
              2;
            const py =
              ((1 - (v.x * u.x + v.y * u.y + v.z * u.z) / (zc * tanY)) * EH) /
              2;
            minX = Math.min(minX, px);
            maxX = Math.max(maxX, px);
            minY = Math.min(minY, py);
            maxY = Math.max(maxY, py);
          }
      if (!anyFront) continue;
      if (nearClip) {
        minX = 0;
        maxX = EW - 1;
        minY = 0;
        maxY = EH - 1;
      }
      for (
        let j = Math.max(0, Math.floor(minY));
        j <= Math.min(EH - 1, Math.ceil(maxY));
        j++
      ) {
        for (
          let i = Math.max(0, Math.floor(minX));
          i <= Math.min(EW - 1, Math.ceil(maxX));
          i++
        ) {
          const sx = ((2 * (i + 0.5)) / EW - 1) * tanX,
            sy = (1 - (2 * (j + 0.5)) / EH) * tanY;
          const vx = f.x + sx * r.x + sy * u.x,
            vy = f.y + sx * r.y + sy * u.y,
            vz = f.z + sx * r.z + sy * u.z;
          const len = Math.hypot(vx, vy, vz);
          const hit = hitPart(part, origin, {
            x: (vx * c + vz * s) / len,
            y: vy / len,
            z: (-vx * s + vz * c) / len,
          });
          if (!hit || hit.distance > maxDistance) continue;
          projected.add(ei);
          const pixel = j * EW + i;
          const blockPixel =
            Math.floor(j / factor) * W + Math.floor(i / factor);
          if (
            hit.distance >= depth[blockPixel]! - 0.06 ||
            hit.distance >= entityDepth[pixel]!
          )
            continue;
          entityDepth[pixel] = hit.distance;
          owners[pixel] = ei;
          const fog = Math.max(
            0,
            (hit.distance - 0.55 * maxDistance) / (0.45 * maxDistance)
          );
          cv.fillRect(
            i * pixelScale,
            band + j * pixelScale,
            pixelScale,
            pixelScale,
            mix(shade(part.color, hit.light), HORIZON, Math.min(1, fog) * 0.75)
          );
        }
      }
    }
  }
  const visibleBounds = new Map<
    number,
    { minX: number; maxX: number; minY: number }
  >();
  for (let j = 0; j < EH; j++)
    for (let i = 0; i < EW; i++) {
      const owner = owners[j * EW + i]!;
      if (owner < 0) continue;
      const b = visibleBounds.get(owner) ?? { minX: i, maxX: i, minY: j };
      b.minX = Math.min(b.minX, i);
      b.maxX = Math.max(b.maxX, i);
      b.minY = Math.min(b.minY, j);
      visibleBounds.set(owner, b);
    }
  for (const ei of projected) {
    const e = entities[ei]!,
      distance = distances.get(ei)!;
    const b = visibleBounds.get(ei);
    if (!b) {
      hidden.push({ entity: e, distance });
      continue;
    }
    visible.push({ entity: e, distance });
    const label = e.name || shortName(e.typeId),
      ls = distance < 14 ? 2 : 1;
    const lw = Canvas.textWidth(label, ls);
    cv.label(
      Math.round(
        Math.max(
          2,
          Math.min(
            cv.width - lw - 2,
            ((b.minX + b.maxX) * pixelScale) / 2 - lw / 2
          )
        )
      ),
      Math.round(
        Math.max(
          band + 2,
          band + b.minY * pixelScale - 6 - Canvas.textHeight(ls)
        )
      ),
      label,
      INK,
      ls
    );
  }

  // ── HUD: compass tape, crosshair, title ────────────────────────────────
  for (const [h, name] of input.relative ? [] : HEADINGS) {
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
