/**
 * Labelled 2D grid image: one colored square per cell (a top-down map
 * column, or one facade cell of an elevation), world-coordinate tick
 * labels on the top and left margins with faint grid lines, and entity /
 * player markers drawn on top.
 *
 * The caller supplies per-cell colors (already shaded); this module only
 * does layout, labelling and markers.
 */

import { Canvas, RGB, shade } from "./canvas.js";

export type MarkerKind = "self" | "player" | "hostile" | "passive" | "item";

export interface GridMarker {
  /** Fractional cell coordinates of the marker centre (cell i spans [i, i+1)). */
  col: number;
  row: number;
  kind: MarkerKind;
  /** Screen-space facing direction (unit-ish) for `self`. */
  heading?: { dx: number; dy: number };
}

export interface GridAxis {
  /** Axis name shown in the corner, e.g. "X". */
  name: string;
  /** World coordinate of cell 0. */
  origin: number;
  /** World units per cell along the screen axis (negative = decreasing). */
  step: number;
}

export interface GridImageInput {
  cols: number;
  rows: number;
  /** Shaded color for a cell, or null for "no data" (drawn hatched). */
  color: (col: number, row: number) => RGB | null;
  title: string;
  xAxis: GridAxis;
  yAxis: GridAxis;
  markers?: GridMarker[];
  /** Inclusive cell rectangles, used to label observed candidates and proposed lots. */
  regions?: Array<{
    col: number;
    row: number;
    col2: number;
    row2: number;
    label: string;
    color?: RGB;
  }>;
  /** Draw a north arrow (top-down maps). */
  northUp?: boolean;
  /** Longest image edge budget for the cell area, in px (default 800). */
  maxPx?: number;
}

export interface RenderedImage {
  title: string;
  png: Uint8Array;
  width: number;
  height: number;
}

const BG: RGB = [24, 24, 28];
const INK: RGB = [232, 232, 232];
const FONT_SCALE = 2;
const TICK_STEPS = [1, 2, 4, 5, 8, 10, 16, 20, 32, 50, 64, 100, 128, 256, 512];

export const MARKER_COLORS: Record<MarkerKind, RGB> = {
  self: [255, 255, 255],
  player: [70, 140, 255],
  hostile: [235, 35, 35],
  passive: [255, 214, 0],
  item: [0, 225, 255],
};

/**
 * Cells that get a tick label: the cell on (or first past) each multiple of
 * `every`, in the axis' direction of travel — so a decreasing axis labels
 * 72, 70, 68… rather than the odd cell after each crossing.
 */
function tickCells(axis: GridAxis, n: number, every: number): number[] {
  const out: number[] = [];
  const round = axis.step < 0 ? Math.ceil : Math.floor;
  let prev: number | null = null;
  for (let i = 0; i < n; i++) {
    const w = axis.origin + i * axis.step;
    const bucket = round(w / every);
    if (prev === null ? w % every === 0 : bucket !== prev) out.push(i);
    prev = bucket;
  }
  return out;
}

function pickTickEvery(axis: GridAxis, cellPx: number, minPx: number): number {
  const perCell = Math.max(1, Math.abs(axis.step));
  for (const every of TICK_STEPS) {
    if (every < perCell) continue;
    if ((every / perCell) * cellPx >= minPx) return every;
  }
  return TICK_STEPS[TICK_STEPS.length - 1]!;
}

function worldAt(axis: GridAxis, i: number): number {
  return axis.origin + i * axis.step;
}

function drawMarker(
  cv: Canvas,
  cx: number,
  cy: number,
  m: GridMarker,
  cellPx: number
): void {
  const base = Math.max(3, cellPx * 0.45);
  const color = MARKER_COLORS[m.kind];
  if (m.kind === "self") {
    const r = Math.max(4, cellPx * 0.7);
    if (m.heading) {
      const len = Math.hypot(m.heading.dx, m.heading.dy) || 1;
      const dx = m.heading.dx / len;
      const dy = m.heading.dy / len;
      const tri = (s: number): Array<[number, number]> => [
        [cx + dx * r * 2.4 * s, cy + dy * r * 2.4 * s],
        [cx - dy * r * s, cy + dx * r * s],
        [cx + dy * r * s, cy - dx * r * s],
      ];
      cv.fillPolygon(tri(1.25), [0, 0, 0]);
      cv.fillPolygon(tri(1), color);
    }
    cv.fillCircle(cx, cy, r + 1.5, [0, 0, 0]);
    cv.fillCircle(cx, cy, r, color);
    cv.fillCircle(cx, cy, Math.max(1.5, r * 0.35), [235, 35, 35]);
    return;
  }
  const r = m.kind === "item" ? Math.max(2, base * 0.7) : base;
  const ring: RGB = m.kind === "player" ? [255, 255, 255] : [0, 0, 0];
  cv.fillCircle(cx, cy, r + 1.2, ring);
  cv.fillCircle(cx, cy, r, color);
}

export function renderGridImage(input: GridImageInput): RenderedImage {
  const { cols, rows, xAxis, yAxis } = input;
  const maxPx = input.maxPx ?? 800;
  const cellPx = Math.max(
    1,
    Math.min(28, Math.floor(maxPx / Math.max(cols, rows, 1)))
  );

  const th = Canvas.textHeight(FONT_SCALE);
  const yLabels = Array.from({ length: rows }, (_, r) =>
    String(worldAt(yAxis, r))
  );
  const corner = `${xAxis.name}/${yAxis.name}`;
  const yLabelW = Math.max(
    Canvas.textWidth(corner, FONT_SCALE) - 6,
    ...yLabels.map((s) => Canvas.textWidth(s, FONT_SCALE))
  );
  const left = yLabelW + 14;
  const top = 8 + th + 10 + th + 8;
  const gridW = cols * cellPx;
  const gridH = rows * cellPx;
  const titleW = Canvas.textWidth(input.title, FONT_SCALE) + 16;
  const width = Math.max(left + gridW + 10, titleW, 160);
  const height = top + gridH + 10;
  const cv = new Canvas(width, height, BG);

  // Cells.
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const col = input.color(c, r);
      const x0 = left + c * cellPx;
      const y0 = top + r * cellPx;
      if (col) {
        cv.fillRect(x0, y0, cellPx, cellPx, col);
      } else {
        for (let py = 0; py < cellPx; py++)
          for (let px = 0; px < cellPx; px++)
            cv.pixel(
              x0 + px,
              y0 + py,
              (x0 + px + y0 + py) % 6 < 3 ? [52, 52, 58] : [38, 38, 44]
            );
      }
    }
  }

  // Grid lines + tick labels.
  const xEvery = pickTickEvery(xAxis, cellPx, 64);
  const yEvery = pickTickEvery(yAxis, cellPx, th + 12);
  const labelY = top - th - 6;
  let lastLabelEnd = -Infinity;
  for (const c of tickCells(xAxis, cols, xEvery)) {
    const x = left + c * cellPx;
    if (c > 0) cv.fillRect(x, top, 1, gridH, [0, 0, 0], 0.28);
    cv.fillRect(x, top - 4, 1, 4, INK);
    const text = String(worldAt(xAxis, c));
    const tw = Canvas.textWidth(text, FONT_SCALE);
    const tx = Math.min(
      width - tw - 2,
      Math.max(left, x + cellPx / 2 - tw / 2)
    );
    if (tx > lastLabelEnd + 6) {
      cv.text(Math.round(tx), labelY, text, INK, FONT_SCALE);
      lastLabelEnd = tx + tw;
    }
  }
  let lastLabelBottom = -Infinity;
  for (const r of tickCells(yAxis, rows, yEvery)) {
    const y = top + r * cellPx;
    if (r > 0) cv.fillRect(left, y, gridW, 1, [0, 0, 0], 0.28);
    cv.fillRect(left - 4, y, 4, 1, INK);
    const text = String(worldAt(yAxis, r));
    const ty = Math.round(y + cellPx / 2 - th / 2);
    if (ty > lastLabelBottom + 4) {
      cv.text(
        left - 8 - Canvas.textWidth(text, FONT_SCALE),
        Math.max(top, ty),
        text,
        INK,
        FONT_SCALE
      );
      lastLabelBottom = ty + th;
    }
  }

  // Title row + axis names in the corner.
  cv.text(8, 8, input.title, INK, FONT_SCALE);
  // "X/Z" = columns are labelled in X, rows in Z.
  cv.text(4, labelY, corner, shade(INK, 0.6), FONT_SCALE);
  if (input.northUp) {
    const nx = width - 40;
    const ny = 8;
    cv.fillPolygon(
      [
        [nx + 7, ny],
        [nx + 14, ny + 12],
        [nx, ny + 12],
      ],
      INK
    );
    cv.text(nx + 16, ny + 2, "N", INK, FONT_SCALE);
  }
  // Frame.
  cv.fillRect(left - 1, top - 1, gridW + 2, 1, [0, 0, 0]);
  cv.fillRect(left - 1, top + gridH, gridW + 2, 1, [0, 0, 0]);
  cv.fillRect(left - 1, top - 1, 1, gridH + 2, [0, 0, 0]);
  cv.fillRect(left + gridW, top - 1, 1, gridH + 2, [0, 0, 0]);

  // Regions are annotations, not inferred blocks. Clip them to the map.
  for (const r of input.regions ?? []) {
    const c0 = Math.max(0, r.col);
    const r0 = Math.max(0, r.row);
    const c1 = Math.min(cols, r.col2 + 1);
    const r1 = Math.min(rows, r.row2 + 1);
    if (c0 >= c1 || r0 >= r1) continue;
    const x = left + c0 * cellPx;
    const y = top + r0 * cellPx;
    const w = (c1 - c0) * cellPx;
    const h = (r1 - r0) * cellPx;
    const color = r.color ?? [255, 220, 80];
    cv.fillRect(x, y, w, 2, color);
    cv.fillRect(x, y + h - 2, w, 2, color);
    cv.fillRect(x, y, 2, h, color);
    cv.fillRect(x + w - 2, y, 2, h, color);
    const label = r.label.slice(0, Math.max(0, Math.floor((w - 6) / 6)));
    cv.fillRect(x + 2, y + 2, Canvas.textWidth(label) + 4, 11, BG);
    cv.text(x + 4, y + 4, label, color);
  }

  // Markers last so they sit over grid lines.
  const order: MarkerKind[] = ["item", "passive", "hostile", "player", "self"];
  const markers = [...(input.markers ?? [])].sort(
    (a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)
  );
  for (const m of markers) {
    if (m.col < 0 || m.row < 0 || m.col > cols || m.row > rows) continue;
    drawMarker(cv, left + m.col * cellPx, top + m.row * cellPx, m, cellPx);
  }

  return { title: input.title, png: cv.toPng(), width, height };
}
