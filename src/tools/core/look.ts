import { z } from "zod";
import {
  toolInputMetadata,
  constrain,
  coordinateGroup,
  managedSelector,
} from "../schema-helpers.js";
import type { AgentSnapshot } from "../../agent/protocol.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import type { Player, PlayerQueryResult } from "../../types/minecraft.js";
import {
  withLoadedRegion,
  isRegionReady,
} from "../../utils/integration/ensure-loaded.js";
import { PackTaskError } from "../../transport/pack-errors.js";
import { readPermits } from "../../transport/work-policy.js";
import { SCAN_LIMITS } from "../../utils/constants/scan-limits.js";
import { readBatches } from "../../utils/bounded-reads.js";
import {
  cameraBasis,
  lookAngles,
  renderFirstPerson,
  VIEW_STRIDE,
  Vec3,
} from "../../utils/render/first-person.js";
import {
  facingName,
  toToolImages,
  SceneEntity,
} from "../../utils/render/views.js";

/** Player eye height above the feet (standing). */
const EYE_HEIGHT = 1.62;
/** Most rays the pack casts per task — rows are batched under this. */
const MAX_RAYS_PER_CALL = SCAN_LIMITS.MAX_VIEW_RAYS;
/** Ticking-area half-width used when the camera isn't at a player. */
const LOAD_RADIUS = 48;

const QUALITY = {
  low: { width: 96, height: 54 },
  medium: { width: 160, height: 90 },
  high: { width: 240, height: 135 },
} as const;
type Quality = keyof typeof QUALITY;

interface LookArgs {
  target?: "self";
  agent?: string;
  agent_id?: string;
  player_name?: string;
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  pitch?: number;
  look_at_x?: number;
  look_at_y?: number;
  look_at_z?: number;
  fov?: number;
  distance?: number;
  quality?: string;
}

const inputFields = {
  agent: z.string().describe("Named managed player").optional(),
  agent_id: z.string().describe("Stable managed player ID").optional(),
  player_name: z
    .string()
    .describe(
      "Look through this player's eyes (default: the local/first player)"
    )
    .optional(),
  x: z
    .number()
    .describe("Camera EYE X (overrides the player's position)")
    .optional(),
  y: z
    .number()
    .describe(
      "Camera EYE Y — standing on a floor at Y=f, eyes are at f+2.62 (feet f+1 plus 1.62)"
    )
    .optional(),
  z: z.number().describe("Camera EYE Z").optional(),
  yaw: z
    .number()
    .describe(
      "Facing in degrees, Minecraft convention: 0=south(+Z), 90=west, 180=north, -90=east"
    )
    .optional(),
  pitch: z
    .number()
    .min(-89)
    .max(89)
    .describe("Degrees; positive looks down, negative up (-89..89)")
    .optional(),
  look_at_x: z
    .number()
    .describe("Aim at this point instead of yaw/pitch (X)")
    .optional(),
  look_at_y: z.number().describe("Aim point Y").optional(),
  look_at_z: z.number().describe("Aim point Z").optional(),
  fov: z
    .number()
    .min(30)
    .max(120)
    .describe("Horizontal field of view in degrees (default 80)")
    .optional(),
  distance: z
    .number()
    .min(8)
    .max(128)
    .describe("How far rays travel, in blocks (default 64)")
    .optional(),
  quality: z
    .enum(["low", "medium", "high"])
    .describe(
      "Ray grid: low 96×54 (fastest), medium 160×90 (default), high 240×135"
    )
    .optional(),
};

function createInputSchema() {
  return z.union(
    constrain(
      constrain(
        constrain(
          [z.object(inputFields).strict()],
          coordinateGroup(["x", "y", "z"], inputFields)
        ),
        coordinateGroup(["look_at_x", "look_at_y", "look_at_z"], inputFields)
      ),
      managedSelector([
        "x",
        "y",
        "z",
        "yaw",
        "pitch",
        "look_at_x",
        "look_at_y",
        "look_at_z",
      ])
    )
  );
}

/**
 * First-person view: what a player standing somewhere would actually see.
 *
 * The pack casts one block ray per pixel from the camera (real collision
 * shapes, continuing through glass); this tool batches those rays by rows,
 * renders the result, and overlays visible entities. The camera defaults to
 * a player's eyes and facing, or can be placed anywhere and aimed with
 * yaw/pitch or a look-at point — e.g. to peek through a window from outside.
 */
export class LookTool extends BaseTool {
  constructor(
    private readonly characterOnly = false,
    private readonly visibleEntities?: (
      state: AgentSnapshot
    ) => Promise<SceneEntity[]>
  ) {
    super();
  }
  private selfResolver?: (selector?: {
    agent?: string;
    agent_id?: string;
  }) => Promise<AgentSnapshot>;
  setSelfResolver(
    resolve: (selector?: {
      agent?: string;
      agent_id?: string;
    }) => Promise<AgentSnapshot>
  ): void {
    this.selfResolver = resolve;
  }
  readonly name = "look";
  readonly description =
    "See the world FIRST-PERSON, as a player standing there would: returns an image from the camera's eye (real block shapes, edges outlined, distant blocks fogged, rays see through glass so you can look into rooms through windows) plus what's under the crosshair, which blocks fill the view, and which mobs are visible or hidden behind blocks. Camera defaults to a player's eyes and facing; or pass x,y,z (EYE position) and aim with yaw/pitch or look_at_x/y/z. Use it to check a room from inside, a view from a window, or how a build looks from where someone will stand. For overhead/plan/elevation views use `scan`.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  async execute(args: LookArgs): Promise<ToolCallResult> {
    if (this.characterOnly && !args.agent && !args.agent_id)
      return { success: false, message: "AGENT_TARGET_REQUIRED" };
    let selfView: AgentSnapshot | undefined;
    if (args.target !== undefined)
      return {
        success: false,
        message: "TARGET_REMOVED: use agent or agent_id",
      };
    if (args.agent !== undefined || args.agent_id !== undefined) {
      if (
        args.player_name ||
        [
          args.x,
          args.y,
          args.z,
          args.yaw,
          args.pitch,
          args.look_at_x,
          args.look_at_y,
          args.look_at_z,
        ].some((v) => v !== undefined)
      )
        return {
          success: false,
          message:
            "Managed agent selector conflicts with an explicit player/camera",
        };
      if (!this.selfResolver)
        return { success: false, message: "SESSION_REQUIRED" };
      try {
        selfView = await this.selfResolver({
          ...(args.agent ? { agent: args.agent } : {}),
          ...(args.agent_id ? { agent_id: args.agent_id } : {}),
        });
        if (selfView.dimension !== "minecraft:overworld")
          return {
            success: false,
            message:
              "UNSUPPORTED_VIEW_DIMENSION: look currently renders the overworld",
          };
        args = { ...args, player_name: selfView.player_name! };
      } catch (e) {
        return { success: false, message: String(e) };
      }
    }
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }
    try {
      for (const [label, values] of [
        ["Camera position", [args.x, args.y, args.z]],
        ["Look-at target", [args.look_at_x, args.look_at_y, args.look_at_z]],
      ] as const) {
        const count = values.filter((v) => v !== undefined).length;
        if (count > 0 && count < 3)
          return this.createErrorResponse(
            `${label} requires all three coordinates.`
          );
      }
      const player =
        args.x !== undefined && !args.player_name
          ? null
          : await this.resolvePlayer(args.player_name);
      if (args.player_name && !player) {
        return this.createErrorResponse(`Player ${args.player_name} not found`);
      }
      const explicitEye =
        args.x !== undefined && args.y !== undefined && args.z !== undefined;
      if (!explicitEye && !player) {
        return this.createErrorResponse(
          "No player online to look through. Pass x, y, z (the camera's eye position) and aim with yaw/pitch or look_at_x/y/z."
        );
      }

      // Camera position + orientation.
      let eye: Vec3;
      let yaw = 0;
      let pitch = 0;
      let fromPlayer = false;
      if (explicitEye) {
        eye = { x: args.x!, y: args.y!, z: args.z! };
      } else {
        // The authorized character snapshot already contains a same-tick pose.
        // For ordinary players, current packs return feet and rotation together.
        let pose: PlayerQueryResult | undefined;
        if (!selfView?.rotation) {
          try {
            pose = await player!.query();
          } catch {
            // Older players may only support getLocation.
          }
        }
        if (selfView?.head_position) eye = selfView.head_position;
        else {
          const feet = pose?.location ?? (await player!.getLocation());
          eye = { x: feet.x, y: feet.y + EYE_HEIGHT, z: feet.z };
        }
        yaw = selfView?.rotation?.y ?? pose?.yRot ?? 0;
        pitch = selfView?.rotation?.x ?? pose?.xRot ?? 0;
        fromPlayer = true;
      }
      const lookAt =
        args.look_at_x !== undefined &&
        args.look_at_y !== undefined &&
        args.look_at_z !== undefined
          ? { x: args.look_at_x, y: args.look_at_y, z: args.look_at_z }
          : null;
      if (lookAt) {
        ({ yaw, pitch } = lookAngles(eye, lookAt));
      } else {
        if (args.yaw !== undefined) yaw = args.yaw;
        if (args.pitch !== undefined) pitch = args.pitch;
      }
      pitch = Math.max(-89, Math.min(89, pitch));

      const quality: Quality =
        args.quality === "low" || args.quality === "high"
          ? args.quality
          : "medium";
      const { width, height } = QUALITY[quality];
      const fov = Math.max(30, Math.min(120, args.fov ?? 80));
      const maxDistance = Math.max(8, Math.min(128, args.distance ?? 64));
      const tanX = Math.tan(((fov / 2) * Math.PI) / 180);
      const tanY = (tanX * height) / width;
      const basis = cameraBasis(yaw, pitch);

      // Bound wire payloads; the pack also yields within each ray batch.
      const rows = Math.max(1, Math.floor(MAX_RAYS_PER_CALL / width));
      const palette: string[] = [];
      const paletteIndex = new Map<string, number>();
      const rays = new Int32Array(width * height * VIEW_STRIDE);
      let attempted = false;
      let splitBatches = 0;
      const cast = async (guard?: { from: Vec3; to: Vec3 }) => {
        let ready = true;
        // A retry can turn a previously populated row into an empty sky run.
        if (attempted) {
          rays.fill(0);
          palette.length = 0;
          paletteIndex.clear();
        }
        attempted = true;
        const starts = Array.from(
          { length: Math.ceil(height / rows) },
          (_, i) => i * rows
        );
        const readRows = async (
          rowStart: number,
          rowEnd: number,
          split = true
        ): Promise<boolean> => {
          const compact = this.world!.supportsCompactReads === true;
          let res;
          try {
            res = await this.world!.blockQueryOp({
              op: "view",
              ...(guard ? { guard } : {}),
              ...(compact ? { compact: true } : {}),
              eye,
              ...basis,
              tanX,
              tanY,
              width,
              height,
              rowStart,
              rowEnd,
              maxDistance,
            });
          } catch (error) {
            // Recover only the timed-out read, within the original permit.
            // Never retry a world change, cancellation or a mutation.
            if (
              !split ||
              rowEnd - rowStart < 2 ||
              !(error instanceof PackTaskError) ||
              error.code !== "PACK_TASK_TIMEOUT"
            )
              throw error;
            splitBatches++;
            const middle = Math.floor((rowStart + rowEnd) / 2);
            return (
              (await readRows(rowStart, middle, false)) &&
              (await readRows(middle, rowEnd, false))
            );
          }
          if (res.statusCode < 0) {
            throw new Error(res.statusMessage || "view raycast failed");
          }
          const data = (res.data ?? {}) as {
            guarded?: boolean;
            notReady?: boolean;
            palette?: string[];
            rays?: number[];
            stride?: number;
            rowStart?: number;
            rowEnd?: number;
          };
          if (guard && (data.notReady || data.guarded !== true)) {
            ready = false;
            return false;
          }
          if (
            compact &&
            (data.stride !== VIEW_STRIDE ||
              data.rowStart !== rowStart ||
              data.rowEnd !== rowEnd ||
              !Array.isArray(data.rays) ||
              !Array.isArray(data.palette))
          )
            throw new Error("Invalid view row batch");
          // Remap this batch's palette into the frame's.
          const remap = (data.palette ?? []).map((id) => {
            let pi = paletteIndex.get(id);
            if (pi === undefined) {
              pi = palette.length;
              palette.push(id);
              paletteIndex.set(id, pi);
            }
            return pi + 1;
          });
          const src = data.rays ?? [];
          let at = rowStart * width * VIEW_STRIDE;
          const end = rowEnd * width * VIEW_STRIDE;
          for (let k = 0; k < src.length;) {
            const index = src[k++]!;
            // The frame starts zeroed. Skip empty pixels without expanding
            // them into another array or touching adjacent row batches.
            if (compact && index < 0) {
              if (
                !Number.isSafeInteger(index) ||
                -index > (end - at) / VIEW_STRIDE
              )
                throw new Error("Invalid view sky run");
              at -= index * VIEW_STRIDE;
              continue;
            }
            if (
              compact &&
              (!Number.isSafeInteger(index) || index > remap.length)
            )
              throw new Error("Invalid view palette index");
            if (at >= end || k + VIEW_STRIDE - 1 > src.length)
              throw new Error("Invalid view ray count");
            rays[at++] = index > 0 ? (remap[index - 1] ?? 0) : 0;
            for (let field = 1; field < VIEW_STRIDE; field++)
              rays[at++] = src[k++]!;
          }
          if (compact && at !== end)
            throw new Error("Incomplete view ray batch");
          return true;
        };
        await readBatches(
          starts,
          1,
          ([start = 0]) => readRows(start, Math.min(start + rows, height)),
          {
            scope: this.world!,
            rolling: true,
            alwaysGentle: true,
            cost: ([rowStart = 0]) =>
              readPermits("rays", width * Math.min(rows, height - rowStart)),
          }
        );
        return ready;
      };
      if (fromPlayer) {
        // A player keeps the chunks around them loaded already.
        await cast();
      } else {
        const r = Math.min(maxDistance, LOAD_RADIUS);
        const min = {
          x: Math.floor(eye.x - r),
          y: Math.max(-64, Math.floor(eye.y - 32)),
          z: Math.floor(eye.z - r),
        };
        const max = {
          x: Math.floor(eye.x + r),
          y: Math.min(319, Math.floor(eye.y + 32)),
          z: Math.floor(eye.z + r),
        };
        // Fuse only short, two-batch views. Larger frusta and longer frames
        // spend more time repeating readiness checks than the saved poll.
        const fuse =
          this.world.supportsGuardedViews &&
          quality === "low" &&
          maxDistance <= 16;
        const ready = fuse
          ? await cast({ from: min, to: max })
          : (await isRegionReady(this.world, min, max)) && (await cast());
        if (!ready)
          await withLoadedRegion(
            this.world,
            {
              minX: min.x,
              minY: min.y,
              minZ: min.z,
              maxX: max.x,
              maxY: max.y,
              maxZ: max.z,
            },
            () => cast()
          );
      }

      if (this.visibleEntities && !selfView)
        throw new Error("AGENT_TARGET_REQUIRED");
      const entities = this.visibleEntities
        ? await this.visibleEntities(selfView!)
        : await this.nearbyEntities(eye, maxDistance, fromPlayer);
      const heading = facingName(yaw);
      const tilt = Math.round(pitch);
      const title =
        `FIRST-PERSON  FACING ${heading}` +
        (tilt ? `  LOOKING ${tilt > 0 ? "DOWN" : "UP"} ${Math.abs(tilt)}` : "");
      const out = renderFirstPerson({
        eye,
        yaw,
        pitch,
        tanX,
        tanY,
        maxDistance,
        frame: { width, height, palette, rays },
        entities,
        title,
      });

      const r1 = (n: number) => Math.round(n * 10) / 10;
      const c = out.center;
      const listSeen = (list: typeof out.visible) =>
        list
          .slice(0, 12)
          .map(
            (s) =>
              `${s.entity.name || s.entity.typeId.replace(/^minecraft:/, "")} ${s.distance}m`
          )
          .join(", ");
      const message =
        `First-person view from (${r1(eye.x)}, ${r1(eye.y)}, ${r1(eye.z)})` +
        `${fromPlayer ? ` — ${player!.name}'s eyes` : ""}, facing ${heading} ` +
        `(yaw ${Math.round(yaw)}°), pitch ${Math.round(pitch)}°${pitch > 0 ? " (down)" : pitch < 0 ? " (up)" : ""}, ` +
        `FOV ${fov}°, ${width}×${height} rays, range ${maxDistance}\n` +
        (c
          ? `Crosshair: ${c.block.replace(/^minecraft:/, "")} at (${c.x}, ${c.y}, ${c.z}), ${c.face.toLowerCase()} face, ${c.distance} blocks away${c.throughGlass ? " (seen through glass)" : ""}\n`
          : "Crosshair: nothing within range\n") +
        `In view: ${out.blocks.map((b) => `${b.block} ${b.pct}%`).join(", ") || "no blocks"}` +
        ` · sky ${out.skyPct}%` +
        (out.nearest !== null ? ` · nearest block ${out.nearest}m` : "") +
        `\nVisible mobs: ${out.visible.length ? listSeen(out.visible) : "none"}` +
        (!this.characterOnly && out.hidden.length
          ? `\nBehind blocks (not drawn): ${listSeen(out.hidden)}`
          : "") +
        `\nImage (attached below): ${out.image.title} (${out.image.width}×${out.image.height}) — ` +
        "crosshair = screen centre; compass letters mark headings; darker faces point east/west, brightest are tops; outlines = block edges; faded = far; blue-tinted = seen through glass" +
        "\nEntities: schematic models with observed size, facing and equipment; player skins and unsupported variants are generic, not verified appearance.";

      return {
        success: true,
        message,
        data: {
          camera: {
            eye: { x: r1(eye.x), y: r1(eye.y), z: r1(eye.z) },
            yaw: r1(yaw),
            pitch: r1(pitch),
            fov,
            maxDistance,
            splitBatches,
          },
          ...(c
            ? {
                crosshair: {
                  block: c.block,
                  x: c.x,
                  y: c.y,
                  z: c.z,
                  face: c.face,
                  distance: c.distance,
                },
              }
            : {}),
          visible: out.visible.map((s) => ({
            ...(s.entity.id ? { entity_id: s.entity.id } : {}),
            type: s.entity.typeId.replace(/^minecraft:/, ""),
            ...(s.entity.name ? { name: s.entity.name } : {}),
            distance: s.distance,
            appearance: { fidelity: "schematic", ...s.entity.visual },
          })),
        },
        images: toToolImages([out.image]),
      };
    } catch (error) {
      return {
        success: false,
        message: `Look error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async resolvePlayer(name?: string): Promise<Player | null> {
    const players = await this.world!.getPlayers();
    if (name) return players.find((p) => p.name === name) ?? null;
    return this.world!.localPlayer ?? players[0] ?? null;
  }

  /** Entities within range of the eye, minus the camera's own player. */
  private async nearbyEntities(
    eye: Vec3,
    maxDistance: number,
    fromPlayer: boolean
  ): Promise<SceneEntity[]> {
    if (typeof this.world?.entityOp !== "function") return [];
    try {
      const res = await this.world.entityOp({
        op: "query",
        location: eye,
        maxDistance: Math.ceil(maxDistance),
      });
      if (res.statusCode < 0) return [];
      const data = (res.data ?? {}) as {
        entities?: Array<{
          id?: string;
          typeId: string;
          location: Vec3;
          nameTag?: string;
          visual?: SceneEntity["visual"];
        }>;
      };
      return (data.entities ?? [])
        .filter(
          (e) =>
            !(
              fromPlayer &&
              e.typeId === "minecraft:player" &&
              Math.hypot(e.location.x - eye.x, e.location.z - eye.z) < 0.5 &&
              Math.abs(e.location.y + EYE_HEIGHT - eye.y) < 0.5
            )
        )
        .map((e) => ({
          ...(e.id ? { id: e.id } : {}),
          typeId: e.typeId,
          x: e.location.x,
          y: e.location.y,
          z: e.location.z,
          ...(e.nameTag ? { name: e.nameTag } : {}),
          ...(e.visual ? { visual: e.visual } : {}),
        }));
    } catch {
      return [];
    }
  }
}
