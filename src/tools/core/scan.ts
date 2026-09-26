import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { withLoadedRegion } from "../../utils/integration/ensure-loaded.js";
import { optimizeBlocks, Position } from "../../utils/block-optimizer.js";
import { SCAN_LIMITS } from "../../utils/constants/scan-limits.js";
import { renderVolume } from "../../utils/render/volume-ascii.js";
import {
  renderHeightmap,
  HeightmapColumn,
} from "../../utils/render/heightmap-ascii.js";
import {
  renderTerrainViews,
  renderVoxelViews,
  entityKind,
  facingName,
  markerLegend,
  viewCaption,
  toToolImages,
  TERRAIN_VIEWS,
  VOXEL_VIEWS,
  RenderedImage,
  SceneEntity,
  ScenePlayer,
} from "../../utils/render/views.js";
import type { MarkerKind } from "../../utils/render/grid-image.js";

/** Most images one scan call may return (each costs ~0.5–1k tokens). */
const MAX_VIEWS = 4;

/** Keep only known view names (deduped, capped); fall back to `def`. */
function pickViews<T extends string>(
  requested: unknown,
  allowed: readonly T[],
  def: T[]
): { views: T[]; ignored: string[] } {
  if (!Array.isArray(requested) || requested.length === 0)
    return { views: def, ignored: [] };
  const views: T[] = [];
  const ignored: string[] = [];
  for (const v of requested) {
    const name = String(v) as T;
    if (!allowed.includes(name)) ignored.push(String(v));
    else if (!views.includes(name) && views.length < MAX_VIEWS)
      views.push(name);
  }
  return { views: views.length ? views : def, ignored };
}

/** "Images (attached below):" block — one caption line per image + legend. */
function describeImages(
  images: RenderedImage[],
  captions: string[],
  kinds: Set<MarkerKind>,
  ignored: string[]
): string {
  if (images.length === 0) return "";
  const lines = images.map(
    (img, i) =>
      `  [${i + 1}] ${img.title} (${img.width}×${img.height}) — ${captions[i] ?? ""}`
  );
  const legend = markerLegend(kinds);
  return (
    `\nImages (attached below):\n${lines.join("\n")}` +
    (legend ? `\n  Markers: ${legend}` : "") +
    (ignored.length ? `\n  Ignored unknown views: ${ignored.join(", ")}` : "")
  );
}

/** "3 cow, 1 zombie, Steve (player)" — grouped entity summary. */
function summarizeEntities(
  entities: SceneEntity[],
  truncated: boolean
): string {
  if (entities.length === 0) return "none";
  const counts = new Map<string, number>();
  const players: string[] = [];
  for (const e of entities) {
    const t = e.typeId.replace(/^minecraft:/, "");
    if (t === "player") players.push(e.name || "player");
    else counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(
      ([t, n]) => `${n} ${t}${entityKind(t) === "hostile" ? "(hostile)" : ""}`
    );
  for (const p of players) parts.push(`${p} (player)`);
  return parts.join(", ") + (truncated ? " … (truncated at 64)" : "");
}

/**
 * Area-understanding tool.
 *
 * Bedrock exposes no bulk block-read, so this tool reads the world with the
 * only cheap primitives available:
 *
 *  - `heightmap` — `getTopSolidBlock` per column (1 call/column). Cheap.
 *    Returns the surface-Y grid: footprint, extent, roofline. RUN THIS FIRST.
 *  - `column`    — non-destructive vertical readback of one x/z column.
 *  - `probe`     — non-destructive voxel readback of a bounded box. Output is
 *    schematic-compatible (palette+size+voxels and an optimized regions form)
 *    so it round-trips straight back into the `schematic` tool, plus a rich
 *    `cells` list carrying each block's permutation states.
 *
 * Readback uses the scripting block-query path (`Dimension.getBlock`): one
 * structural call per cell, no commands, full block state captured. It is
 * NON-DESTRUCTIVE (never writes).
 *
 * `palette` is optional and advisory: if supplied it filters the output to
 * blocks of interest (cells outside it are treated as skip/unknown); if
 * omitted, every non-air cell is reported with its real block id and states.
 */
export class ScanTool extends BaseTool {
  readonly name = "scan";
  readonly description =
    "See and understand an existing area. heightmap and structure return rendered PNG IMAGES by default (real block colors, you + nearby mobs marked, world-coordinate axis labels) plus a compact text summary. Actions: heightmap(cheap surface sweep — run first: top-down hillshaded color map; views:['iso'] for a 3D terrain view; lists surface materials and entities), column(non-destructive vertical readback of one x/z column), probe(bounded non-destructive voxel readback; output feeds straight into the `schematic` tool and includes per-cell block states; image:true adds a render), structure(probe a box around the player or a point and 'see' a building: 3D ISO image + SUMMARY + ASCII CROSS-SECTION — flags windows/doors/holes by wall and warns when the build exceeds the probe box; views adds top/plan and north/south/east/west elevations from the SAME probe (up to 4 images, no re-scan), cut_y slices the build to show a floor plan / interior; detail:true adds ASCII per-level FLOOR PLANS; coarse:2-3 for a low-res whole-building pass). Use images to check shape, symmetry, orientation and 'does it look right' after building. If you can't see images, pass image:false for ASCII maps. Uses the scripting block-query path (no commands); captures full block state. palette is optional — supply it to filter to blocks of interest.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Scan action to perform",
        enum: ["heightmap", "column", "probe", "structure", "sequence"],
      },
      x: {
        type: "number",
        description:
          "Min/start X (heightmap/column/probe); structure: center X (defaults to the player)",
      },
      y: {
        type: "number",
        description:
          "Min Y (probe); start Y (column); structure: center Y (defaults to the player)",
      },
      z: {
        type: "number",
        description:
          "Min/start Z (heightmap/column/probe); structure: center Z (defaults to the player)",
      },
      x2: { type: "number", description: "Max X coordinate (heightmap/probe)" },
      y2: { type: "number", description: "Max Y (probe); end Y (column)" },
      z2: { type: "number", description: "Max Z coordinate (heightmap/probe)" },
      y_max: {
        type: "number",
        description: "heightmap: Y to start scanning down from (default 320)",
        minimum: -64,
        maximum: 320,
      },
      radius: {
        type: "number",
        description:
          "structure: horizontal half-extent of the probe box around the center (default 8). The render auto-crops back to the building.",
        minimum: 2,
        maximum: 24,
      },
      up: {
        type: "number",
        description:
          "structure: blocks to probe ABOVE the center (default 10 — covers walls + roof)",
        minimum: 1,
        maximum: 40,
      },
      down: {
        type: "number",
        description:
          "structure: blocks to probe BELOW the center (default 3 — covers the floor)",
        minimum: 0,
        maximum: 40,
      },
      coarse: {
        type: "number",
        description:
          "structure: sample every Nth block (default 1=full res). Use 2-3 for a low-res whole-building pass that fits the cell cap when radius is large; then re-scan a wing at coarse 1.",
        minimum: 1,
        maximum: 4,
      },
      detail: {
        type: "boolean",
        description:
          "structure: include the full per-Y FLOOR PLANS (verbose). Default false — returns only the SUMMARY + CROSS-SECTION to stay token-light.",
      },
      image: {
        type: "boolean",
        description:
          "Attach PNG render(s). Default true for heightmap/structure, false for probe. Pass false for text-only ASCII output (e.g. if your client doesn't show images).",
      },
      views: {
        type: "array",
        description:
          "Images to render (max 4; one scan feeds all of them). heightmap: top (default — hillshaded map with you + entities) | iso|iso_se|iso_sw|iso_ne|iso_nw (3D terrain). structure/probe: iso (default, = iso_se: camera SE looking NW) | iso_sw|iso_ne|iso_nw | top (roof view; with cut_y a floor plan) | north|south|east|west (elevation of that face, camera standing on that side).",
        items: {
          type: "string",
          description: "View name",
          enum: [...VOXEL_VIEWS],
        },
      },
      cut_y: {
        type: "number",
        description:
          "structure/probe images: remove everything above this Y — an iso cutaway or top-down floor plan through a storey. Use the storey's floor-block Y + 2 so walls, windows and doorways show.",
        minimum: -64,
        maximum: 320,
      },
      ascii: {
        type: "boolean",
        description:
          "heightmap: also include the ASCII relief/material maps alongside the image (always included when image:false).",
      },
      palette: {
        type: "array",
        description:
          "Optional advisory filter (probe/column): if supplied, only these block ids are reported (others become skip/unknown); if omitted, every non-air block is reported.",
        items: { type: "string", description: "Block id" },
      },
      steps: {
        type: "array",
        description:
          'Array of scan actions for sequence. Each step has a "type" field and relevant parameters.',
      },
    },
    required: ["action"],
  };

  async execute(args: {
    action: string;
    x?: number;
    y?: number;
    z?: number;
    x2?: number;
    y2?: number;
    z2?: number;
    y_max?: number;
    radius?: number;
    up?: number;
    down?: number;
    coarse?: number;
    detail?: boolean;
    image?: boolean;
    views?: string[];
    cut_y?: number;
    ascii?: boolean;
    palette?: string[];
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    try {
      const { action } = args;
      let result: ToolCallData;
      let message: string;
      let images: RenderedImage[] = [];

      switch (action) {
        case "heightmap": {
          if (
            args.x === undefined ||
            args.z === undefined ||
            args.x2 === undefined ||
            args.z2 === undefined
          ) {
            return this.createErrorResponse("heightmap requires x, z, x2, z2");
          }
          const r = await this.heightmap(
            args.x,
            args.z,
            args.x2,
            args.z2,
            args.y_max ?? 320
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          const { bounds, columns } = r.data;
          const wantImage = args.image !== false;
          // Mark the player if within bounds. Optional — skipped silently.
          const player = await this.scenePlayer();
          const inBounds = (p: { x: number; z: number }) =>
            p.x >= bounds.x &&
            p.x < bounds.x2 + 1 &&
            p.z >= bounds.z &&
            p.z < bounds.z2 + 1;
          const you = player && inBounds(player) ? player : null;

          let yMin = Infinity;
          let yMax = -Infinity;
          for (const c of columns) {
            if (c.y === null) continue;
            yMin = Math.min(yMin, c.y);
            yMax = Math.max(yMax, c.y);
          }
          const yRange = yMin === Infinity ? null : { min: yMin, max: yMax };

          let entities: SceneEntity[] = [];
          let entitiesTruncated = false;
          let captions: string[] = [];
          let ignored: string[] = [];
          if (wantImage) {
            const w = bounds.x2 - bounds.x + 1;
            const d = bounds.z2 - bounds.z + 1;
            const cy = yRange ? (yRange.min + yRange.max) / 2 : (you?.y ?? 64);
            const q = await this.sceneEntities(
              { x: bounds.x + w / 2, y: cy, z: bounds.z + d / 2 },
              Math.hypot(
                w / 2,
                d / 2,
                (yRange ? (yRange.max - yRange.min) / 2 : 0) + 24
              ),
              inBounds
            );
            entities = this.withoutSelf(q.entities, you);
            entitiesTruncated = q.truncated;
            const picked = pickViews(args.views, TERRAIN_VIEWS, ["top"]);
            ignored = picked.ignored;
            images = renderTerrainViews({
              bounds,
              columns,
              views: picked.views,
              ...(you ? { player: you } : {}),
              entities,
            });
            captions = picked.views.map((v) =>
              viewCaption(v, "terrain", false)
            );
          }

          const surface = this.surfaceBreakdown(columns);
          const ascii =
            !wantImage || args.ascii === true
              ? renderHeightmap({
                  bounds,
                  columns,
                  ...(you
                    ? { player: { x: Math.floor(you.x), z: Math.floor(you.z) } }
                    : {}),
                })
              : null;
          // Raw columns are a token bomb (1681 columns ≈ 49k tokens) —
          // opt in with detail:true.
          result = {
            bounds,
            yRange,
            columnCount: columns.length,
            surface,
            ...(you ? { player: this.roundPos(you) } : {}),
            ...(wantImage
              ? {
                  entities: entities.map((e) => ({
                    type: e.typeId.replace(/^minecraft:/, ""),
                    ...(e.name ? { name: e.name } : {}),
                    ...this.roundPos(e),
                  })),
                }
              : {}),
            ...(args.detail === true ? { columns } : {}),
          };
          const kinds = new Set<MarkerKind>(
            entities.map((e) => entityKind(e.typeId))
          );
          if (you) kinds.add("self");
          message =
            `Heightmap ${columns.length} columns ` +
            `x ${bounds.x}..${bounds.x2} z ${bounds.z}..${bounds.z2} ` +
            `(y ${yRange ? `${yRange.min}–${yRange.max}` : "n/a"})\n` +
            `Surface: ${surface.map((m) => `${m.block} ${m.pct}%`).join(", ") || "none"}` +
            this.waterNote(columns) +
            (you
              ? `\nYou: (${this.fmtPos(you)})${you.yaw !== undefined ? ` facing ${facingName(you.yaw)}` : ""}`
              : "") +
            (wantImage
              ? `\nEntities: ${summarizeEntities(entities, entitiesTruncated)}`
              : "") +
            describeImages(images, captions, kinds, ignored) +
            (ascii ? `\n\n${ascii.relief}\n\n${ascii.material}` : "");
          break;
        }

        case "column": {
          if (
            args.x === undefined ||
            args.z === undefined ||
            args.y === undefined ||
            args.y2 === undefined
          ) {
            return this.createErrorResponse("column requires x, z, y, y2");
          }
          const r = await this.probeRegion(
            args.x,
            args.y,
            args.z,
            args.x,
            args.y2,
            args.z,
            args.palette
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          const cells = r.points.map((p) => ({
            y: p.y,
            block: p.block,
            states: p.states,
          }));
          result = {
            x: args.x,
            z: args.z,
            cells,
            stats: r.stats,
          };
          message = `Column scanned ${cells.length} cells, ${r.stats.matched} matched`;
          break;
        }

        case "probe": {
          if (
            args.x === undefined ||
            args.y === undefined ||
            args.z === undefined ||
            args.x2 === undefined ||
            args.y2 === undefined ||
            args.z2 === undefined
          ) {
            return this.createErrorResponse(
              "probe requires x, y, z, x2, y2, z2"
            );
          }
          const r = await this.probeRegion(
            args.x,
            args.y,
            args.z,
            args.x2,
            args.y2,
            args.z2,
            args.palette
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          result = this.toSchematicOutput(
            args.x,
            args.y,
            args.z,
            args.x2,
            args.y2,
            args.z2,
            r.points,
            r.stats
          );
          message = `Probed ${r.stats.cells} cells in ${r.stats.scanCalls} block-query calls; ${r.stats.matched} matched, ${r.stats.unknown} unknown`;
          if (args.image === true) {
            const minX = Math.min(args.x, args.x2);
            const minY = Math.min(args.y, args.y2);
            const minZ = Math.min(args.z, args.z2);
            const size: [number, number, number] = [
              Math.abs(args.x2 - args.x) + 1,
              Math.abs(args.y2 - args.y) + 1,
              Math.abs(args.z2 - args.z) + 1,
            ];
            const player = await this.scenePlayer();
            const you =
              player && this.insideBox(player, minX, minY, minZ, size)
                ? player
                : null;
            const picked = pickViews(args.views, VOXEL_VIEWS, ["iso"]);
            images = renderVoxelViews({
              origin: { x: minX, y: minY, z: minZ },
              size,
              cells: r.points.flatMap((p) =>
                p.block ? [{ ...p, block: p.block }] : []
              ),
              views: picked.views,
              ...(args.cut_y !== undefined ? { cutY: args.cut_y } : {}),
              ...(you ? { player: you } : {}),
            });
            message += describeImages(
              images,
              picked.views.map((v) =>
                viewCaption(v, "voxel", args.cut_y !== undefined)
              ),
              new Set<MarkerKind>(you ? ["self"] : []),
              picked.ignored
            );
          }
          break;
        }

        case "structure": {
          const center = await this.resolveCenter(args.x, args.y, args.z);
          if (!center.ok) return this.createErrorResponse(center.error);
          const radius = Math.round(args.radius ?? 8);
          const up = Math.round(args.up ?? 10);
          const down = Math.round(args.down ?? 3);
          const minX = center.x - radius;
          const maxX = center.x + radius;
          const minY = center.y - down;
          const maxY = center.y + up;
          const minZ = center.z - radius;
          const maxZ = center.z + radius;
          const coarse = Math.max(1, Math.round(args.coarse ?? 1));
          const detail = args.detail === true;
          const r = await this.probeRegion(
            minX,
            minY,
            minZ,
            maxX,
            maxY,
            maxZ,
            undefined,
            coarse
          );
          if (!r.ok) return this.createErrorResponse(r.error);
          const cells = r.points
            .filter((p) => p.block)
            .map((p) => ({
              x: p.x,
              y: p.y,
              z: p.z,
              block: p.block as string,
              states: p.states,
            }));
          const compact = (n: number) => Math.ceil(n / coarse);
          const rendered = renderVolume({
            origin: { x: minX, y: minY, z: minZ },
            size: [
              compact(maxX - minX + 1),
              compact(maxY - minY + 1),
              compact(maxZ - minZ + 1),
            ],
            cells,
            scale: coarse,
            includePlans: detail,
            ...(center.fromPlayer
              ? { player: { x: center.x, y: center.y, z: center.z } }
              : {}),
          });
          let imageText = "";
          if (args.image !== false) {
            const size: [number, number, number] = [
              compact(maxX - minX + 1),
              compact(maxY - minY + 1),
              compact(maxZ - minZ + 1),
            ];
            const player = await this.scenePlayer();
            const you =
              player &&
              this.insideBox(player, minX, minY, minZ, [
                maxX - minX + 1,
                maxY - minY + 1,
                maxZ - minZ + 1,
              ])
                ? player
                : null;
            const q = await this.sceneEntities(
              {
                x: center.x + 0.5,
                y: (minY + maxY + 1) / 2,
                z: center.z + 0.5,
              },
              Math.hypot(radius + 1, radius + 1, (maxY - minY + 1) / 2),
              (e) =>
                this.insideBox(e, minX, minY, minZ, [
                  maxX - minX + 1,
                  maxY - minY + 1,
                  maxZ - minZ + 1,
                ])
            );
            const entities = this.withoutSelf(q.entities, you);
            // Crop the render to the structure (+2 of context) so a big
            // probe box doesn't shrink the build to a speck.
            const bb = rendered.bbox;
            const picked = pickViews(args.views, VOXEL_VIEWS, ["iso"]);
            images = renderVoxelViews({
              origin: { x: minX, y: minY, z: minZ },
              size,
              scale: coarse,
              cells,
              views: picked.views,
              ...(bb
                ? {
                    crop: {
                      x0: bb.x0 - 2,
                      y0: bb.y0 - 2,
                      z0: bb.z0 - 2,
                      x1: bb.x1 + 2,
                      y1: bb.y1 + 2,
                      z1: bb.z1 + 2,
                    },
                  }
                : {}),
              ...(args.cut_y !== undefined ? { cutY: args.cut_y } : {}),
              ...(you ? { player: you } : {}),
              entities,
            });
            const kinds = new Set<MarkerKind>(
              entities.map((e) => entityKind(e.typeId))
            );
            if (you) kinds.add("self");
            imageText =
              (you
                ? `\nYou: (${this.fmtPos(you)})${you.yaw !== undefined ? ` facing ${facingName(you.yaw)}` : ""}`
                : "") +
              (entities.length
                ? `\nEntities in box: ${summarizeEntities(entities, q.truncated)}`
                : "") +
              describeImages(
                images,
                picked.views.map((v) =>
                  viewCaption(v, "voxel", args.cut_y !== undefined)
                ),
                kinds,
                picked.ignored
              );
          }
          // The rendered text goes in `message` only — duplicating it in
          // `data` would JSON-escape the grids into unreadable one-liners.
          result = {
            bbox: rendered.bbox,
            stats: r.stats,
            ...(rendered.clipped.length ? { clipped: rendered.clipped } : {}),
            ...(rendered.nextScan ? { nextScan: rendered.nextScan } : {}),
          };
          message =
            `Structure scan (${r.stats.cells} cells, ${r.stats.scanCalls} ` +
            `calls${coarse > 1 ? `, coarse ${coarse}×` : ""}).\n` +
            rendered.summary +
            imageText +
            `\n\n${rendered.section}` +
            (detail
              ? `\n\n${rendered.plans}`
              : "\n(detail:true adds ASCII per-level floor plans)");
          break;
        }

        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence action"
            );
          }
          return await this.executeSequence(args.steps as SequenceStep[]);

        default:
          return { success: false, message: `Unknown action: ${action}` };
      }

      return {
        success: true,
        message,
        data: {
          action,
          ...(result !== undefined ? { result } : {}),
          timestamp: Date.now(),
        },
        ...(images.length ? { images: toToolImages(images) } : {}),
      };
    } catch (error) {
      return {
        success: false,
        message: `Scan error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Resolve the `structure` scan center: explicit x/y/z if all given,
   * otherwise the block the local player's feet occupy.
   */
  private async resolveCenter(
    x?: number,
    y?: number,
    z?: number
  ): Promise<
    | { ok: false; error: string }
    | { ok: true; x: number; y: number; z: number; fromPlayer: boolean }
  > {
    if (x !== undefined && y !== undefined && z !== undefined) {
      return {
        ok: true,
        x: Math.round(x),
        y: Math.round(y),
        z: Math.round(z),
        fromPlayer: false,
      };
    }
    let player = this.world!.localPlayer;
    if (!player) {
      const players = await this.world!.getPlayers();
      player = players[0] ?? null;
    }
    if (!player) {
      return {
        ok: false,
        error:
          "No player found to center on. Pass explicit x, y, z, or connect a player.",
      };
    }
    const feet = await player.getLocation();
    return {
      ok: true,
      x: Math.floor(feet.x),
      y: Math.floor(feet.y),
      z: Math.floor(feet.z),
      fromPlayer: true,
    };
  }

  /**
   * The reference player's exact position + yaw for image markers, or null
   * if there's no player / the lookup fails. The pack reports the entity
   * location (feet), which is what the renderers expect.
   */
  private async scenePlayer(): Promise<ScenePlayer | null> {
    try {
      let player = this.world!.localPlayer;
      if (!player) {
        const players = await this.world!.getPlayers();
        player = players[0] ?? null;
      }
      if (!player) return null;
      const loc = await player.getLocation();
      let yaw: number | undefined;
      try {
        yaw = (await player.query()).yRot;
      } catch {
        /* facing is optional */
      }
      return {
        x: loc.x,
        y: loc.y,
        z: loc.z,
        ...(yaw !== undefined ? { yaw } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Entities near `center` (one scripting query, capped at 64 by the pack),
   * filtered to `keep`. Never throws — markers are a nice-to-have.
   */
  private async sceneEntities(
    center: { x: number; y: number; z: number },
    maxDistance: number,
    keep: (p: { x: number; y: number; z: number }) => boolean
  ): Promise<{ entities: SceneEntity[]; truncated: boolean }> {
    const none = { entities: [], truncated: false };
    if (typeof this.world?.entityOp !== "function") return none;
    try {
      const res = await this.world.entityOp({
        op: "query",
        location: center,
        maxDistance: Math.ceil(maxDistance),
      });
      if (res.statusCode < 0) return none;
      const data = (res.data ?? {}) as {
        entities?: Array<{
          typeId: string;
          location: { x: number; y: number; z: number };
          nameTag?: string;
        }>;
        truncated?: boolean;
      };
      const entities: SceneEntity[] = [];
      for (const e of data.entities ?? []) {
        const p = { x: e.location.x, y: e.location.y, z: e.location.z };
        if (!keep(p)) continue;
        entities.push({
          typeId: e.typeId,
          ...p,
          ...(e.nameTag ? { name: e.nameTag } : {}),
        });
      }
      return { entities, truncated: data.truncated === true };
    } catch {
      return none;
    }
  }

  /** Drop the reference player's own entity so it isn't marked twice. */
  private withoutSelf(
    entities: SceneEntity[],
    you: ScenePlayer | null
  ): SceneEntity[] {
    if (!you) return entities;
    return entities.filter(
      (e) =>
        !(
          e.typeId === "minecraft:player" &&
          Math.abs(e.x - you.x) < 0.5 &&
          Math.abs(e.y - you.y) < 2 &&
          Math.abs(e.z - you.z) < 0.5
        )
    );
  }

  private insideBox(
    p: { x: number; y: number; z: number },
    minX: number,
    minY: number,
    minZ: number,
    size: [number, number, number]
  ): boolean {
    return (
      p.x >= minX &&
      p.x < minX + size[0] &&
      p.y >= minY &&
      p.y < minY + size[1] &&
      p.z >= minZ &&
      p.z < minZ + size[2]
    );
  }

  /** Top surface blocks by share of columns (top 6, rest folded in "other"). */
  private surfaceBreakdown(
    columns: Array<{ blockName: string | null }>
  ): Array<{ block: string; pct: number }> {
    const counts = new Map<string, number>();
    let total = 0;
    for (const c of columns) {
      if (!c.blockName) continue;
      const b = c.blockName.replace(/^minecraft:/, "");
      counts.set(b, (counts.get(b) ?? 0) + 1);
      total++;
    }
    if (total === 0) return [];
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const top = sorted.slice(0, 6).map(([block, n]) => ({
      block,
      pct: Math.round((n / total) * 100),
    }));
    const rest = sorted.slice(6).reduce((n, [, c]) => n + c, 0);
    if (rest > 0)
      top.push({ block: "other", pct: Math.round((rest / total) * 100) });
    return top;
  }

  /** " (water up to N deep)" when any water column reports its floor. */
  private waterNote(columns: HeightmapColumn[]): string {
    let deepest = 0;
    for (const c of columns) {
      if (c.y === null || c.groundY === undefined || !c.blockName) continue;
      if (!/water/.test(c.blockName)) continue;
      deepest = Math.max(deepest, c.y - c.groundY);
    }
    return deepest > 0 ? ` (water up to ${deepest} deep)` : "";
  }

  private roundPos(p: { x: number; y: number; z: number }): {
    x: number;
    y: number;
    z: number;
  } {
    const r = (n: number) => Math.round(n * 10) / 10;
    return { x: r(p.x), y: r(p.y), z: r(p.z) };
  }

  private fmtPos(p: { x: number; y: number; z: number }): string {
    const r = this.roundPos(p);
    return `${r.x}, ${r.y}, ${r.z}`;
  }

  /** Max columns sent per blockQueryOp heightmap batch call. */
  private static readonly HEIGHTMAP_BATCH = 256;

  /** Cheap surface-Y sweep via batched blockQueryOp heightmap calls. */
  private async heightmap(
    x: number,
    z: number,
    x2: number,
    z2: number,
    yMax: number
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        data: {
          bounds: { x: number; z: number; x2: number; z2: number };
          columns: HeightmapColumn[];
        };
      }
  > {
    const minX = Math.min(x, x2);
    const maxX = Math.max(x, x2);
    const minZ = Math.min(z, z2);
    const maxZ = Math.max(z, z2);
    const cols = (maxX - minX + 1) * (maxZ - minZ + 1);
    if (cols > SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS) {
      return {
        ok: false,
        error: `Heightmap area too large (${cols} columns, max ${SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS}). Shrink the x/z bounds.`,
      };
    }

    const allCoords: Array<{ x: number; z: number }> = [];
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cz = minZ; cz <= maxZ; cz++) {
        allCoords.push({ x: cx, z: cz });
      }
    }

    const columns: HeightmapColumn[] = [];

    const sweep = async () => {
      for (let i = 0; i < allCoords.length; i += ScanTool.HEIGHTMAP_BATCH) {
        const batch = allCoords.slice(i, i + ScanTool.HEIGHTMAP_BATCH);
        const res = await this.world!.blockQueryOp({
          op: "heightmap",
          columns: batch,
          yMax,
        });
        if (res.statusCode < 0) {
          throw new Error(res.statusMessage || "heightmap batch failed");
        }
        const data = (res.data ?? {}) as {
          columns?: HeightmapColumn[];
        };
        for (const col of data.columns ?? []) {
          columns.push(col);
        }
      }
    };

    await withLoadedRegion(
      this.world!,
      { minX, minY: -64, minZ, maxX, maxY: yMax, maxZ },
      sweep
    );

    return {
      ok: true,
      data: { bounds: { x: minX, z: minZ, x2: maxX, z2: maxZ }, columns },
    };
  }

  /** Air-equivalent block ids treated as "no block" (schematic skip). */
  private static readonly AIR_IDS = new Set([
    "minecraft:air",
    "minecraft:cave_air",
    "minecraft:void_air",
  ]);

  /** Locations sent per blockQueryOp scan call (matches the pack cap). */
  private static readonly SCAN_BATCH = 64;

  /**
   * Non-destructive voxel readback of a box via the scripting block-query
   * path. One structural `getBlock` per cell (batched), no commands, full
   * permutation state captured. `palette` is an optional advisory filter:
   * when supplied, cells whose block id is outside it are reported as
   * `block: null` (schematic skip); when omitted, every non-air cell is
   * reported with its real id and states.
   */
  private async probeRegion(
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number,
    palette?: string[],
    stride = 1
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        points: Array<
          Position & {
            block: string | null;
            states: Record<string, string | number | boolean>;
          }
        >;
        stats: {
          cells: number;
          scanCalls: number;
          matched: number;
          unknown: number;
        };
      }
  > {
    if (
      !this.validateCoordinates(x, y, z) ||
      !this.validateCoordinates(x2, y2, z2)
    ) {
      return {
        ok: false,
        error: "Invalid coordinates. Y must be between -64 and 320.",
      };
    }
    if (palette && palette.length > SCAN_LIMITS.MAX_PALETTE) {
      return {
        ok: false,
        error: `Palette too large (${palette.length}, max ${SCAN_LIMITS.MAX_PALETTE}). Trim the candidate list.`,
      };
    }

    const minX = Math.min(x, x2);
    const maxX = Math.max(x, x2);
    const minY = Math.min(y, y2);
    const maxY = Math.max(y, y2);
    const minZ = Math.min(z, z2);
    const maxZ = Math.max(z, z2);
    const st = Math.max(1, Math.round(stride));
    const nX = Math.ceil((maxX - minX + 1) / st);
    const nY = Math.ceil((maxY - minY + 1) / st);
    const nZ = Math.ceil((maxZ - minZ + 1) / st);
    const cells = nX * nY * nZ;

    if (cells > SCAN_LIMITS.MAX_PROBE_CELLS) {
      return {
        ok: false,
        error: `Region too large (${cells} probed cells at stride ${st}, max ${SCAN_LIMITS.MAX_PROBE_CELLS}). Increase stride/coarse, shrink radius, or scan a wing at a time.`,
      };
    }

    const filter =
      palette && palette.length > 0
        ? new Set(palette.map((b) => this.normalizeBlockId(b)))
        : null;

    // x-fastest, then z, then y — matches the schematic voxel ordering.
    const coords: Position[] = [];
    for (let py = minY; py <= maxY; py += st) {
      for (let pz = minZ; pz <= maxZ; pz += st) {
        for (let px = minX; px <= maxX; px += st) {
          coords.push({ x: px, y: py, z: pz });
        }
      }
    }

    const points: Array<
      Position & {
        block: string | null;
        states: Record<string, string | number | boolean>;
      }
    > = [];
    let scanCalls = 0;
    let matched = 0;

    const sweep = async () => {
      for (let i = 0; i < coords.length; i += ScanTool.SCAN_BATCH) {
        const batch = coords.slice(i, i + ScanTool.SCAN_BATCH);
        scanCalls++;
        const res = await this.world!.blockQueryOp({
          op: "scan",
          locations: batch,
        });
        if (res.statusCode < 0) {
          throw new Error(res.statusMessage || "block-query scan failed");
        }
        const data = (res.data ?? {}) as {
          blocks?: Array<{
            x: number;
            y: number;
            z: number;
            block: string;
            states: Record<string, string | number | boolean>;
          }>;
        };
        for (const b of data.blocks ?? []) {
          const isAir = ScanTool.AIR_IDS.has(b.block);
          const outside = filter ? !filter.has(b.block) : false;
          const keep = !isAir && !outside;
          if (keep) matched++;
          points.push({
            x: b.x,
            y: b.y,
            z: b.z,
            block: keep ? b.block : null,
            states: keep ? b.states : {},
          });
        }
        if (scanCalls % 4 === 0) await this.delay(0.005);
      }
    };

    await withLoadedRegion(
      this.world!,
      { minX, minY, minZ, maxX, maxY, maxZ },
      sweep
    );

    return {
      ok: true,
      points,
      stats: {
        cells,
        scanCalls,
        matched,
        unknown: cells - matched,
      },
    };
  }

  /** Cap on the rich per-cell `cells` list echoed alongside the schematic. */
  private static readonly MAX_ECHOED_CELLS = 4096;

  /**
   * Convert probed points into schematic-compatible output:
   * a palette + size + RLE voxels grid (x-fastest, then z, then y) plus an
   * optimized `regions` form (both round-trip into the `schematic` tool) and
   * a rich `cells` list carrying each kept block's permutation states.
   */
  private toSchematicOutput(
    x: number,
    y: number,
    z: number,
    x2: number,
    y2: number,
    z2: number,
    points: Array<
      Position & {
        block: string | null;
        states: Record<string, string | number | boolean>;
      }
    >,
    stats: {
      cells: number;
      scanCalls: number;
      matched: number;
      unknown: number;
    }
  ): ToolCallData {
    const minX = Math.min(x, x2);
    const minY = Math.min(y, y2);
    const minZ = Math.min(z, z2);
    const sx = Math.abs(x2 - x) + 1;
    const sy = Math.abs(y2 - y) + 1;
    const sz = Math.abs(z2 - z) + 1;

    // Palette index 0 is the skip marker ("" → schematic leaves block as-is).
    const palette: string[] = [""];
    const paletteIndex = new Map<string, number>();
    const idxOf = (block: string | null): number => {
      if (!block) return 0;
      const existing = paletteIndex.get(block);
      if (existing !== undefined) return existing;
      const i = palette.length;
      palette.push(block);
      paletteIndex.set(block, i);
      return i;
    };

    // Linear lookup so we can emit RLE in the canonical voxel order.
    const at = new Map<string, string | null>();
    for (const p of points) at.set(`${p.x},${p.y},${p.z}`, p.block);

    const voxels: Array<[number, number]> = [];
    let runIdx = -1;
    let runCount = 0;
    for (let vy = minY; vy < minY + sy; vy++) {
      for (let vz = minZ; vz < minZ + sz; vz++) {
        for (let vx = minX; vx < minX + sx; vx++) {
          const block = at.get(`${vx},${vy},${vz}`) ?? null;
          const pi = idxOf(block);
          if (pi === runIdx) {
            runCount++;
          } else {
            if (runCount > 0) voxels.push([runCount, runIdx]);
            runIdx = pi;
            runCount = 1;
          }
        }
      }
    }
    if (runCount > 0) voxels.push([runCount, runIdx]);

    // Optimized regions form (omitted if it would be too large to echo).
    const byBlock = new Map<string, Position[]>();
    for (const p of points) {
      if (!p.block) continue;
      const arr = byBlock.get(p.block);
      if (arr) arr.push({ x: p.x, y: p.y, z: p.z });
      else byBlock.set(p.block, [{ x: p.x, y: p.y, z: p.z }]);
    }
    const regions: Array<{
      x: number;
      y: number;
      z: number;
      x2: number;
      y2: number;
      z2: number;
      block: string;
    }> = [];
    let regionsTruncated = false;
    for (const [block, pts] of byBlock) {
      for (const rect of optimizeBlocks(pts).rectangles) {
        if (regions.length >= SCAN_LIMITS.MAX_ECHOED_REGIONS) {
          regionsTruncated = true;
          break;
        }
        regions.push({
          x: rect.from.x,
          y: rect.from.y,
          z: rect.from.z,
          x2: rect.to.x,
          y2: rect.to.y,
          z2: rect.to.z,
          block,
        });
      }
      if (regionsTruncated) break;
    }

    // Rich per-cell list (states passthrough). Capped so a big probe can't
    // token-bomb; schematic round-trip uses palette/voxels/regions, not this.
    const kept = points.filter((p) => p.block);
    const cellsTruncated = kept.length > ScanTool.MAX_ECHOED_CELLS;
    const cellStates = kept.slice(0, ScanTool.MAX_ECHOED_CELLS).map((p) => ({
      x: p.x,
      y: p.y,
      z: p.z,
      block: p.block,
      states: p.states,
    }));

    return {
      // Feed `{ palette, size, voxels, origin }` straight to the schematic tool.
      origin: { x: minX, y: minY, z: minZ },
      palette,
      size: [sx, sy, sz],
      voxels,
      ...(regionsTruncated ? {} : { regions }),
      regionsTruncated,
      ...(cellsTruncated ? {} : { cells: cellStates }),
      cellsTruncated,
      stats,
    };
  }

  /**
   * Scan-specific sequence step execution.
   *
   * @protected
   * @override
   */
  protected override async executeSequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    if (step.type === "wait") {
      return await super.executeSequenceStep(step, index);
    }

    const scanArgs: Parameters<ScanTool["execute"]>[0] = {
      action: step.type,
      ...(typeof step.x === "number" ? { x: step.x } : {}),
      ...(typeof step.y === "number" ? { y: step.y } : {}),
      ...(typeof step.z === "number" ? { z: step.z } : {}),
      ...(typeof step.x2 === "number" ? { x2: step.x2 } : {}),
      ...(typeof step.y2 === "number" ? { y2: step.y2 } : {}),
      ...(typeof step.z2 === "number" ? { z2: step.z2 } : {}),
      ...(typeof step.y_max === "number" ? { y_max: step.y_max } : {}),
      ...(typeof step.radius === "number" ? { radius: step.radius } : {}),
      ...(typeof step.up === "number" ? { up: step.up } : {}),
      ...(typeof step.down === "number" ? { down: step.down } : {}),
      ...(typeof step.coarse === "number" ? { coarse: step.coarse } : {}),
      ...(typeof step.detail === "boolean" ? { detail: step.detail } : {}),
      ...(typeof step.image === "boolean" ? { image: step.image } : {}),
      ...(Array.isArray(step.views) ? { views: step.views as string[] } : {}),
      ...(typeof step.cut_y === "number" ? { cut_y: step.cut_y } : {}),
      ...(typeof step.ascii === "boolean" ? { ascii: step.ascii } : {}),
      ...(Array.isArray(step.palette)
        ? { palette: step.palette as string[] }
        : {}),
      ...(Array.isArray(step.steps)
        ? { steps: step.steps as SequenceStep[] }
        : {}),
    };
    return await this.execute(scanArgs);
  }
}
