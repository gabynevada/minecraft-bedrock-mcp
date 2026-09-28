/** Small schematic models, not Minecraft skins or resource-pack geometry. */
import type { RGB } from "./canvas.js";
import type { SceneEntity } from "./views.js";
import type { IsoBox } from "./iso-image.js";

export interface ModelPart {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  color: RGB;
}
export interface EntityModel {
  parts: ModelPart[];
  yaw: number;
  height: number;
  generic: boolean;
}
const DYES: RGB[] = [
  [240, 240, 240],
  [249, 128, 29],
  [199, 78, 189],
  [58, 179, 218],
  [254, 216, 61],
  [128, 199, 31],
  [243, 139, 170],
  [71, 79, 82],
  [157, 157, 151],
  [22, 156, 156],
  [137, 50, 184],
  [60, 68, 170],
  [131, 84, 50],
  [94, 124, 22],
  [176, 46, 38],
  [29, 29, 33],
];
const DARK: RGB = [35, 35, 39];
const PALE: RGB = [205, 201, 181];

function material(id: string | undefined, fallback: RGB): RGB {
  if (!id) return fallback;
  if (id.includes("diamond")) return [68, 218, 211];
  if (id.includes("netherite")) return [73, 62, 68];
  if (id.includes("gold")) return [244, 199, 61];
  if (id.includes("iron") || id.includes("chainmail")) return [190, 197, 205];
  if (id.includes("leather") || id.includes("wood")) return [130, 82, 47];
  if (id.includes("stone")) return [134, 139, 142];
  if (id.includes("turtle")) return [61, 135, 69];
  return fallback;
}

export function entityModel(e: SceneEntity): EntityModel {
  const t = e.typeId.replace(/^minecraft:/, "");
  const parts: ModelPart[] = [];
  const add = (
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: RGB
  ) =>
    parts.push({
      x0: x - w / 2,
      x1: x + w / 2,
      y0: y,
      y1: y + h,
      z0: z - d / 2,
      z1: z + d / 2,
      color,
    });
  const eyes = (y: number, z: number, w = 0.11, color = DARK) => {
    add(-w, y, z, 0.07, 0.075, 0.025, color);
    add(w, y, z, 0.07, 0.075, 0.025, color);
  };
  let height: number;
  let generic = false;
  const eq = e.visual?.equipment ?? {};
  const humanoid =
    /^(player|zombie|husk|drowned|skeleton|stray|wither_skeleton|villager(_v2)?|zombie_villager(_v2)?|pillager|witch|enderman)$/.test(
      t
    );
  if (humanoid) {
    const skeleton = t.includes("skeleton") || t === "stray";
    const villager = t.includes("villager") || t === "witch";
    const ender = t === "enderman";
    height = ender ? 2.9 : 1.8;
    const skin: RGB = ender
      ? [30, 27, 35]
      : skeleton
        ? PALE
        : t === "player"
          ? [155, 161, 174]
          : villager
            ? [163, 120, 87]
            : [88, 145, 73];
    const shirt: RGB = ender
      ? skin
      : skeleton
        ? skin
        : villager
          ? [124, 83, 57]
          : t === "player"
            ? [101, 118, 149]
            : [48, 139, 139];
    const legs: RGB = ender || skeleton ? skin : [71, 73, 109];
    const legH = ender ? 1.35 : 0.7;
    const bodyH = ender ? 1 : 0.6;
    add(
      0,
      legH,
      0,
      skeleton ? 0.34 : 0.5,
      bodyH,
      0.25,
      material(eq.chest, shirt)
    );
    for (const x of [-0.14, 0.14]) {
      add(
        x,
        0,
        0,
        skeleton || ender ? 0.1 : 0.22,
        legH,
        0.23,
        material(eq.legs, legs)
      );
      if (eq.feet) add(x, 0, 0.025, 0.24, 0.22, 0.29, material(eq.feet, DARK));
    }
    for (const x of [-0.36, 0.36])
      add(
        x,
        ender ? 0.85 : 0.65,
        0,
        skeleton || ender ? 0.1 : 0.19,
        ender ? 1.5 : 0.65,
        0.23,
        material(eq.chest, skin)
      );
    add(0, legH + bodyH, 0, 0.5, height - legH - bodyH, 0.5, skin);
    eyes(height - 0.23, 0.258, 0.13, ender ? [191, 97, 226] : DARK);
    if (villager) add(0, height - 0.36, 0.31, 0.13, 0.24, 0.2, skin);
    if (eq.head) {
      const helmet = material(eq.head, DARK);
      add(0, height - 0.1, 0, 0.55, 0.12, 0.55, helmet);
      add(0, height - 0.48, -0.25, 0.55, 0.4, 0.06, helmet);
      for (const x of [-0.25, 0.25])
        add(x, height - 0.48, 0, 0.06, 0.4, 0.55, helmet);
    }
    // Neutral player mannequin: do not imply knowledge of a custom skin.
    generic = t === "player";
  } else if (t === "creeper") {
    height = 1.7;
    const green: RGB = [83, 158, 58];
    add(0, 0.35, 0, 0.45, 0.8, 0.32, green);
    add(0, 1.15, 0, 0.58, 0.55, 0.55, green);
    for (const x of [-0.2, 0.2])
      for (const z of [-0.2, 0.2]) add(x, 0, z, 0.24, 0.35, 0.26, green);
    eyes(1.46, 0.283, 0.15);
    add(0, 1.26, 0.286, 0.16, 0.18, 0.03, DARK);
  } else if (t === "spider" || t === "cave_spider") {
    height = 0.85;
    const body: RGB = t === "spider" ? [65, 48, 41] : [38, 82, 82];
    add(0, 0.3, -0.25, 0.75, 0.5, 0.8, body);
    add(0, 0.32, 0.4, 0.5, 0.4, 0.5, body);
    for (const x of [-0.58, 0.58])
      for (const z of [-0.55, -0.2, 0.15, 0.5])
        add(x, 0.15, z, 0.55, 0.12, 0.12, body);
    eyes(0.53, 0.66, 0.14, [222, 42, 37]);
  } else if (t === "slime" || t === "magma_cube") {
    height = 1;
    add(0, 0, 0, 1, 1, 1, t === "slime" ? [107, 180, 76] : [104, 48, 31]);
    eyes(0.65, 0.51, 0.22);
  } else if (t === "chicken") {
    height = 0.75;
    add(0, 0.15, 0, 0.4, 0.35, 0.5, PALE);
    add(0, 0.46, 0.2, 0.24, 0.29, 0.25, PALE);
    add(0, 0.51, 0.38, 0.18, 0.1, 0.18, [226, 172, 41]);
    add(0, 0.42, 0.33, 0.12, 0.1, 0.1, [186, 43, 35]);
    for (const x of [-0.12, 0.12])
      add(x, 0, 0, 0.06, 0.18, 0.06, [226, 172, 41]);
    eyes(0.65, 0.333, 0.065);
  } else if (/^(cow|mooshroom|sheep|pig|wolf|cat|horse|donkey)$/.test(t)) {
    height =
      t === "cat"
        ? 0.7
        : t === "wolf"
          ? 0.85
          : t === "pig"
            ? 0.9
            : t === "horse" || t === "donkey"
              ? 1.6
              : 1.3;
    const color: RGB =
      t === "pig"
        ? [224, 145, 156]
        : t === "sheep"
          ? e.visual?.sheared
            ? [181, 158, 135]
            : (DYES[e.visual?.color ?? 0] ?? PALE)
          : t === "wolf"
            ? [175, 179, 178]
            : t === "mooshroom"
              ? [164, 44, 36]
              : [117, 80, 53];
    const h = height;
    add(0, 0.32 * h, -0.05, 0.65 * h, 0.5 * h, 0.85 * h, color);
    add(
      0,
      0.57 * h,
      0.47 * h,
      0.42 * h,
      0.43 * h,
      0.4 * h,
      t === "sheep" ? [161, 142, 120] : color
    );
    for (const x of [-0.23, 0.23])
      for (const z of [-0.33, 0.32])
        add(x * h, 0, z * h, 0.14 * h, 0.4 * h, 0.16 * h, color);
    eyes(0.81 * h, 0.68 * h, 0.1 * h);
    if (t === "cow" || t === "mooshroom") {
      add(-0.33 * h, 0.52 * h, -0.1 * h, 0.025, 0.22 * h, 0.4 * h, PALE);
      for (const x of [-0.2, 0.2])
        add(x * h, 0.92 * h, 0.43 * h, 0.09 * h, 0.15 * h, 0.09 * h, PALE);
    }
    if (t === "pig")
      add(0, 0.66 * h, 0.7 * h, 0.24 * h, 0.15 * h, 0.1 * h, [190, 112, 123]);
    if (t === "cat" || t === "wolf")
      for (const x of [-0.14, 0.14])
        add(x * h, 0.94 * h, 0.44 * h, 0.13 * h, 0.16 * h, 0.12 * h, color);
  } else {
    // Unknown entity: intentionally generic silhouette, paired with its real type label.
    height = e.visual?.height ?? 0.7;
    generic = true;
    const w = e.visual?.width ?? 0.6;
    add(0, 0, 0, w, height, w, [146, 154, 172]);
  }
  if (humanoid)
    for (const hand of ["mainhand", "offhand"] as const) {
      const item = eq[hand];
      if (!item) continue;
      const x = hand === "mainhand" ? -0.4 : 0.4;
      const c = material(item, [154, 125, 78]);
      if (item.endsWith("_sword")) {
        add(x, 0.55, 0.27, 0.065, 0.7, 0.065, c);
        add(x, 0.6, 0.27, 0.26, 0.07, 0.08, [106, 81, 49]);
      } else if (item.endsWith("_pickaxe") || item.endsWith("_axe")) {
        add(x, 0.55, 0.27, 0.06, 0.6, 0.06, [117, 84, 49]);
        add(x, 1.08, 0.27, 0.36, 0.1, 0.1, c);
      } else if (item.endsWith("shield"))
        add(x, 0.52, 0.32, 0.43, 0.65, 0.08, [134, 105, 65]);
      else add(x, 0.55, 0.3, 0.22, 0.28, 0.22, c);
    }
  // Native height captures babies/size variants; absent metadata uses known defaults.
  const target = e.visual?.height;
  const scale =
    target && Number.isFinite(target) && target > 0
      ? Math.min(8, target / height)
      : e.visual?.baby
        ? 0.5
        : 1;
  for (const p of parts)
    for (const k of ["x0", "x1", "y0", "y1", "z0", "z1"] as const)
      p[k] *= scale;
  return {
    parts,
    yaw: ((e.visual?.yaw ?? 0) * Math.PI) / 180,
    height: height * scale,
    generic,
  };
}

/** Oriented model cuboids shared by first-person and isometric views. */
export function entityIsoBoxes(
  e: SceneEntity,
  scale = 1,
  origin = { x: 0, y: 0, z: 0 }
): IsoBox[] {
  const m = entityModel(e),
    c = Math.cos(m.yaw),
    s = Math.sin(m.yaw);
  return m.parts.map((p) => {
    const x = (p.x0 + p.x1) / 2,
      z = (p.z0 + p.z1) / 2;
    const cx = (e.x + x * c - z * s - origin.x) / scale;
    const cz = (e.z + x * s + z * c - origin.z) / scale;
    const cy = (e.y + (p.y0 + p.y1) / 2 - origin.y) / scale;
    return {
      cx,
      cy,
      cz,
      x0: cx - (p.x1 - p.x0) / 2 / scale,
      x1: cx + (p.x1 - p.x0) / 2 / scale,
      y0: (e.y + p.y0 - origin.y) / scale,
      y1: (e.y + p.y1 - origin.y) / scale,
      z0: cz - (p.z1 - p.z0) / 2 / scale,
      z1: cz + (p.z1 - p.z0) / 2 / scale,
      color: p.color,
      yaw: m.yaw,
    };
  });
}

/** Slab intersection in entity-local coordinates. Returns distance and face lighting. */
export function hitPart(
  p: ModelPart,
  o: { x: number; y: number; z: number },
  d: { x: number; y: number; z: number }
): { distance: number; light: number } | null {
  let near = -Infinity,
    far = Infinity,
    light = 1;
  for (const axis of ["x", "y", "z"] as const) {
    const lo = p[`${axis}0`],
      hi = p[`${axis}1`];
    if (Math.abs(d[axis]) < 1e-9) {
      if (o[axis] < lo || o[axis] > hi) return null;
      continue;
    }
    const a = (lo - o[axis]) / d[axis],
      b = (hi - o[axis]) / d[axis];
    const n = Math.min(a, b);
    if (n > near) {
      near = n;
      light = axis === "y" ? 1 : axis === "x" ? 0.72 : 0.88;
    }
    far = Math.min(far, Math.max(a, b));
    if (far < near) return null;
  }
  return far <= 0.02 ? null : { distance: Math.max(0.02, near), light };
}
