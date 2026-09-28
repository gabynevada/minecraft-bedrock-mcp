/**
 * Isometric (2:1 dimetric) voxel renderer.
 *
 * Draws axis-aligned boxes — full blocks, slabs, plants, or whole terrain
 * columns — as three shaded faces (top, and the two sides facing the
 * camera), back to front. Because every view ray moves monotonically along
 * each view axis, a box can only be hidden by boxes whose cell is ≥ on all
 * three axes, so sorting by (u + y + v) is a valid painter's order.
 *
 * The camera sits above one of the four horizontal diagonals ("se" = the
 * camera is south-east of the scene, looking north-west). A small compass
 * shows where N and E ended up.
 */

import { Canvas, RGB, mix, shade } from "./canvas.js";
import type { RenderedImage } from "./grid-image.js";

export type IsoCamera = "se" | "sw" | "ne" | "nw";

/** Which world-direction faces of a box are exposed (bottom never shows). */
export interface IsoFaces {
  up: boolean;
  px: boolean;
  nx: boolean;
  pz: boolean;
  nz: boolean;
}

export interface IsoBox {
  /** Integer grid cell, used only for draw ordering. */
  cx: number;
  cy: number;
  cz: number;
  /** Extents in world (or sample) units. */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  /** Side color; `top` overrides the top face. */
  color: RGB;
  top?: RGB;
  /** Rotation about this box centre, in radians (entity parts). */
  yaw?: number;
  alpha?: number;
  /** Omitted = every camera-facing face is drawn. */
  faces?: IsoFaces;
}

/** A marker pin drawn over everything, so it stays findable behind walls. */
export interface IsoPin {
  x: number;
  y: number;
  z: number;
  color: RGB;
  /** Pin height in blocks above the point (default 2.5). */
  height?: number;
}

export interface IsoInput {
  boxes: IsoBox[];
  pins?: IsoPin[];
  camera: IsoCamera;
  title: string;
  maxW?: number;
  maxH?: number;
}

const BG: RGB = [34, 36, 42];
const INK: RGB = [232, 232, 232];
const FONT_SCALE = 2;
/** Screen px per unit of height, relative to the tile width. */
const HEIGHT_RATIO = 0.6;
const SHADE_TOP = 1.0;
const SHADE_LEFT = 0.82; // +v face
const SHADE_RIGHT = 0.64; // +u face

/** World (x, z) → view (u, v), with the camera always at +u, +v. */
function toView(cam: IsoCamera, x: number, z: number): [number, number] {
  switch (cam) {
    case "se":
      return [x, z];
    case "sw":
      return [z, -x];
    case "nw":
      return [-x, -z];
    case "ne":
      return [-z, x];
  }
}

/** World faces that land on view +u and +v for each camera. */
const FACE_MAP: Record<IsoCamera, { u: keyof IsoFaces; v: keyof IsoFaces }> = {
  se: { u: "px", v: "pz" },
  sw: { u: "pz", v: "nx" },
  nw: { u: "nx", v: "nz" },
  ne: { u: "nz", v: "px" },
};

function jitter(x: number, y: number, z: number): number {
  let h = (x * 73856093) ^ (y * 19349663) ^ (z * 83492791);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return 0.96 + (((h >>> 0) % 1000) / 1000) * 0.08;
}

function boxCorners(box: IsoBox): Array<[number, number]> {
  const x = (box.x0 + box.x1) / 2,
    z = (box.z0 + box.z1) / 2;
  const c = Math.cos(box.yaw ?? 0),
    s = Math.sin(box.yaw ?? 0);
  return [
    [box.x0, box.z0],
    [box.x1, box.z0],
    [box.x1, box.z1],
    [box.x0, box.z1],
  ].map(([px, pz]) => [
    x + (px! - x) * c - (pz! - z) * s,
    z + (px! - x) * s + (pz! - z) * c,
  ]);
}

export function renderIso(input: IsoInput): RenderedImage {
  const cam = input.camera;
  const maxW = input.maxW ?? 960;
  const maxH = input.maxH ?? 760;

  interface Prepared {
    key: number;
    u0: number;
    u1: number;
    v0: number;
    v1: number;
    y0: number;
    y1: number;
    box: IsoBox;
  }
  const prepared: Prepared[] = [];
  let minSX = Infinity;
  let maxSX = -Infinity;
  let minSY = Infinity;
  let maxSY = -Infinity;
  for (const box of input.boxes) {
    const corners = boxCorners(box).map(([x, z]) => toView(cam, x, z));
    const ua = Math.min(...corners.map((p) => p[0])),
      va = Math.min(...corners.map((p) => p[1]));
    const ub = Math.max(...corners.map((p) => p[0])),
      vb = Math.max(...corners.map((p) => p[1]));
    const [cu, cv] = toView(cam, box.cx, box.cz);
    const p: Prepared = {
      key: cu + cv + box.cy,
      u0: Math.min(ua, ub),
      u1: Math.max(ua, ub),
      v0: Math.min(va, vb),
      v1: Math.max(va, vb),
      y0: box.y0,
      y1: box.y1,
      box,
    };
    prepared.push(p);
    // Unit-scale screen extents (T = 1).
    minSX = Math.min(minSX, (p.u0 - p.v1) / 2);
    maxSX = Math.max(maxSX, (p.u1 - p.v0) / 2);
    minSY = Math.min(minSY, (p.u0 + p.v0) / 4 - p.y1 * HEIGHT_RATIO);
    maxSY = Math.max(maxSY, (p.u1 + p.v1) / 4 - p.y0 * HEIGHT_RATIO);
  }
  prepared.sort((a, b) => a.key - b.key);

  const th = Canvas.textHeight(FONT_SCALE);
  const top = 8 + th + 10;
  const pad = 16;
  const spanX = Math.max(1e-6, maxSX - minSX);
  const spanY = Math.max(1e-6, maxSY - minSY);
  const T = prepared.length
    ? Math.max(2, Math.min(36, Math.min(maxW / spanX, (maxH - top) / spanY)))
    : 8;
  const width = Math.max(
    220,
    Math.ceil(spanX * T) + pad * 2,
    Canvas.textWidth(input.title, FONT_SCALE) + 16
  );
  const height = Math.max(120, Math.ceil(spanY * T) + top + pad);
  const offX = (width - spanX * T) / 2 - minSX * T;
  const offY = top + pad / 2 - minSY * T;
  const H = T * HEIGHT_RATIO;
  const proj = (u: number, v: number, y: number): [number, number] => [
    offX + ((u - v) * T) / 2,
    offY + ((u + v) * T) / 4 - y * H,
  ];

  const cv = new Canvas(width, height, BG);
  const outline = T >= 8;
  const face = (pts: Array<[number, number]>, c: RGB, alpha: number): void => {
    cv.fillPolygon(pts, c, alpha);
    if (!outline) return;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      cv.line(a[0], a[1], b[0], b[1], [0, 0, 0], 0.12);
    }
  };

  const fm = FACE_MAP[cam];
  for (const p of prepared) {
    const { box } = p;
    const alpha = box.alpha ?? 1;
    const j = jitter(box.cx, box.cy, box.cz);
    if (box.yaw !== undefined) {
      const corners = boxCorners(box);
      const view = corners.map(([x, z]) => toView(cam, x, z));
      const cameraX = cam.endsWith("e") ? 1 : -1,
        cameraZ = cam.startsWith("s") ? 1 : -1;
      for (let i = 0; i < 4; i++) {
        const a = corners[i]!,
          b = corners[(i + 1) % 4]!;
        const nx = b[1] - a[1],
          nz = -(b[0] - a[0]);
        if (nx * cameraX + nz * cameraZ <= 0) continue;
        const av = view[i]!,
          bv = view[(i + 1) % 4]!;
        face(
          [
            proj(...av, box.y1),
            proj(...bv, box.y1),
            proj(...bv, box.y0),
            proj(...av, box.y0),
          ],
          shade(box.color, Math.abs(nx) > Math.abs(nz) ? 0.72 : 0.88),
          alpha
        );
      }
      face(
        view.map(([u, v]) => proj(u, v, box.y1)),
        box.top ?? box.color,
        alpha
      );
      continue;
    }
    const faces = box.faces;
    const showUp = faces ? faces.up : true;
    const showU = faces ? faces[fm.u] : true;
    const showV = faces ? faces[fm.v] : true;
    if (showV) {
      face(
        [
          proj(p.u0, p.v1, p.y1),
          proj(p.u1, p.v1, p.y1),
          proj(p.u1, p.v1, p.y0),
          proj(p.u0, p.v1, p.y0),
        ],
        shade(box.color, SHADE_LEFT * j),
        alpha
      );
    }
    if (showU) {
      face(
        [
          proj(p.u1, p.v0, p.y1),
          proj(p.u1, p.v1, p.y1),
          proj(p.u1, p.v1, p.y0),
          proj(p.u1, p.v0, p.y0),
        ],
        shade(box.color, SHADE_RIGHT * j),
        alpha
      );
    }
    if (showUp) {
      face(
        [
          proj(p.u0, p.v0, p.y1),
          proj(p.u1, p.v0, p.y1),
          proj(p.u1, p.v1, p.y1),
          proj(p.u0, p.v1, p.y1),
        ],
        shade(box.top ?? box.color, SHADE_TOP * j),
        alpha
      );
    }
  }

  // Pins: a stalk + head over everything, so markers survive occlusion.
  for (const pin of input.pins ?? []) {
    const [u, v] = toView(cam, pin.x, pin.z);
    const [bx, by] = proj(u, v, pin.y);
    const len = (pin.height ?? 2.5) * H;
    const r = Math.max(4, T * 0.28);
    cv.fillRect(bx - 1.5, by - len, 3, len, [0, 0, 0]);
    cv.fillRect(bx - 0.5, by - len, 1, len, pin.color);
    cv.fillCircle(bx, by - len, r + 1.5, [0, 0, 0]);
    cv.fillCircle(bx, by - len, r, pin.color);
  }

  // Title + 4-way compass rose (N bright) in the top-right corner.
  cv.text(8, 8, input.title, INK, FONT_SCALE);
  const ccx = width - 52;
  const ccy = top + 40;
  const L = 22;
  cv.fillCircle(ccx, ccy, L + 18, [0, 0, 0], 0.35);
  const arms: Array<[number, number, string]> = [
    [0, 1, "S"],
    [-1, 0, "W"],
    [1, 0, "E"],
    [0, -1, "N"],
  ];
  for (const [dx, dz, letter] of arms) {
    const [du, dv] = toView(cam, dx, dz);
    let sx = du - dv;
    let sy = (du + dv) / 2;
    const len = Math.hypot(sx, sy) || 1;
    sx /= len;
    sy /= len;
    const c = letter === "N" ? INK : mix(INK, BG, 0.5);
    const w = letter === "N" ? 1 : 0;
    for (let o = -w; o <= w; o++)
      cv.line(
        ccx - sy * o,
        ccy + sx * o,
        ccx + sx * L - sy * o,
        ccy + sy * L + sx * o,
        c
      );
    const tx = ccx + sx * (L + 9) - Canvas.textWidth(letter, FONT_SCALE) / 2;
    const ty = ccy + sy * (L + 9) - th / 2;
    cv.text(Math.round(tx), Math.round(ty), letter, c, FONT_SCALE);
  }

  return { title: input.title, png: cv.toPng(), width, height };
}
