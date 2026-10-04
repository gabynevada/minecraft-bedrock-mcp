import { describeBlock, searchBlocks } from "./block-catalog.js";
import { handleJob } from "./job-runtime.js";
import type { JobTask } from "./job-protocol.js";
import { entityVisual } from "./entity-visual.js";
import { handleAgent, agentGeneration } from "./agent-controller.js";
import type { AgentTask, AgentSnapshot } from "./agent-protocol.js";
import { handleBiomeOp, type BiomeTask } from "./biome-ops.js";
import { WorkBudget } from "./work-budget.js";
import { probeLoadedRegion } from "./region-readiness.js";
import { runTaskBatch } from "./task-results.js";
/**
 * Minecraft MCP Bridge — Behavior Pack Entry Point
 *
 * This script runs inside Bedrock Dedicated Server (BDS) as a behavior pack.
 * On world load it registers with the MCP bridge server via HTTP, then polls
 * every tick for pending tasks (commands + rich operations),
 * executes them using @minecraft/server scripting APIs, and posts results back.
 * Events (player join/leave) are pushed immediately.
 *
 * Requires:
 *   - @minecraft/server / @minecraft/server-net at manifest version "beta"
 *     (numbered API versions are dropped by recent BDS; "beta" is stable here)
 *   - "Beta APIs" experiment enabled on the world
 *   - @minecraft/server-net allowed via permissions.json (incl. host "bridge:8059")
 *   - Bridge reachable at http://bridge:8059 (container on the BDS Docker
 *     network with network-alias "bridge"; see .mcp.json)
 *
 * Wire protocol mirrors src/transport/pack-bridge.ts TaskResult/Task types.
 */

import {
  world,
  system,
  Player,
  BlockPermutation,
  BlockVolume,
  type Block,
  type BlockRaycastHit,
} from "@minecraft/server";
import {
  http,
  HttpRequest,
  HttpRequestMethod,
  HttpHeader,
} from "@minecraft/server-net";

// ─── Configuration ────────────────────────────────────────────────────────────

// The bridge runs as a container on the same Docker network as BDS, joined
// with network-alias "bridge" (see .mcp.json). Docker's embedded DNS resolves
// it regardless of host OS — one canonical address, correct by construction.
const BRIDGE_URL = "http://bridge:8059";
const PACK_VERSION = "1.0.0";
// Poll when the previous cycle completes; large handlers yield across ticks.
const POLL_INTERVAL_TICKS = 1; // ~50 ms
const workBudget = new WorkBudget(
  () => system.currentTick,
  () => Date.now(),
  () => new Promise<void>((resolve) => system.runTimeout(resolve, 1))
);

// ─── Wire-protocol types (must match src/transport/pack-bridge.ts) ────────────

interface TaskCmd {
  type: "cmd";
  id: string;
  cmd: string;
}

interface TaskPlayerOp {
  type: "playerOp";
  id: string;
  op:
    | "getLocation"
    | "query"
    | "getTags"
    | "getPing"
    | "getAbilities"
    | "getInventory";
  playerName: string;
}

interface TaskDimQuery {
  type: "dimQuery";
  id: string;
  query: "getTopSolidBlock";
  x: number;
  z: number;
  yMax?: number;
}

interface TaskWorldOp {
  type: "worldOp";
  id: string;
  op: "getTime";
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface TaskEffectOp {
  type: "effectOp";
  id: string;
  op: "add" | "list" | "remove" | "clear";
  playerName: string;
  effect?: string;
  duration?: number;
  amplifier?: number;
  showParticles?: boolean;
}

interface TaskEntityOp {
  type: "entityOp";
  id: string;
  op: "query" | "count" | "remove" | "tag_add" | "tag_remove";
  entityType?: string;
  location?: Vec3;
  maxDistance?: number;
  closest?: number;
  tags?: string[];
  tagName?: string;
}

interface TaskBlockQueryOp {
  type: "blockQueryOp";
  id: string;
  op:
    | "get"
    | "scan"
    | "find"
    | "heightmap"
    | "view"
    | "loaded"
    | "describe"
    | "catalog";
  prefix?: string;
  offset?: number;
  x?: number;
  y?: number;
  z?: number;
  locations?: Vec3[];
  from?: Vec3;
  to?: Vec3;
  blockType?: string;
  columns?: Array<{ x: number; z: number }>;
  yMax?: number;
  /** view: camera eye + orthonormal basis and frustum, one ray per pixel. */
  eye?: Vec3;
  forward?: Vec3;
  right?: Vec3;
  up?: Vec3;
  /** view: tan(half FOV) horizontally / vertically. */
  tanX?: number;
  tanY?: number;
  /** view: full frame size in rays; this task casts rows [rowStart, rowEnd). */
  width?: number;
  height?: number;
  rowStart?: number;
  rowEnd?: number;
  maxDistance?: number;
}

interface TaskSoundOp {
  type: "soundOp";
  id: string;
  op: "play_player" | "play_world";
  playerName?: string;
  sound: string;
  volume?: number;
  pitch?: number;
  location?: Vec3;
}

interface TaskPersistOp {
  type: "persistOp";
  id: string;
  op: "get" | "set" | "delete" | "list_keys";
  scope: "world" | "player";
  key?: string;
  value?: string | number | boolean;
  playerName?: string;
}

interface TaskBlockWriteOp {
  type: "blockWriteOp";
  id: string;
  op: "set" | "fill";
  blockId: string;
  blockStates?: Record<string, string | number | boolean>;
  mode?: "replace" | "keep" | "destroy" | "hollow" | "outline";
  location?: Vec3;
  from?: Vec3;
  to?: Vec3;
}

interface TaskBlockWriteBatchOp {
  type: "blockWriteBatchOp";
  id: string;
  operations: Array<{
    from: Vec3;
    to: Vec3;
    blockId: string;
    states?: Record<string, string | number | boolean>;
  }>;
  stopOnError: boolean;
}

interface TaskScoreboardOp {
  type: "scoreboardOp";
  id: string;
  op: "getObjectives" | "getScore" | "getScores";
  objectiveId?: string;
  player?: string;
}

type Task =
  | JobTask
  | AgentTask
  | TaskCmd
  | TaskPlayerOp
  | TaskDimQuery
  | TaskWorldOp
  | TaskEffectOp
  | TaskEntityOp
  | TaskBlockQueryOp
  | TaskSoundOp
  | TaskPersistOp
  | TaskBlockWriteOp
  | TaskBlockWriteBatchOp
  | TaskScoreboardOp
  | BiomeTask;

interface TaskResult {
  id: string;
  statusCode: number;
  statusMessage: string;
  data?: unknown;
}

interface PollResponse {
  tasks: Task[];
  connected: boolean;
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

async function post(path: string, body: unknown): Promise<void> {
  const req = new HttpRequest(`${BRIDGE_URL}${path}`);
  req.method = HttpRequestMethod.Post;
  req.body = JSON.stringify(body);
  req.headers = [new HttpHeader("Content-Type", "application/json")];
  const response = await http.request(req);
  if (response.status < 200 || response.status >= 300)
    throw new Error(`Bridge POST ${path} failed: HTTP ${response.status}`);
}

/**
 * Polls the bridge. Returns the parsed response (including the bridge's view
 * of whether *this* pack is registered), or null on any network/HTTP error
 * (bridge gone — e.g. the MCP session ended and its container was removed).
 */
async function poll(): Promise<PollResponse | null> {
  try {
    const req = new HttpRequest(`${BRIDGE_URL}/api/poll`);
    req.method = HttpRequestMethod.Get;
    const res = await http.request(req);
    if (res.status !== 200) return null;
    const body = JSON.parse(res.body) as PollResponse;
    return { tasks: body.tasks ?? [], connected: body.connected !== false };
  } catch {
    return null;
  }
}

// ─── Task handlers ────────────────────────────────────────────────────────────

// Lazily resolved: world.getDimension() is a native call that cannot run
// during early (module-evaluation) execution on modern @minecraft/server.
let _overworld: ReturnType<typeof world.getDimension> | undefined;
function getOverworld(): ReturnType<typeof world.getDimension> {
  return (_overworld ??= world.getDimension("overworld"));
}

function handleCmd(task: TaskCmd): TaskResult {
  try {
    const result = getOverworld().runCommand(task.cmd);
    return {
      id: task.id,
      statusCode: result.successCount > 0 ? 0 : -1,
      statusMessage:
        result.successCount > 0
          ? `Command succeeded (${result.successCount} result(s)).`
          : "Command reported zero successful results; its condition may not match or the requested blocks may already be present.",
      data: { command: task.cmd, successCount: result.successCount },
    };
  } catch (e) {
    return {
      id: task.id,
      statusCode: -1,
      statusMessage: String(e),
    };
  }
}

function findPlayer(name: string): Player | undefined {
  return world.getPlayers().find((p) => p.name === name);
}

async function handlePlayerOp(task: TaskPlayerOp): Promise<TaskResult> {
  const player = findPlayer(task.playerName);
  if (!player) {
    return {
      id: task.id,
      statusCode: -1,
      statusMessage: `Player ${task.playerName} not found`,
    };
  }

  try {
    switch (task.op) {
      case "getLocation": {
        const loc = player.location;
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { x: loc.x, y: loc.y, z: loc.z },
        };
      }

      case "query": {
        const rot = player.getRotation();
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          // yRot matches socket-be convention (Minecraft yaw)
          data: {
            yRot: rot.y,
            xRot: rot.x,
            dimension: player.dimension.id,
            location: { ...player.location },
          },
        };
      }

      case "getTags": {
        const tags = player.getTags();
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: tags,
        };
      }

      case "getPing": {
        // The scripting API does not expose player network latency.
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "Player ping is unavailable in the scripting API",
          data: null,
        };
      }

      case "getAbilities": {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { mayfly: false, worldbuilder: false, mute: false },
        };
      }

      case "getInventory": {
        // EntityInventoryComponent is available in @minecraft/server stable
        const inv = player.getComponent("inventory") as
          | {
              container?: {
                size: number;
                getItem(
                  slot: number
                ):
                  | { typeId: string; amount: number; nameTag?: string }
                  | undefined;
              };
            }
          | undefined;
        const items: Array<{
          slot: number;
          typeId: string;
          amount: number;
          nameTag?: string;
        }> = [];
        if (inv?.container) {
          for (let i = 0; i < inv.container.size; i++) {
            const item = inv.container.getItem(i);
            if (item) {
              items.push({
                slot: i,
                typeId: item.typeId,
                amount: item.amount,
                ...(item.nameTag ? { nameTag: item.nameTag } : {}),
              });
            }
          }
        }
        return { id: task.id, statusCode: 0, statusMessage: "", data: items };
      }
    }
  } catch (e) {
    return { id: task.id, statusCode: -1, statusMessage: String(e) };
  }
}

function handleDimQuery(task: TaskDimQuery): TaskResult {
  if (task.query === "getTopSolidBlock") {
    try {
      const yMax = task.yMax ?? 319;
      // getTopmostBlock returns the highest non-air block at (x, z) below yMax.
      const block = getOverworld().getTopmostBlock(
        { x: task.x, z: task.z },
        yMax
      );
      if (block) {
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: {
            blockName: block.typeId,
            location: {
              x: block.location.x,
              y: block.location.y,
              z: block.location.z,
            },
          },
        };
      }
    } catch {
      // getTopmostBlock may not be available in all Bedrock versions; fall through.
    }
    return {
      id: task.id,
      statusCode: 0,
      statusMessage: "",
      data: {
        blockName: "minecraft:air",
        location: { x: task.x, y: 0, z: task.z },
      },
    };
  }
  return { id: task.id, statusCode: -1, statusMessage: "Unknown dimQuery" };
}

function handleWorldOp(task: TaskWorldOp): TaskResult {
  if (task.op === "getTime") {
    try {
      return {
        id: task.id,
        statusCode: 0,
        statusMessage: "",
        data: {
          // getAbsoluteTime() ≈ socket-be's `time query gametime`
          absoluteTime: world.getAbsoluteTime(),
          timeOfDay: world.getTimeOfDay(),
          day: world.getDay(),
        },
      };
    } catch (e) {
      return { id: task.id, statusCode: -1, statusMessage: String(e) };
    }
  }
  return { id: task.id, statusCode: -1, statusMessage: "Unknown worldOp" };
}

const TICKS_PER_SECOND = 20;
const MAX_ENTITIES = 64;
// A bounded block-read batch; the bridge awaits each batch before sending more.
const MAX_SCAN_LOCATIONS = 512;
const MAX_FIND_VOLUME = 4096;

function ok(id: string, data?: unknown): TaskResult {
  return {
    id,
    statusCode: 0,
    statusMessage: "",
    ...(data !== undefined ? { data } : {}),
  };
}

function fail(id: string, message: string): TaskResult {
  return { id, statusCode: -1, statusMessage: message };
}

function handleEffectOp(task: TaskEffectOp): TaskResult {
  const player = findPlayer(task.playerName);
  if (!player) return fail(task.id, `Player ${task.playerName} not found`);
  try {
    switch (task.op) {
      case "add": {
        if (!task.effect) return fail(task.id, "effect is required for add");
        const ticks = Math.max(
          1,
          Math.round((task.duration ?? 30) * TICKS_PER_SECOND)
        );
        player.addEffect(task.effect, ticks, {
          amplifier: task.amplifier ?? 0,
          showParticles: task.showParticles !== false,
        });
        return ok(task.id, { applied: true });
      }
      case "list": {
        const effects = player.getEffects().map((e) => ({
          type: e.typeId,
          duration: e.duration,
          amplifier: e.amplifier,
        }));
        return ok(task.id, { effects });
      }
      case "remove": {
        if (!task.effect) return fail(task.id, "effect is required for remove");
        const removed = player.removeEffect(task.effect);
        return ok(task.id, { removed });
      }
      case "clear": {
        let count = 0;
        for (const e of player.getEffects()) {
          if (player.removeEffect(e.typeId)) count++;
        }
        return ok(task.id, { cleared: count });
      }
    }
  } catch (e) {
    return fail(task.id, String(e));
  }
}

interface EntityQueryOpts {
  type?: string;
  location?: { x: number; y: number; z: number };
  maxDistance?: number;
  closest?: number;
  tags?: string[];
}

function handleEntityOp(task: TaskEntityOp): TaskResult {
  try {
    const opts: EntityQueryOpts = {};
    if (task.entityType) opts.type = task.entityType;
    if (task.tags && task.tags.length > 0) opts.tags = task.tags;

    let location = task.location;
    if (
      !location &&
      (task.maxDistance !== undefined || task.closest !== undefined)
    ) {
      const first = world.getPlayers()[0];
      if (!first)
        return fail(
          task.id,
          "No player online to resolve the entity search origin. Pass x, y, z."
        );
      location = first.location;
    }
    if (location) opts.location = location;
    if (task.maxDistance !== undefined) opts.maxDistance = task.maxDistance;
    if (task.closest !== undefined) opts.closest = task.closest;

    const entities = getOverworld().getEntities(opts);

    if (task.op === "count") {
      return ok(task.id, { count: entities.length });
    }
    if (task.op === "query") {
      const truncated = entities.length > MAX_ENTITIES;
      const list = entities.slice(0, MAX_ENTITIES).map((e) => ({
        id: e.id,
        typeId: e.typeId,
        location: { x: e.location.x, y: e.location.y, z: e.location.z },
        nameTag: e.nameTag,
        visual: entityVisual(e),
      }));
      return ok(task.id, { entities: list, count: entities.length, truncated });
    }
    if (task.op === "remove") {
      let count = 0;
      for (const e of entities) {
        try {
          // Players cannot be removed via the scripting API; skip them.
          if (e.typeId === "minecraft:player") continue;
          e.remove();
          count++;
        } catch {
          // Entity already gone / unremovable — skip.
        }
      }
      return ok(task.id, { removed: count });
    }
    if (task.op === "tag_add" || task.op === "tag_remove") {
      if (!task.tagName)
        return fail(task.id, "tagName is required for tag ops");
      let count = 0;
      for (const e of entities) {
        try {
          if (task.op === "tag_add") e.addTag(task.tagName);
          else e.removeTag(task.tagName);
          count++;
        } catch {
          // Skip entities that reject the tag mutation.
        }
      }
      return ok(task.id, { affected: count });
    }
    return fail(task.id, `Unknown entityOp: ${String(task.op)}`);
  } catch (e) {
    return fail(task.id, String(e));
  }
}

function readBlock(loc: { x: number; y: number; z: number }): {
  block: string;
  states: Record<string, string | number | boolean>;
} | null {
  let block: Block | undefined;
  try {
    block = getOverworld().getBlock(loc);
  } catch (error) {
    if (error instanceof Error && error.name === "LocationInUnloadedChunkError")
      return null;
    throw error;
  }
  if (!block) return null;
  return { block: block.typeId, states: block.permutation.getAllStates() };
}

const WORLD_MIN_Y = -64;
const WORLD_MAX_Y = 319;
/** Surfaces that getTopmostBlock looks straight through. */
const SEE_THROUGH_SURFACE = /water|lava|leaves/;
const LIQUID = /water|lava/;
/** Deepest liquid column walked when finding a water/lava surface. */
const MAX_LIQUID_DEPTH = 64;

interface SurfaceColumn {
  x: number;
  z: number;
  y: number | null;
  blockName: string | null;
  /** Solid ground under a water/lava/leaves surface (omitted otherwise). */
  groundY?: number;
  groundBlock?: string;
}

/**
 * The surface of one column as seen from above: the first block a downward
 * ray hits (leaves count; passable plants/torches don't), then any liquid
 * stacked on top of it. getTopmostBlock alone skips water and leaves —
 * ponds read as their floor and trees as bare trunks — so it only supplies
 * the ground under leaves, and serves as the fallback if the raycast is
 * unavailable. BDS 1.26 rays pass through water even with
 * includeLiquidBlocks, hence the explicit walk up through liquid.
 */
function surfaceColumn(x: number, z: number, yMax: number): SurfaceColumn {
  const dim = getOverworld();
  const top = Math.min(yMax, WORLD_MAX_Y);
  const topmost = (): Block | undefined => {
    try {
      return dim.getTopmostBlock({ x, z }, yMax);
    } catch {
      return undefined; // unloaded chunk
    }
  };
  const raycast = (): Block | undefined => {
    try {
      return dim.getBlockFromRay(
        { x: x + 0.5, y: top + 0.999, z: z + 0.5 },
        { x: 0, y: -1, z: 0 },
        {
          includeLiquidBlocks: true,
          includePassableBlocks: false,
          maxDistance: top + 1 - WORLD_MIN_Y,
        }
      )?.block;
    } catch {
      return undefined;
    }
  };
  const hit = raycast() ?? topmost();
  if (!hit) return { x, z, y: null, blockName: null };

  // Liquid resting on the hit block: its top is the surface, the hit the floor.
  let surface: Block = hit;
  for (
    let y = hit.location.y + 1;
    y <= Math.min(top, hit.location.y + MAX_LIQUID_DEPTH);
    y++
  ) {
    let above: Block | undefined;
    try {
      above = dim.getBlock({ x, y, z });
    } catch {
      break;
    }
    if (!above || !LIQUID.test(above.typeId)) break;
    surface = above;
  }

  const col: SurfaceColumn = {
    x,
    z,
    y: surface.location.y,
    blockName: surface.typeId,
  };
  if (surface !== hit && !LIQUID.test(hit.typeId)) {
    col.groundY = hit.location.y;
    col.groundBlock = hit.typeId;
  } else if (SEE_THROUGH_SURFACE.test(surface.typeId)) {
    const g = topmost();
    if (g && g.location.y < surface.location.y) {
      col.groundY = g.location.y;
      col.groundBlock = g.typeId;
    }
  }
  return col;
}

/** Direction enum string → wire index (Up, Down, North, South, East, West). */
const FACE_INDEX: Record<string, number> = {
  Up: 0,
  Down: 1,
  North: 2,
  South: 3,
  East: 4,
  West: 5,
};
/** Blocks a view ray continues through (at most VIEW_SEE_THROUGH times). */
const SEE_THROUGH_VIEW = /glass|^minecraft:ice$|iron_bars/;
const VIEW_SEE_THROUGH = 3;
const MAX_VIEW_RAYS = 4096;
/** Ints per ray on the wire: palette+1 (0 = miss), face (+8 if seen through glass), block x, y, z, distance×10. */
const VIEW_STRIDE = 6;

/**
 * First-person view: one block ray per pixel for rows [rowStart, rowEnd)
 * of a width×height frame. Rays use the real collision shapes (stairs,
 * slabs, fences) and continue through glass so rooms are visible through
 * windows. Returned compactly as a palette + VIEW_STRIDE ints per ray.
 */
async function castView(task: TaskBlockQueryOp): Promise<TaskResult> {
  const { eye, forward: f, right: r, up: u } = task;
  const width = task.width ?? 0;
  const height = task.height ?? 0;
  const rowStart = task.rowStart ?? 0;
  const rowEnd = Math.min(task.rowEnd ?? height, height);
  const maxDistance = Math.min(task.maxDistance ?? 64, 160);
  if (!eye || !f || !r || !u || !width || !height || rowEnd <= rowStart)
    return fail(
      task.id,
      "view requires eye, forward, right, up, width, height"
    );
  if (width * (rowEnd - rowStart) > MAX_VIEW_RAYS)
    return fail(task.id, `view capped at ${MAX_VIEW_RAYS} rays per call`);
  const tanX = task.tanX ?? 1;
  const tanY = task.tanY ?? 0.5625;
  const dim = getOverworld();
  const palette: string[] = [];
  const paletteIndex = new Map<string, number>();
  const rays: number[] = [];

  for (let j = rowStart; j < rowEnd; j++) {
    for (let i = 0; i < width; i++) {
      // Checking the native clock for every ray is itself significant work.
      // At most 16 primary rays (64 glass passes) run between checkpoints.
      if ((j * width + i) % 16 === 0) {
        const pause = workBudget.checkpoint();
        if (pause) await pause;
      }
      const sx = ((2 * (i + 0.5)) / width - 1) * tanX;
      const sy = (1 - (2 * (j + 0.5)) / height) * tanY;
      let dx = f.x + sx * r.x + sy * u.x;
      let dy = f.y + sx * r.y + sy * u.y;
      let dz = f.z + sx * r.z + sy * u.z;
      const len = Math.hypot(dx, dy, dz) || 1;
      dx /= len;
      dy /= len;
      dz /= len;
      const dir = { x: dx, y: dy, z: dz };

      let origin = { x: eye.x, y: eye.y, z: eye.z };
      let travelled = 0;
      let throughGlass = 0;
      let result: number[] = [0, 0, 0, 0, 0, 0];
      for (let pass = 0; pass <= VIEW_SEE_THROUGH; pass++) {
        let hit: BlockRaycastHit | undefined;
        try {
          hit = dim.getBlockFromRay(origin, dir, {
            includeLiquidBlocks: true,
            includePassableBlocks: true,
            maxDistance: maxDistance - travelled,
          });
        } catch {
          hit = undefined; // unloaded chunk
        }
        if (!hit) break;
        const b = hit.block.location;
        const hp = {
          x: b.x + hit.faceLocation.x,
          y: b.y + hit.faceLocation.y,
          z: b.z + hit.faceLocation.z,
        };
        const seg = Math.hypot(
          hp.x - origin.x,
          hp.y - origin.y,
          hp.z - origin.z
        );
        const typeId = hit.block.typeId;
        if (
          pass < VIEW_SEE_THROUGH &&
          SEE_THROUGH_VIEW.test(typeId) &&
          !typeId.includes("tinted")
        ) {
          // Step out of the glass block's cell and keep going.
          const exit = (p: number, d: number, c: number) =>
            d > 0 ? (c + 1 - p) / d : d < 0 ? (c - p) / d : Infinity;
          const t =
            Math.min(
              exit(hp.x, dx, b.x),
              exit(hp.y, dy, b.y),
              exit(hp.z, dz, b.z)
            ) + 0.001;
          travelled += seg + t;
          origin = { x: hp.x + dx * t, y: hp.y + dy * t, z: hp.z + dz * t };
          throughGlass = 8;
          if (travelled >= maxDistance) break;
          continue;
        }
        let pi = paletteIndex.get(typeId);
        if (pi === undefined) {
          pi = palette.length;
          palette.push(typeId);
          paletteIndex.set(typeId, pi);
        }
        result = [
          pi + 1,
          (FACE_INDEX[hit.face] ?? 0) + throughGlass,
          b.x,
          b.y,
          b.z,
          Math.round((travelled + seg) * 10),
        ];
        break;
      }
      if (result[0] === 0 && throughGlass) result[1] = throughGlass;
      for (const v of result) rays.push(v);
    }
  }
  return ok(task.id, { palette, rays, stride: VIEW_STRIDE, rowStart, rowEnd });
}

async function handleBlockQueryOp(task: TaskBlockQueryOp): Promise<TaskResult> {
  try {
    switch (task.op) {
      case "describe":
        return ok(task.id, describeBlock(task.blockType ?? ""));
      case "catalog":
        return ok(task.id, searchBlocks(task.prefix, task.offset));
      case "loaded": {
        if (!task.from || !task.to)
          return fail(task.id, "loaded requires from/to");
        const dimension = getOverworld();
        return ok(
          task.id,
          await probeLoadedRegion(
            task.from,
            task.to,
            (location) => dimension.getBlock(location)?.isValid === true,
            () => workBudget.checkpoint()
          )
        );
      }
      case "get": {
        if (
          task.x === undefined ||
          task.y === undefined ||
          task.z === undefined
        ) {
          return fail(task.id, "get requires x, y, z");
        }
        const loc = { x: task.x, y: task.y, z: task.z };
        const r = readBlock(loc);
        if (!r)
          return ok(task.id, {
            block: null,
            states: {},
            location: loc,
            loaded: false,
            unloaded: true,
          });
        return ok(task.id, { ...r, location: loc, loaded: true });
      }
      case "scan": {
        const locs = task.locations ?? [];
        if (locs.length === 0) return fail(task.id, "scan requires locations");
        if (locs.length > MAX_SCAN_LOCATIONS) {
          return fail(
            task.id,
            `scan capped at ${MAX_SCAN_LOCATIONS} locations per call`
          );
        }
        const blocks = [];
        for (const [index, l] of locs.entries()) {
          if (index % 16 === 0) {
            const pause = workBudget.checkpoint();
            if (pause) await pause;
          }
          const r = readBlock(l);
          blocks.push({
            x: l.x,
            y: l.y,
            z: l.z,
            block: r ? r.block : null,
            states: r ? r.states : {},
            loaded: r !== null,
          });
        }
        return ok(task.id, { blocks });
      }
      case "find": {
        if (!task.from || !task.to || !task.blockType) {
          return fail(task.id, "find requires from, to, blockType");
        }
        const minX = Math.min(task.from.x, task.to.x);
        const maxX = Math.max(task.from.x, task.to.x);
        const minY = Math.min(task.from.y, task.to.y);
        const maxY = Math.max(task.from.y, task.to.y);
        const minZ = Math.min(task.from.z, task.to.z);
        const maxZ = Math.max(task.from.z, task.to.z);
        const volume =
          (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
        if (volume > MAX_FIND_VOLUME) {
          return fail(
            task.id,
            `find volume ${volume} exceeds ${MAX_FIND_VOLUME}`
          );
        }
        const want = task.blockType.includes(":")
          ? task.blockType
          : `minecraft:${task.blockType}`;
        const matches: Array<{ x: number; y: number; z: number }> = [];
        let unknown = 0,
          read = 0;
        for (let y = minY; y <= maxY; y++) {
          for (let z = minZ; z <= maxZ; z++) {
            for (let x = minX; x <= maxX; x++) {
              if (read++ % 16 === 0) {
                const pause = workBudget.checkpoint();
                if (pause) await pause;
              }
              const r = readBlock({ x, y, z });
              if (!r) unknown++;
              if (r && r.block === want) matches.push({ x, y, z });
            }
          }
        }
        return ok(task.id, {
          matches,
          count: matches.length,
          unknown,
          complete: unknown === 0,
        });
      }
      case "view":
        return await castView(task);
      case "heightmap": {
        const cols = task.columns ?? [];
        if (cols.length === 0)
          return fail(task.id, "heightmap requires columns");
        const yMax = task.yMax ?? 320;
        const columns = [];
        for (const { x, z } of cols) {
          const pause = workBudget.checkpoint();
          if (pause) await pause;
          columns.push(surfaceColumn(x, z, yMax));
        }
        return ok(task.id, { columns });
      }
    }
  } catch (e) {
    return fail(task.id, String(e));
  }
}

function handleSoundOp(task: TaskSoundOp): TaskResult {
  try {
    if (task.op === "play_player") {
      if (!task.playerName)
        return fail(task.id, "playerName is required for play_player");
      const player = findPlayer(task.playerName);
      if (!player) return fail(task.id, `Player ${task.playerName} not found`);
      player.playSound(task.sound, {
        ...(task.volume !== undefined ? { volume: task.volume } : {}),
        ...(task.pitch !== undefined ? { pitch: task.pitch } : {}),
        ...(task.location ? { location: task.location } : {}),
      });
      return ok(task.id, { played: true });
    }
    if (task.op === "play_world") {
      if (!task.location)
        return fail(task.id, "location is required for play_world");
      getOverworld().playSound(task.sound, task.location, {
        ...(task.volume !== undefined ? { volume: task.volume } : {}),
        ...(task.pitch !== undefined ? { pitch: task.pitch } : {}),
      });
      return ok(task.id, { played: true });
    }
    return fail(task.id, `Unknown soundOp: ${String(task.op)}`);
  } catch (e) {
    return fail(task.id, String(e));
  }
}

function handlePersistOp(task: TaskPersistOp): TaskResult {
  try {
    if (
      task.key?.startsWith("mcp_agents:") &&
      ["set", "delete"].includes(task.op)
    )
      return fail(task.id, "RESERVED_NAMESPACE");
    let target: typeof world | Player;
    if (task.scope === "world") {
      target = world;
    } else {
      if (!task.playerName)
        return fail(task.id, "playerName is required for player scope");
      const player = findPlayer(task.playerName);
      if (!player) return fail(task.id, `Player ${task.playerName} not found`);
      target = player;
    }
    switch (task.op) {
      case "get": {
        if (!task.key) return fail(task.id, "key is required for get");
        const value = target.getDynamicProperty(task.key);
        return ok(task.id, { value: value ?? null });
      }
      case "set": {
        if (!task.key) return fail(task.id, "key is required for set");
        target.setDynamicProperty(task.key, task.value);
        return ok(task.id, { set: true });
      }
      case "delete": {
        if (!task.key) return fail(task.id, "key is required for delete");
        target.setDynamicProperty(task.key, undefined);
        return ok(task.id, { deleted: true });
      }
      case "list_keys": {
        return ok(task.id, { keys: target.getDynamicPropertyIds() });
      }
    }
  } catch (e) {
    return fail(task.id, String(e));
  }
}

async function handleBlockWriteOp(task: TaskBlockWriteOp): Promise<TaskResult> {
  try {
    const mode = task.mode ?? "replace";
    if (
      !["replace", "keep", "destroy", "hollow", "outline"].includes(mode) ||
      (task.op === "set" && (mode === "hollow" || mode === "outline"))
    )
      return fail(task.id, "Unsupported block placement mode");
    const first = task.op === "set" ? task.location : task.from;
    const last = task.op === "set" ? task.location : task.to;
    if (!first || !last)
      return fail(task.id, "Block write coordinates required");
    if (
      ![first.x, first.y, first.z, last.x, last.y, last.z].every(
        Number.isSafeInteger
      ) ||
      Math.min(first.y, last.y) < -64 ||
      Math.max(first.y, last.y) > 319
    )
      return fail(
        task.id,
        "Block coordinates must be integers with Y -64..319"
      );
    const lo = {
      x: Math.min(first.x, last.x),
      y: Math.min(first.y, last.y),
      z: Math.min(first.z, last.z),
    };
    const hi = {
      x: Math.max(first.x, last.x),
      y: Math.max(first.y, last.y),
      z: Math.max(first.z, last.z),
    };
    if ((hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1) > 32768)
      return fail(task.id, "Block fill exceeds 32768 cells");
    const permutation = BlockPermutation.resolve(
      task.blockId,
      task.blockStates
    );
    // resolve() can silently ignore a state not belonging to this block.
    // Verify every requested name/value against the resolved permutation
    // before touching the world, including batches and destroy commands.
    const resolvedStates = permutation.getAllStates();
    for (const [name, value] of Object.entries(task.blockStates ?? {})) {
      if (
        !Object.prototype.hasOwnProperty.call(resolvedStates, name) ||
        resolvedStates[name] !== value
      )
        return fail(
          task.id,
          `Invalid state ${name}=${JSON.stringify(value)} for ${permutation.type.id}`
        );
    }
    const dimension = getOverworld();

    // Destruction must go through the engine command to preserve drops,
    // containers, block-breaking events and game-rule behavior. Serialize the
    // resolved permutation, so no user-provided command fragments are used.
    if (mode === "destroy") {
      const states = Object.entries(permutation.getAllStates())
        .map(
          ([name, value]) => `${JSON.stringify(name)}=${JSON.stringify(value)}`
        )
        .join(",");
      const prefix =
        task.op === "set"
          ? `setblock ${lo.x} ${lo.y} ${lo.z}`
          : `fill ${lo.x} ${lo.y} ${lo.z} ${hi.x} ${hi.y} ${hi.z}`;
      // Bedrock can report successCount=0 after successfully destroying a
      // whole fill (notably when replacing with air). It is command-status
      // metadata, not an authoritative changed-block receipt. Retain the
      // candidate cells and verify their actual permutations instead.
      const candidates: Vec3[] = [];
      let inspected = 0;
      for (let x = lo.x; x <= hi.x; x++)
        for (let y = lo.y; y <= hi.y; y++)
          for (let z = lo.z; z <= hi.z; z++) {
            if (inspected++ % 256 === 0) {
              const pause = workBudget.checkpoint();
              if (pause) await pause;
            }
            const location = { x, y, z };
            const current = dimension.getBlock(location);
            if (!current) return fail(task.id, "Destroy region is not loaded");
            // Air-to-air is a no-op. Replacing a solid block with its own
            // type still destroys/recreates it and must count its drops.
            if (permutation.type.id !== "minecraft:air" || !current.isAir)
              candidates.push(location);
          }
      if (candidates.length === 0) return ok(task.id, { placed: 0 });
      dimension.runCommand(
        `${prefix} ${permutation.type.id} [${states}] destroy`
      );
      const expectedStates = permutation.getAllStates();
      let placed = 0;
      for (const [index, location] of candidates.entries()) {
        if (index % 256 === 0) {
          const pause = workBudget.checkpoint();
          if (pause) await pause;
        }
        if (
          dimension
            .getBlock(location)
            ?.permutation.matches(permutation.type.id, expectedStates)
        )
          placed++;
      }
      return ok(task.id, { placed });
    }
    if (task.op === "set") {
      const existing = dimension.getBlock(lo);
      if (!existing) return fail(task.id, "Block is not loaded");
      if (mode === "keep" && !existing.isAir) return ok(task.id, { placed: 0 });
      dimension.setBlockPermutation(lo, permutation);
      return ok(task.id, { placed: 1 });
    }
    if (task.op !== "fill")
      return fail(task.id, `Unknown blockWriteOp: ${String(task.op)}`);

    let placed = 0;
    const fill = async (
      from: Vec3,
      to: Vec3,
      value = permutation
    ): Promise<void> => {
      const result = dimension.fillBlocks(new BlockVolume(from, to), value, {
        ignoreChunkBoundErrors: true,
        ...(mode === "keep"
          ? { blockFilter: { includeTypes: ["minecraft:air"] } }
          : {}),
      });
      // Capacity counts the whole bounding box; iterate actual placements.
      for (const _ of result.getBlockLocationIterator()) {
        if (placed % 256 === 0) {
          const pause = workBudget.checkpoint();
          if (pause) await pause;
        }
        placed++;
      }
    };
    const hasInterior =
      hi.x - lo.x >= 2 && hi.y - lo.y >= 2 && hi.z - lo.z >= 2;
    if ((mode === "outline" || mode === "hollow") && hasInterior) {
      // Six disjoint faces avoid duplicate counts. Interior stays untouched
      // for outline and is explicitly cleared for hollow.
      await fill(lo, { ...hi, y: lo.y });
      await fill({ ...lo, y: hi.y }, hi);
      await fill({ ...lo, y: lo.y + 1 }, { ...hi, x: lo.x, y: hi.y - 1 });
      await fill({ ...lo, x: hi.x, y: lo.y + 1 }, { ...hi, y: hi.y - 1 });
      await fill(
        { x: lo.x + 1, y: lo.y + 1, z: lo.z },
        { x: hi.x - 1, y: hi.y - 1, z: lo.z }
      );
      await fill(
        { x: lo.x + 1, y: lo.y + 1, z: hi.z },
        { x: hi.x - 1, y: hi.y - 1, z: hi.z }
      );
      if (mode === "hollow")
        await fill(
          { x: lo.x + 1, y: lo.y + 1, z: lo.z + 1 },
          { x: hi.x - 1, y: hi.y - 1, z: hi.z - 1 },
          BlockPermutation.resolve("minecraft:air")
        );
    } else {
      await fill(lo, hi);
    }
    return ok(task.id, { placed });
  } catch (e) {
    return fail(task.id, String(e));
  }
}

async function handleBlockWriteBatch(
  task: TaskBlockWriteBatchOp
): Promise<TaskResult> {
  if (
    !Array.isArray(task.operations) ||
    task.operations.length === 0 ||
    task.operations.length > 64
  )
    return fail(task.id, "Block write batch capped at 64 operations");
  const receipts: Array<{ success: boolean; placed?: number; error?: string }> =
    [];
  for (const operation of task.operations) {
    const pause = workBudget.checkpoint();
    if (pause) await pause;
    const { from, to, blockId, states } = operation;
    const single = from.x === to.x && from.y === to.y && from.z === to.z;
    const result = await handleBlockWriteOp({
      type: "blockWriteOp",
      id: task.id,
      blockId,
      op: single ? "set" : "fill",
      ...(single ? { location: from } : { from, to }),
      ...(states ? { blockStates: states } : {}),
    });
    const benign = /0 blocks? filled/i.test(result.statusMessage);
    const data = result.data as { placed?: number } | undefined;
    const success = result.statusCode >= 0 || benign;
    receipts.push(
      success
        ? { success: true, placed: benign ? 0 : (data?.placed ?? 0) }
        : { success: false, error: result.statusMessage }
    );
    if (!success && task.stopOnError !== false) break;
  }
  return ok(task.id, { receipts });
}

function handleScoreboardOp(task: TaskScoreboardOp): TaskResult {
  try {
    switch (task.op) {
      case "getObjectives": {
        const objectives = world.scoreboard.getObjectives().map((o) => ({
          id: o.id,
          displayName: o.displayName,
        }));
        return ok(task.id, { objectives });
      }
      case "getScore": {
        if (!task.objectiveId || !task.player) {
          return fail(task.id, "objectiveId and player required");
        }
        const objective = world.scoreboard.getObjective(task.objectiveId);
        if (!objective)
          return fail(task.id, `Objective ${task.objectiveId} not found`);
        const participant = findPlayer(task.player) ?? task.player;
        const score = objective.getScore(participant);
        return ok(task.id, { score: score ?? 0 });
      }
      case "getScores": {
        if (!task.player) return fail(task.id, "player required");
        const scores: Array<{ objective: string; score: number }> = [];
        for (const obj of world.scoreboard.getObjectives()) {
          const participant = findPlayer(task.player) ?? task.player;
          const score = obj.getScore(participant);
          if (score !== undefined) scores.push({ objective: obj.id, score });
        }
        return ok(task.id, { scores });
      }
    }
  } catch (e) {
    return fail(task.id, String(e));
  }
}

async function executeTask(task: Task): Promise<TaskResult> {
  const pause = workBudget.checkpoint();
  if (pause) await pause;
  switch (task.type) {
    case "jobOp":
      return Promise.resolve(handleJob(task));
    case "agentOp": {
      const result = handleAgent(task);
      const state = result.data as AgentSnapshot | undefined;
      if (
        result.statusCode >= 0 &&
        state?.entity_id &&
        (task.input.action === "rename" || task.input.action === "join")
      ) {
        const p = world.getPlayers().find((p) => p.id === state.entity_id);
        if (p)
          void post("/api/event", {
            type: "playerUpdate",
            playerName: p.name,
            player: buildPackPlayer(p),
          }).catch(() => {
            /* next hello refreshes metadata */
          });
      }
      return result;
    }
    case "cmd":
      return Promise.resolve(handleCmd(task));
    case "playerOp":
      return handlePlayerOp(task);
    case "dimQuery":
      return Promise.resolve(handleDimQuery(task));
    case "worldOp":
      return Promise.resolve(handleWorldOp(task));
    case "effectOp":
      return Promise.resolve(handleEffectOp(task));
    case "entityOp":
      return Promise.resolve(handleEntityOp(task));
    case "blockQueryOp":
      return Promise.resolve(handleBlockQueryOp(task));
    case "soundOp":
      return Promise.resolve(handleSoundOp(task));
    case "persistOp":
      return Promise.resolve(handlePersistOp(task));
    case "blockWriteOp":
      return Promise.resolve(handleBlockWriteOp(task));
    case "blockWriteBatchOp":
      return handleBlockWriteBatch(task);
    case "scoreboardOp":
      return Promise.resolve(handleScoreboardOp(task));
    case "biomeOp":
      return Promise.resolve(handleBiomeOp(task));
  }
}

// ─── Poll loop ────────────────────────────────────────────────────────────────

let polling = false;
let registered = false;

/**
 * One self-healing cycle: (re)register with the bridge if needed, then poll
 * and execute tasks.
 *
 * The bridge runs as an ephemeral container that is recreated on every MCP
 * session (see .mcp.json), so registration is NOT one-shot: whenever a poll
 * fails (bridge gone) or the bridge reports it doesn't know this pack
 * (connected:false — a fresh container), we drop `registered` and re-send
 * hello on the next tick. A single interval drives this; there is never a
 * second poll loop to leak.
 */
async function tick(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    if (!registered) {
      try {
        await sendHello();
        registered = true;
      } catch {
        return; // bridge not up yet; retry next tick
      }
    }

    const res = await poll();
    if (res === null || !res.connected) {
      // Bridge gone, or a new bridge container that hasn't seen our hello.
      registered = false;
      return;
    }
    if (res.tasks.length === 0) return;

    await runTaskBatch(
      res.tasks,
      async (task) => {
        const started = Date.now();
        const result = await executeTask(task);
        return { ...result, executionMs: Date.now() - started };
      },
      (results) => post("/api/results", results),
      () => Date.now(),
      (task) =>
        (task.type === "blockQueryOp" &&
          (task.op === "view" || task.op === "find")) ||
        task.type === "blockWriteBatchOp" ||
        task.type === "blockWriteOp" ||
        (task.type === "biomeOp" && task.op === "locate")
    );
  } catch {
    // Any unexpected failure: force re-registration on the next tick.
    registered = false;
  } finally {
    polling = false;
  }
}

// ─── Hello / registration ─────────────────────────────────────────────────────

function buildPackPlayer(p: Player): Record<string, unknown> {
  return {
    name: p.name,
    xuid: null, // Entity IDs are not Xbox account IDs.
    isLocalPlayer: false,
    isValid: p.isValid,
    isLoaded: true,
    rawName: p.nameTag || p.name,
    uniqueId: p.id,
    uuid: null,
    deviceId: null,
  };
}

async function sendHello(): Promise<void> {
  const players = world.getPlayers();
  const localPlayer = players[0] ?? null;

  await post("/api/hello", {
    packVersion: PACK_VERSION,
    agentGeneration,
    capabilities: {
      simulatedPlayer: true,
      biomes: true,
      bulkBlockWrites: true,
      blockWriteModes: true,
      regionReadiness: true,
    },
    worldName: "BDS World",
    localPlayer: localPlayer ? buildPackPlayer(localPlayer) : null,
    players: players.map(buildPackPlayer),
  });
}

// ─── Event subscriptions ──────────────────────────────────────────────────────

world.afterEvents.playerSpawn.subscribe((ev) => {
  void post("/api/event", {
    type: ev.initialSpawn ? "playerJoin" : "playerUpdate",
    playerName: ev.player.name,
    player: buildPackPlayer(ev.player),
  });
});

world.afterEvents.playerLeave.subscribe((ev) => {
  void post("/api/event", {
    type: "playerLeave",
    playerName: ev.playerName,
  });
});

// chatSend is on beforeEvents in beta API but not declared in stable @minecraft/server types.
interface ChatSendEvent {
  sender: { name: string };
  message: string;
}
(
  world.beforeEvents as unknown as {
    chatSend?: { subscribe(cb: (ev: ChatSendEvent) => void): void };
  }
).chatSend?.subscribe((ev) => {
  void post("/api/event", {
    type: "chat",
    sender: ev.sender.name,
    message: ev.message,
  });
});

// ─── Startup ──────────────────────────────────────────────────────────────────

// Single driver: registers, polls, and re-registers on bridge loss. Runs
// every POLL_INTERVAL_TICKS (~50 ms); the `polling` guard prevents overlap.
let previousTickAt = 0;
let tickIntervals: number[] = [];
let metricsPosting = false;
system.runInterval(() => {
  const now = Date.now();
  if (previousTickAt > 0 && tickIntervals.length < 256)
    tickIntervals.push(Math.max(0, now - previousTickAt));
  previousTickAt = now;
  // Wall-clock tick intervals, not CPU/MSPT. Bound memory and keep telemetry
  // out of block/raycast loops. This heartbeat also covers long native tasks.
  if (registered && tickIntervals.length >= 100 && !metricsPosting) {
    const sample = tickIntervals;
    tickIntervals = [];
    metricsPosting = true;
    void post("/api/metrics", { tickIntervalsMs: sample })
      .catch(() => {
        /* diagnostics are best-effort; polling owns reconnect */
      })
      .finally(() => {
        metricsPosting = false;
      });
  }
  void tick();
}, POLL_INTERVAL_TICKS);
