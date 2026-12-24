import { SCAN_LIMITS } from "../../src/utils/constants/scan-limits.js";
import {
  surfaceLocations,
  encodeSurface,
  ViewRays,
} from "../../behavior-pack/src/compact-reads.js";
import {
  regionScanLayout,
  regionSelection,
  regionLocation,
  RegionPalette,
} from "../../behavior-pack/src/region-scan.js";
import { JobEngine } from "../../src/jobs/engine.js";
import {
  validWriteBatch,
  type BlockWriteReceipt,
} from "../../src/types/block-writes.js";
import type { EntityVisual } from "../../src/utils/render/views.js";
/**
 * In-memory Minecraft world model for full-stack integration tests.
 *
 * This is the "richer scripted fixtures" backend. It is a faithful re-
 * implementation of every task handler in `behavior-pack/src/main.ts`
 * (the real behavior pack), but backed by a mutable in-memory model instead
 * of a live Bedrock world. That faithfulness is the whole point: a tool that
 * works against this model works against the real pack, because both speak
 * the exact same `Task` → `TaskResult` wire contract.
 *
 * Crucially, command effects are *modelled*: a `setblock` / `fill` arriving as
 * a `cmd` task mutates the block map, and a later `blockQueryOp` reads it back.
 * That makes real build-then-verify round-trips possible in CI with no
 * Minecraft and no Docker.
 *
 * The model intentionally diverges from BDS in only one documented way:
 * unknown/unmodelled commands are accepted as success (statusCode 0), the
 * same way a real server would accept any syntactically-valid command we
 * don't bother simulating. Tests assert on the recorded command strings for
 * those, not on world state.
 */

import type { Task, TaskResult } from "../../src/transport/pack-bridge.js";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface StoredBlock {
  block: string;
  states: Record<string, string | number | boolean>;
}

export interface FakePlayerState {
  name: string;
  dimension?: string;
  location: Vec3;
  /** Minecraft rotation: y = yaw, x = pitch. */
  rotation: { x: number; y: number };
  tags: string[];
  abilities: Record<string, boolean>;
  inventory: Array<{
    slot: number;
    typeId: string;
    amount: number;
    nameTag?: string;
  }>;
  effects: Array<{ type: string; duration: number; amplifier: number }>;
  dynamicProps: Map<string, string | number | boolean>;
}

export interface FakeEntityState {
  visual?: EntityVisual;
  id: string;
  typeId: string;
  location: Vec3;
  nameTag: string;
  tags: string[];
}

const TICKS_PER_SECOND = 20;
const MAX_ENTITIES = 64;
const MAX_SCAN_LOCATIONS = 512;
const MAX_FIND_VOLUME = 4096;

function key(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

/** Mirror BaseTool.normalizeBlockId so stored typeIds look like the pack's. */
export function normalizeBlockId(id: string): string {
  const t = id.trim();
  if (!t.includes(":")) return `minecraft:${t.toLowerCase()}`;
  return t.toLowerCase();
}

/**
 * Parse the block argument of a setblock/fill command, including an optional
 * Bedrock block-state suffix: `minecraft:oak_log["pillar_axis"="x"]` or
 * `oak_stairs[weirdo_direction=1]`. Tolerant by design.
 */
function parseBlockArg(raw: string): StoredBlock {
  const m = /^([^[\]]+)(\[(.*)\])?$/.exec(raw.trim());
  if (!m) return { block: normalizeBlockId(raw), states: {} };
  const block = normalizeBlockId(m[1] as string);
  const states: Record<string, string | number | boolean> = {};
  const inner = m[3];
  if (inner && inner.trim().length > 0) {
    for (const pair of inner.split(",")) {
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim().replace(/^"|"$/g, "");
      const vRaw = pair.slice(eq + 1).trim();
      let v: string | number | boolean;
      if (/^"-?\d+(\.\d+)?"$/.test(vRaw)) {
        // quoted numeric → keep as string (Bedrock string state)
        v = vRaw.replace(/^"|"$/g, "");
      } else if (vRaw === "true" || vRaw === "false") {
        v = vRaw === "true";
      } else if (/^-?\d+$/.test(vRaw)) {
        v = parseInt(vRaw, 10);
      } else {
        v = vRaw.replace(/^"|"$/g, "");
      }
      states[k] = v;
    }
  }
  return { block, states };
}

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

export interface FakeWorldOptions {
  worldName?: string;
  /** Seed players. Defaults to a single local player "Gaby" at (0,64,0). */
  players?: FakePlayerState[];
}

export function makePlayer(
  name: string,
  overrides: Partial<FakePlayerState> = {}
): FakePlayerState {
  return {
    name,
    location: { x: 0, y: 64, z: 0 },
    rotation: { x: 0, y: 0 },
    tags: [],
    abilities: { mayfly: false, worldbuilder: false, mute: false },
    inventory: [],
    effects: [],
    dynamicProps: new Map(),
    ...overrides,
  };
}

/**
 * The in-memory world. `executeTask` is the single entry point and is a
 * drop-in behavioural equivalent of `executeTask` in behavior-pack/src/main.ts.
 */
const MIN_LOCATE_SIZE = 128;
const MAX_LOCATE_SIZE = 8000;

function shortDimension(id: string): string {
  return id.replace(/^minecraft:/, "");
}

export interface FakeBiomeLocate {
  found: Vec3 | null;
  origin: Vec3;
  dimension: string;
  size: number;
  elapsedMs: number;
}

/** Splits a command like the game: quotes hold a word with spaces together. */
function commandWords(command: string): string[] {
  return (command.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? []).map((word) =>
    word.startsWith('"') ? (JSON.parse(word) as string) : word
  );
}

export class FakeWorld {
  readonly jobs = new JobEngine("fake-generation", {
    acquire: () => undefined,
    start: (op) => ({
      poll: () => {
        const r =
          op.type === "command"
            ? this.executeTask({ type: "cmd", id: "job", cmd: op.command })
            : op.type === "set"
              ? this.executeTask({
                  type: "blockWriteOp",
                  id: "job",
                  op: "set",
                  blockId: op.block,
                  location: op.position,
                  ...(op.states ? { blockStates: op.states } : {}),
                })
              : op.type === "fill"
                ? this.executeTask({
                    type: "blockWriteOp",
                    id: "job",
                    op: "fill",
                    blockId: op.block,
                    from: op.from,
                    to: op.to,
                    ...(op.states ? { blockStates: op.states } : {}),
                  })
                : {
                    statusCode: -1,
                    statusMessage: "Fake gameplay unsupported",
                  };
        return { success: r.statusCode >= 0, message: r.statusMessage };
      },
      cancel: () => {},
    }),
    release: () => {},
  });
  readonly worldName: string;
  private blocks = new Map<string, StoredBlock>();
  players: FakePlayerState[];
  entities: FakeEntityState[] = [];
  worldProps = new Map<string, string | number | boolean>();
  time = { absoluteTime: 0, timeOfDay: 1000, day: 0 };
  weather = "clear";
  /** Biome registry served by biomeOp list. */
  biomeTypes: Array<{ id: string; tags: string[] }> = [
    { id: "minecraft:plains", tags: ["overworld", "plains"] },
    { id: "minecraft:cherry_grove", tags: ["overworld", "mountain"] },
    {
      id: "minecraft:mushroom_island",
      tags: ["overworld", "mooshroom_island"],
    },
    { id: "minecraft:hell", tags: ["nether", "nether_wastes"] },
    { id: "minecraft:the_end", tags: ["the_end"] },
  ];
  /** Where biomeOp locate "finds" each biome; get reports defaultBiome. */
  /** maxBox models the engine's coarse sampling: bigger boxes miss the site. */
  biomeSites: Array<{
    biome: string;
    dimension: string;
    location: Vec3;
    maxBox?: number;
  }> = [];
  defaultBiome = "minecraft:plains";
  /** objectiveId → { displayName, scores: player→score }. */
  scoreboard = new Map<
    string,
    { displayName: string; scores: Map<string, number> }
  >();

  /** Every raw command string that arrived as a `cmd` task, in order. */
  readonly commandLog: string[] = [];
  private entitySeq = 0;

  constructor(opts: FakeWorldOptions = {}) {
    this.worldName = opts.worldName ?? "FakeWorld";
    this.players = opts.players ?? [makePlayer("Gaby")];
  }

  // ── Direct world helpers (for test setup / assertions) ───────────────────

  setBlockDirect(
    x: number,
    y: number,
    z: number,
    block: string,
    states: Record<string, string | number | boolean> = {}
  ): void {
    this.blocks.set(key(x, y, z), { block: normalizeBlockId(block), states });
  }

  getBlockDirect(x: number, y: number, z: number): StoredBlock {
    return (
      this.blocks.get(key(x, y, z)) ?? { block: "minecraft:air", states: {} }
    );
  }

  blockCount(): number {
    return this.blocks.size;
  }

  findPlayer(name: string): FakePlayerState | undefined {
    return this.players.find((p) => p.name === name);
  }

  // ── Task dispatch (mirrors behavior-pack/src/main.ts executeTask) ────────

  executeTask(task: Task): TaskResult {
    switch (task.type) {
      case "jobOp": {
        const r = this.jobs.handle(task);
        return {
          id: task.id,
          statusCode: r.success ? 0 : -1,
          statusMessage: r.message ?? "Job state",
          data: r.data,
        };
      }
      case "cmd":
        return this.handleCmd(task.id, task.cmd);
      case "playerOp":
        return this.handlePlayerOp(task);
      case "dimQuery":
        return this.handleDimQuery(task);
      case "worldOp":
        return this.handleWorldOp(task);
      case "effectOp":
        return this.handleEffectOp(task);
      case "entityOp":
        return this.handleEntityOp(task);
      case "blockQueryOp":
        return this.handleBlockQueryOp(task);
      case "soundOp":
        return this.handleSoundOp(task);
      case "persistOp":
        return this.handlePersistOp(task);
      case "blockWriteOp":
        return this.handleBlockWriteOp(task);
      case "blockWriteBatchOp": {
        if (!validWriteBatch(task.operations, task.smallWrites === true)) {
          return fail(task.id, "Invalid block write batch size");
        }
        const receipts: BlockWriteReceipt[] = [];
        for (const operation of task.operations) {
          const single =
            operation.from.x === operation.to.x &&
            operation.from.y === operation.to.y &&
            operation.from.z === operation.to.z;
          const result = this.handleBlockWriteOp({
            type: "blockWriteOp",
            id: task.id,
            op: single ? "set" : "fill",
            blockId: operation.blockId,
            ...(single
              ? { location: operation.from }
              : { from: operation.from, to: operation.to }),
            ...(operation.states ? { blockStates: operation.states } : {}),
          });
          const success =
            result.statusCode >= 0 ||
            result.statusMessage.toLowerCase().includes("0 blocks filled");
          receipts.push(
            success
              ? {
                  success: true,
                  placed:
                    result.statusCode < 0
                      ? 0
                      : single
                        ? 1
                        : (result.data as { placed: number }).placed,
                }
              : { success: false, error: result.statusMessage }
          );
          if (!success && task.stopOnError !== false) break;
        }
        return ok(task.id, { receipts });
      }
      case "scoreboardOp":
        return this.handleScoreboardOp(task);
      case "biomeOp":
        return this.handleBiomeOp(task);
      default: {
        const t = task as { id?: string; type?: string };
        return fail(t.id ?? "?", `Unknown task type: ${String(t.type)}`);
      }
    }
  }

  // ── cmd ──────────────────────────────────────────────────────────────────

  private handleCmd(id: string, cmd: string): TaskResult {
    this.commandLog.push(cmd);
    try {
      const successCount = this.applyCommand(cmd);
      return {
        id,
        statusCode: successCount > 0 ? 0 : -1,
        statusMessage:
          successCount > 0
            ? `Command succeeded (${successCount} result(s)).`
            : "Command reported zero successful results; its condition may not match or the requested blocks may already be present.",
        data: { command: cmd, successCount },
      };
    } catch (e) {
      return fail(id, String(e));
    }
  }

  /**
   * Interpret the subset of commands the tools emit. Returns a Bedrock-style
   * successCount. Unmodelled-but-well-formed commands return 1 (a real server
   * would accept them); empty/garbage returns 0.
   */
  private applyCommand(raw: string): number {
    const cmd = raw.trim().replace(/^\//, "");
    if (cmd.length === 0) return 0;
    const parts = cmd.split(/\s+/);
    const verb = (parts[0] ?? "").toLowerCase();

    switch (verb) {
      case "setblock": {
        // setblock <x> <y> <z> <block...> [mode]
        const x = this.coord(parts[1]);
        const y = this.coord(parts[2]);
        const z = this.coord(parts[3]);
        if (x === null || y === null || z === null || !parts[4]) return 0;
        // block token may contain bracketed states with spaces stripped;
        // join the remainder minus a trailing oldBlockHandling keyword.
        let rest = parts.slice(4);
        const modes = ["destroy", "keep", "replace"];
        const last = rest[rest.length - 1] ?? "";
        if (rest.length > 1 && modes.includes(last.toLowerCase()))
          rest = rest.slice(0, -1);
        const { block, states } = parseBlockArg(rest.join(" "));
        this.blocks.set(key(x, y, z), { block, states });
        return 1;
      }
      case "fill": {
        // fill <x1> <y1> <z1> <x2> <y2> <z2> <block...> [mode] [replace ...]
        const c = parts.slice(1, 7).map((p) => this.coord(p));
        if (c.length < 6 || c.some((v) => v === null) || !parts[7]) return 0;
        const [x1, y1, z1, x2, y2, z2] = c as [
          number,
          number,
          number,
          number,
          number,
          number,
        ];
        const rest = parts.slice(7);
        const fillModes = ["destroy", "hollow", "keep", "outline", "replace"];
        // Drop a trailing fill mode token (and any `replace <filter>` tail).
        const modeIdx = rest.findIndex((t) =>
          fillModes.includes(t.toLowerCase())
        );
        const blockTokens = modeIdx === -1 ? rest : rest.slice(0, modeIdx);
        const mode =
          modeIdx === -1 ? "replace" : (rest[modeIdx] as string).toLowerCase();
        const { block, states } = parseBlockArg(blockTokens.join(" "));
        const lo = {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          z: Math.min(z1, z2),
        };
        const hi = {
          x: Math.max(x1, x2),
          y: Math.max(y1, y2),
          z: Math.max(z1, z2),
        };
        let n = 0;
        for (let bx = lo.x; bx <= hi.x; bx++) {
          for (let by = lo.y; by <= hi.y; by++) {
            for (let bz = lo.z; bz <= hi.z; bz++) {
              const onShell =
                bx === lo.x ||
                bx === hi.x ||
                by === lo.y ||
                by === hi.y ||
                bz === lo.z ||
                bz === hi.z;
              if (mode === "hollow" || mode === "outline") {
                if (!onShell) {
                  if (mode === "hollow")
                    this.blocks.set(key(bx, by, bz), {
                      block: "minecraft:air",
                      states: {},
                    });
                  continue;
                }
              }
              this.blocks.set(key(bx, by, bz), { block, states });
              n++;
            }
          }
        }
        return n > 0 ? n : 1;
      }
      case "tickingarea":
        // add/remove — keeps regions "loaded"; our world is always loaded.
        return 1;
      case "time": {
        if ((parts[1] ?? "").toLowerCase() === "set") {
          const v = parts[2] ?? "";
          const named: Record<string, number> = {
            day: 1000,
            noon: 6000,
            sunset: 12000,
            night: 13000,
            midnight: 18000,
            sunrise: 23000,
          };
          const t =
            named[v.toLowerCase()] ??
            (Number.isFinite(Number(v)) ? Number(v) : 1000);
          this.time.timeOfDay = t;
        }
        return 1;
      }
      case "weather": {
        this.weather = (parts[1] ?? "clear").toLowerCase();
        return 1;
      }
      case "summon": {
        const type = parts[1];
        if (!type) return 0;
        const ex = this.coord(parts[2]);
        const ey = this.coord(parts[3]);
        const ez = this.coord(parts[4]);
        this.entities.push({
          id: `e${++this.entitySeq}`,
          typeId: normalizeBlockId(type),
          location: {
            x: ex ?? 0,
            y: ey ?? 64,
            z: ez ?? 0,
          },
          nameTag: "",
          tags: [],
        });
        return 1;
      }
      case "kill": {
        // kill @e[type=...] — naive: clears non-player entities.
        const before = this.entities.length;
        this.entities = [];
        return before >= 0 ? 1 : 1;
      }
      case "tp":
      case "teleport": {
        const p = this.findPlayer(parts[1] ?? "");
        const tx = this.coord(parts[2]);
        const ty = this.coord(parts[3]);
        const tz = this.coord(parts[4]);
        if (p && tx !== null && ty !== null && tz !== null) {
          p.location = { x: tx, y: ty, z: tz };
        }
        return 1;
      }
      case "tag": {
        // tag <player> add|remove <name>
        const p = this.findPlayer(parts[1] ?? "");
        const action = (parts[2] ?? "").toLowerCase();
        const name = parts[3];
        if (p && name) {
          if (action === "add" && !p.tags.includes(name)) p.tags.push(name);
          if (action === "remove") p.tags = p.tags.filter((t) => t !== name);
        }
        return 1;
      }
      case "scoreboard": {
        // objectives add <id> <criteria> [display...]
        // players set|add|remove|reset <player> <obj> [n]
        const parts = commandWords(cmd);
        const sub = (parts[1] ?? "").toLowerCase();
        if (sub === "objectives" && (parts[2] ?? "").toLowerCase() === "add") {
          const id = parts[3];
          if (!id) return 0;
          const display = parts.slice(5).join(" ");
          if (!this.scoreboard.has(id))
            this.scoreboard.set(id, {
              displayName: display || id,
              scores: new Map(),
            });
          return 1;
        }
        if (
          sub === "objectives" &&
          (parts[2] ?? "").toLowerCase() === "remove"
        ) {
          if (parts[3]) this.scoreboard.delete(parts[3]);
          return 1;
        }
        if (sub === "players") {
          const action = (parts[2] ?? "").toLowerCase();
          const player = parts[3];
          const objId = parts[4];
          const n = Number(parts[5]);
          if (!player || !objId) return action === "reset" ? 1 : 0;
          const obj =
            this.scoreboard.get(objId) ??
            (this.scoreboard.set(objId, {
              displayName: objId,
              scores: new Map(),
            }),
            this.scoreboard.get(objId)!);
          const cur = obj.scores.get(player) ?? 0;
          if (action === "set" && Number.isFinite(n)) obj.scores.set(player, n);
          else if (action === "add" && Number.isFinite(n))
            obj.scores.set(player, cur + n);
          else if (action === "remove" && Number.isFinite(n))
            obj.scores.set(player, cur - n);
          else if (action === "reset") obj.scores.delete(player);
          return 1;
        }
        return 1;
      }
      default:
        // Accepted, unmodelled (say, tellraw, titleraw, gamemode, give, xp,
        // playsound, effect, particle, camera, …). A real server would
        // accept these; tests assert on the recorded command string.
        return 1;
    }
  }

  private coord(token: string | undefined): number | null {
    if (token === undefined) return null;
    // Reject relative/local coords (~ ^) — tools emit absolute coords.
    if (/^[~^]/.test(token)) return null;
    const n = Number(token);
    return Number.isFinite(n) ? Math.floor(n) : null;
  }

  // ── playerOp (mirrors handlePlayerOp) ────────────────────────────────────

  private handlePlayerOp(
    task: Extract<Task, { type: "playerOp" }>
  ): TaskResult {
    const p = this.findPlayer(task.playerName);
    if (!p) return fail(task.id, `Player ${task.playerName} not found`);
    switch (task.op) {
      case "getLocation":
        return ok(task.id, {
          x: p.location.x,
          y: p.location.y,
          z: p.location.z,
        });
      case "query":
        return ok(task.id, {
          yRot: p.rotation.y,
          xRot: p.rotation.x,
          dimension: p.dimension ?? "minecraft:overworld",
          location: { ...p.location },
        });
      case "getTags":
        return ok(task.id, [...p.tags]);
      case "getPing":
        return ok(task.id, null);
      case "getAbilities":
        return ok(task.id, { ...p.abilities });
      case "getInventory":
        return ok(
          task.id,
          p.inventory.map((i) => ({ ...i }))
        );
      default:
        return fail(task.id, `Unknown playerOp`);
    }
  }

  // ── dimQuery (mirrors handleDimQuery) ────────────────────────────────────

  private handleDimQuery(
    task: Extract<Task, { type: "dimQuery" }>
  ): TaskResult {
    if (task.query !== "getTopSolidBlock")
      return fail(task.id, "Unknown dimQuery");
    const top = this.topmost(task.x, task.z, task.yMax ?? 319);
    if (top) {
      return ok(task.id, {
        blockName: top.block,
        location: { x: task.x, y: top.y, z: task.z },
      });
    }
    // The pack fails here too: it never makes up a surface.
    return fail(
      task.id,
      "SURFACE_NOT_FOUND: no loaded surface was observed at these coordinates"
    );
  }

  private topmost(
    x: number,
    z: number,
    yMax: number
  ): { y: number; block: string } | null {
    let best: { y: number; block: string } | null = null;
    for (const [k, v] of this.blocks) {
      if (v.block === "minecraft:air") continue;
      const [bx, by, bz] = k.split(",").map(Number) as [number, number, number];
      if (bx === Math.floor(x) && bz === Math.floor(z) && by <= yMax) {
        if (!best || by > best.y) best = { y: by, block: v.block };
      }
    }
    return best;
  }

  // ── worldOp (mirrors handleWorldOp) ──────────────────────────────────────

  private handleWorldOp(task: Extract<Task, { type: "worldOp" }>): TaskResult {
    if (task.op === "getTime") {
      return ok(task.id, {
        absoluteTime: this.time.absoluteTime,
        timeOfDay: this.time.timeOfDay,
        day: this.time.day,
      });
    }
    return fail(task.id, "Unknown worldOp");
  }

  // ── effectOp (mirrors handleEffectOp) ────────────────────────────────────

  private handleEffectOp(
    task: Extract<Task, { type: "effectOp" }>
  ): TaskResult {
    const p = this.findPlayer(task.playerName);
    if (!p) return fail(task.id, `Player ${task.playerName} not found`);
    switch (task.op) {
      case "add": {
        if (!task.effect) return fail(task.id, "effect is required for add");
        const ticks = Math.max(
          1,
          Math.round((task.duration ?? 30) * TICKS_PER_SECOND)
        );
        p.effects = p.effects.filter((e) => e.type !== task.effect);
        p.effects.push({
          type: task.effect,
          duration: ticks,
          amplifier: task.amplifier ?? 0,
        });
        return ok(task.id, { applied: true });
      }
      case "list":
        return ok(task.id, { effects: p.effects.map((e) => ({ ...e })) });
      case "remove": {
        if (!task.effect) return fail(task.id, "effect is required for remove");
        const had = p.effects.some((e) => e.type === task.effect);
        p.effects = p.effects.filter((e) => e.type !== task.effect);
        return ok(task.id, { removed: had });
      }
      case "clear": {
        const count = p.effects.length;
        p.effects = [];
        return ok(task.id, { cleared: count });
      }
      default:
        return fail(task.id, "Unknown effectOp");
    }
  }

  // ── entityOp (mirrors handleEntityOp) ────────────────────────────────────

  private handleEntityOp(
    task: Extract<Task, { type: "entityOp" }>
  ): TaskResult {
    let pool = this.entities.slice();
    if (task.entityType) {
      const want = normalizeBlockId(task.entityType);
      pool = pool.filter((e) => e.typeId === want);
    }
    if (task.tags && task.tags.length > 0) {
      pool = pool.filter((e) =>
        (task.tags as string[]).every((t) => e.tags.includes(t))
      );
    }
    if (
      !task.location &&
      !this.players[0] &&
      (task.maxDistance !== undefined || task.closest !== undefined)
    ) {
      return fail(
        task.id,
        "No player online to resolve the entity search origin. Pass x, y, z."
      );
    }
    const origin = task.location ??
      this.players[0]?.location ?? { x: 0, y: 0, z: 0 };
    if (task.op === "query" && task.sceneBounds) {
      const { min, max } = task.sceneBounds;
      pool = pool.filter(
        ({ location: { x, y, z } }) =>
          x >= min.x &&
          x < max.x &&
          y >= min.y &&
          y <= max.y &&
          z >= min.z &&
          z < max.z
      );
    } else if (task.maxDistance !== undefined) {
      pool = pool.filter(
        (e) => dist(e.location, origin) <= (task.maxDistance as number)
      );
    }
    pool.sort((a, b) => dist(a.location, origin) - dist(b.location, origin));
    if (task.closest !== undefined) pool = pool.slice(0, task.closest);

    if (task.op === "count") return ok(task.id, { count: pool.length });
    if (task.op === "query") {
      const truncated = pool.length > MAX_ENTITIES;
      const list = pool.slice(0, MAX_ENTITIES).map((e) => ({
        id: e.id,
        typeId: e.typeId,
        location: { ...e.location },
        nameTag: e.nameTag,
        visual: e.visual ?? {
          yaw: 0,
          baby: false,
          sheared: false,
          equipment: {},
        },
      }));
      return ok(task.id, { entities: list, count: pool.length, truncated });
    }
    if (task.op === "remove") {
      const ids = new Set(pool.map((e) => e.id));
      const before = this.entities.length;
      this.entities = this.entities.filter((e) => !ids.has(e.id));
      return ok(task.id, { removed: before - this.entities.length });
    }
    if (task.op === "tag_add" || task.op === "tag_remove") {
      if (!task.tagName)
        return fail(task.id, "tagName is required for tag ops");
      let count = 0;
      for (const e of pool) {
        if (task.op === "tag_add") {
          if (!e.tags.includes(task.tagName)) e.tags.push(task.tagName);
        } else {
          e.tags = e.tags.filter((t) => t !== task.tagName);
        }
        count++;
      }
      return ok(task.id, { affected: count });
    }
    return fail(task.id, `Unknown entityOp: ${String(task.op)}`);
  }

  // ── blockQueryOp (mirrors handleBlockQueryOp) ────────────────────────────

  private handleBlockQueryOp(
    task: Extract<Task, { type: "blockQueryOp" }>
  ): TaskResult {
    switch (task.op) {
      case "defaults": {
        const blocks = task.blockTypes;
        if (
          !blocks?.length ||
          blocks.length > SCAN_LIMITS.MATERIAL_BATCH ||
          blocks.some((id) => id !== "minecraft:stone")
        )
          return fail(task.id, "Fake registry only supports stone");
        return ok(task.id, {
          defaults: blocks.map((block) => ({ block, states: {} })),
        });
      }
      case "describe": {
        const block = task.blockType?.includes(":")
          ? task.blockType
          : `minecraft:${task.blockType}`;
        if (block !== "minecraft:stone")
          return fail(
            task.id,
            "Fake registry models stone only; use BDS for runtime metadata"
          );
        return ok(task.id, { block, source: "fake_fixture", states: {} });
      }
      case "catalog":
        return ok(task.id, {
          source: "fake_fixture",
          blocks: ["minecraft:stone"],
          total: 1,
          offset: 0,
          nextOffset: null,
        });
      case "loaded": {
        if (!task.from || !task.to)
          return fail(task.id, "loaded requires from/to");
        const lo = {
          x: Math.floor(Math.min(task.from.x, task.to.x)),
          y: Math.floor(Math.min(task.from.y, task.to.y)),
          z: Math.floor(Math.min(task.from.z, task.to.z)),
        };
        const hi = {
          x: Math.floor(Math.max(task.from.x, task.to.x)),
          y: Math.floor(Math.max(task.from.y, task.to.y)),
          z: Math.floor(Math.max(task.from.z, task.to.z)),
        };
        const count =
          (Math.floor(hi.x / 16) - Math.floor(lo.x / 16) + 1) *
          (Math.floor(hi.z / 16) - Math.floor(lo.z / 16) + 1) *
          (Math.floor(hi.y / 16) -
            Math.floor(lo.y / 16) +
            1 +
            Number(hi.y !== Math.max(lo.y, Math.floor(hi.y / 16) * 16)));
        const loaded =
          Object.values(lo)
            .concat(Object.values(hi))
            .every(Number.isSafeInteger) &&
          count <= 4096 &&
          lo.y >= -64 &&
          hi.y < 320;
        return ok(task.id, { loaded, checked: loaded ? count : 0 });
      }
      case "get": {
        if (
          task.x === undefined ||
          task.y === undefined ||
          task.z === undefined
        )
          return fail(task.id, "get requires x, y, z");
        const loc = { x: task.x, y: task.y, z: task.z };
        const b = this.getBlockDirect(task.x, task.y, task.z);
        return ok(task.id, { ...b, location: loc, loaded: true });
      }
      case "scan_region": {
        try {
          const layout = regionScanLayout(
            task.from,
            task.to,
            task.offset,
            task.count
          );
          const selected = regionSelection(layout.count, task.ranges);
          if (task.probeUniform && !selected && !layout.offset) {
            const count =
              layout.width * layout.depth * (layout.to.y - layout.from.y + 1);
            const first = this.getBlockDirect(
              layout.from.x,
              layout.from.y,
              layout.from.z
            );
            let same = true;
            for (let i = 1; i < count; i++) {
              const p = regionLocation(layout, i);
              const current = this.getBlockDirect(p.x, p.y, p.z);
              if (
                current.block !== first.block ||
                JSON.stringify(current.states) !== JSON.stringify(first.states)
              ) {
                same = false;
                break;
              }
            }
            if (same)
              return ok(task.id, {
                offset: 0,
                count,
                uniform: { block: first.block, states: first.states },
              });
          }
          const result = new RegionPalette();
          for (let i = 0; i < (selected?.length ?? layout.count); i++) {
            const p = regionLocation(layout, selected?.[i] ?? i);
            result.add(this.getBlockDirect(p.x, p.y, p.z));
          }
          return ok(task.id, {
            offset: layout.offset,
            count: layout.count,
            ...(task.ranges ? { ranges: task.ranges } : {}),
            palette: result.palette,
            indices: result.indices,
          });
        } catch (error) {
          return fail(task.id, String(error));
        }
      }
      case "scan": {
        const locs = task.locations ?? [];
        if (locs.length === 0) return fail(task.id, "scan requires locations");
        if (locs.length > MAX_SCAN_LOCATIONS)
          return fail(
            task.id,
            `scan capped at ${MAX_SCAN_LOCATIONS} locations per call`
          );
        const blocks = locs.map((l) => {
          const b = this.getBlockDirect(l.x, l.y, l.z);
          return {
            x: l.x,
            y: l.y,
            z: l.z,
            block: b.block,
            states: b.states,
            loaded: true,
          };
        });
        return ok(task.id, { blocks });
      }
      case "find": {
        if (!task.from || !task.to || !task.blockType)
          return fail(task.id, "find requires from, to, blockType");
        const lo = {
          x: Math.min(task.from.x, task.to.x),
          y: Math.min(task.from.y, task.to.y),
          z: Math.min(task.from.z, task.to.z),
        };
        const hi = {
          x: Math.max(task.from.x, task.to.x),
          y: Math.max(task.from.y, task.to.y),
          z: Math.max(task.from.z, task.to.z),
        };
        const volume =
          (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
        if (volume > MAX_FIND_VOLUME)
          return fail(
            task.id,
            `find volume ${volume} exceeds ${MAX_FIND_VOLUME}`
          );
        const want = normalizeBlockId(task.blockType);
        const matches: Vec3[] = [];
        for (let y = lo.y; y <= hi.y; y++)
          for (let z = lo.z; z <= hi.z; z++)
            for (let x = lo.x; x <= hi.x; x++)
              if (this.getBlockDirect(x, y, z).block === want)
                matches.push({ x, y, z });
        return ok(task.id, {
          matches,
          count: matches.length,
          unknown: 0,
          complete: true,
        });
      }
      case "view":
        return this.castView(task);
      case "heightmap": {
        const cols = surfaceLocations(task);
        if (cols.length === 0)
          return fail(task.id, "heightmap requires columns");
        const yMax = task.yMax ?? 320;
        // Mirrors surfaceColumn: water/lava/leaves count as the surface,
        // and the solid ground under them is reported alongside.
        const seeThrough = /water|lava|leaves/;
        const columns = cols.map(({ x, z }: { x: number; z: number }) => {
          const top = this.topmost(x, z, yMax);
          if (!top) return { x, z, y: null, blockName: null };
          const col: {
            x: number;
            z: number;
            y: number;
            blockName: string;
            groundY?: number;
            groundBlock?: string;
          } = {
            x,
            z,
            y: top.y,
            blockName: top.block,
          };
          if (seeThrough.test(top.block)) {
            for (let y = top.y - 1; y >= -64; y--) {
              const b = this.blocks.get(`${x},${y},${z}`)?.block;
              if (!b || b === "minecraft:air" || seeThrough.test(b)) continue;
              col["groundY"] = y;
              col["groundBlock"] = b;
              break;
            }
          }
          return col;
        });
        return ok(
          task.id,
          task.compact ? encodeSurface(columns, task.offset!) : { columns }
        );
      }
      default:
        return fail(task.id, "Unknown blockQueryOp");
    }
  }

  /**
   * Mirrors castView: one ray per pixel, voxel-marched through the block
   * map (every block a full cube), continuing through glass up to 3 times.
   */
  private castView(task: Extract<Task, { type: "blockQueryOp" }>): TaskResult {
    const { eye, forward: f, right: r, up: u } = task;
    const width = task.width ?? 0;
    const height = task.height ?? 0;
    const rowStart = task.rowStart ?? 0;
    const rowEnd = Math.min(task.rowEnd ?? height, height);
    if (!eye || !f || !r || !u || !width || !height)
      return fail(
        task.id,
        "view requires eye, forward, right, up, width, height"
      );
    if (width * (rowEnd - rowStart) > 4096)
      return fail(task.id, "view capped at 4096 rays per call");
    const tanX = task.tanX ?? 1;
    const tanY = task.tanY ?? 0.5625;
    const maxDistance = task.maxDistance ?? 64;
    const seeThrough = /glass|^minecraft:ice$|iron_bars/;
    const palette: string[] = [];
    const output = new ViewRays(task.compact);
    for (let j = rowStart; j < rowEnd; j++) {
      for (let i = 0; i < width; i++) {
        const sx = ((2 * (i + 0.5)) / width - 1) * tanX;
        const sy = (1 - (2 * (j + 0.5)) / height) * tanY;
        let dx = f.x + sx * r.x + sy * u.x;
        let dy = f.y + sx * r.y + sy * u.y;
        let dz = f.z + sx * r.z + sy * u.z;
        const len = Math.hypot(dx, dy, dz) || 1;
        dx /= len;
        dy /= len;
        dz /= len;
        // Amanatides–Woo voxel traversal.
        let cx = Math.floor(eye.x);
        let cy = Math.floor(eye.y);
        let cz = Math.floor(eye.z);
        const step = (d: number) => (d > 0 ? 1 : d < 0 ? -1 : 0);
        const sxs = step(dx);
        const sys = step(dy);
        const szs = step(dz);
        const next = (p: number, c: number, d: number) =>
          d > 0 ? (c + 1 - p) / d : d < 0 ? (c - p) / d : Infinity;
        let tx = next(eye.x, cx, dx);
        let ty = next(eye.y, cy, dy);
        let tz = next(eye.z, cz, dz);
        const ddx = dx !== 0 ? Math.abs(1 / dx) : Infinity;
        const ddy = dy !== 0 ? Math.abs(1 / dy) : Infinity;
        const ddz = dz !== 0 ? Math.abs(1 / dz) : Infinity;
        let t = 0;
        let face: number;
        let glass = 0;
        let passes = 0;
        let hit = false;
        while (t <= maxDistance) {
          if (tx < ty && tx < tz) {
            cx += sxs;
            t = tx;
            tx += ddx;
            face = sxs > 0 ? 5 : 4; // entered through West / East face
          } else if (ty < tz) {
            cy += sys;
            t = ty;
            ty += ddy;
            face = sys > 0 ? 1 : 0; // Down / Up
          } else {
            cz += szs;
            t = tz;
            tz += ddz;
            face = szs > 0 ? 2 : 3; // North / South
          }
          if (t > maxDistance || cy < -64 || cy > 320) break;
          const b = this.blocks.get(`${cx},${cy},${cz}`)?.block;
          if (!b || b === "minecraft:air") continue;
          if (seeThrough.test(b) && !b.includes("tinted") && passes < 3) {
            passes++;
            glass = 8;
            continue;
          }
          let pi = palette.indexOf(b);
          if (pi < 0) pi = palette.push(b) - 1;
          hit = true;
          output.hit(pi + 1, face + glass, cx, cy, cz, Math.round(t * 10));
          break;
        }
        if (!hit) output.miss(glass);
      }
    }
    return ok(task.id, {
      palette,
      ...(task.guard ? { guarded: true } : {}),
      rays: output.flush(),
      stride: 6,
      rowStart,
      rowEnd,
    });
  }

  // ── soundOp (mirrors handleSoundOp) ──────────────────────────────────────

  private handleSoundOp(task: Extract<Task, { type: "soundOp" }>): TaskResult {
    if (task.op === "play_player") {
      if (!task.playerName)
        return fail(task.id, "playerName is required for play_player");
      if (!this.findPlayer(task.playerName))
        return fail(task.id, `Player ${task.playerName} not found`);
      return ok(task.id, { played: true });
    }
    if (task.op === "play_world") {
      if (!task.location)
        return fail(task.id, "location is required for play_world");
      return ok(task.id, { played: true });
    }
    return fail(task.id, `Unknown soundOp: ${String(task.op)}`);
  }

  // ── persistOp (mirrors handlePersistOp) ──────────────────────────────────

  private handlePersistOp(
    task: Extract<Task, { type: "persistOp" }>
  ): TaskResult {
    if (
      task.key?.startsWith("mcp_agents:") &&
      ["set", "delete"].includes(task.op)
    )
      return fail(task.id, "RESERVED_NAMESPACE");
    let store: Map<string, string | number | boolean>;
    if (task.scope === "world") {
      store = this.worldProps;
    } else {
      if (!task.playerName)
        return fail(task.id, "playerName is required for player scope");
      const p = this.findPlayer(task.playerName);
      if (!p) return fail(task.id, `Player ${task.playerName} not found`);
      store = p.dynamicProps;
    }
    switch (task.op) {
      case "get": {
        if (!task.key) return fail(task.id, "key is required for get");
        const v = store.get(task.key);
        return ok(task.id, { value: v ?? null });
      }
      case "set": {
        if (!task.key) return fail(task.id, "key is required for set");
        if (task.value !== undefined) store.set(task.key, task.value);
        return ok(task.id, { set: true });
      }
      case "delete": {
        if (!task.key) return fail(task.id, "key is required for delete");
        store.delete(task.key);
        return ok(task.id, { deleted: true });
      }
      case "list_keys":
        return ok(task.id, { keys: [...store.keys()] });
      default:
        return fail(task.id, "Unknown persistOp");
    }
  }

  // ── blockWriteOp (mirrors handleBlockWriteOp) ────────────────────────────

  private handleBlockWriteOp(
    task: Extract<Task, { type: "blockWriteOp" }>
  ): TaskResult {
    const block = normalizeBlockId(task.blockId);
    const states = task.blockStates ?? {};
    const mode = task.mode ?? "replace";
    if (
      !["replace", "keep", "destroy", "hollow", "outline"].includes(mode) ||
      (task.op === "set" && (mode === "hollow" || mode === "outline"))
    )
      return fail(task.id, "Unsupported block placement mode");
    if (task.op === "set") {
      if (!task.location) return fail(task.id, "location required for set");
      if (
        mode === "keep" &&
        this.getBlockDirect(task.location.x, task.location.y, task.location.z)
          .block !== "minecraft:air"
      )
        return ok(task.id, { placed: 0 });
      if (
        mode === "destroy" &&
        block === "minecraft:air" &&
        this.getBlockDirect(task.location.x, task.location.y, task.location.z)
          .block === "minecraft:air"
      )
        return ok(task.id, { placed: 0 });
      this.blocks.set(key(task.location.x, task.location.y, task.location.z), {
        block,
        states,
      });
      return ok(task.id, { placed: 1 });
    }
    if (task.op === "fill") {
      if (!task.from || !task.to)
        return fail(task.id, "from/to required for fill");
      const lo = {
        x: Math.min(task.from.x, task.to.x),
        y: Math.min(task.from.y, task.to.y),
        z: Math.min(task.from.z, task.to.z),
      };
      const hi = {
        x: Math.max(task.from.x, task.to.x),
        y: Math.max(task.from.y, task.to.y),
        z: Math.max(task.from.z, task.to.z),
      };
      let placed = 0;
      for (let x = lo.x; x <= hi.x; x++)
        for (let y = lo.y; y <= hi.y; y++)
          for (let z = lo.z; z <= hi.z; z++) {
            if (
              mode === "keep" &&
              this.getBlockDirect(x, y, z).block !== "minecraft:air"
            )
              continue;
            if (
              mode === "destroy" &&
              block === "minecraft:air" &&
              this.getBlockDirect(x, y, z).block === "minecraft:air"
            )
              continue;
            const interior =
              x > lo.x &&
              x < hi.x &&
              y > lo.y &&
              y < hi.y &&
              z > lo.z &&
              z < hi.z;
            if (mode === "outline" && interior) continue;
            this.blocks.set(
              key(x, y, z),
              mode === "hollow" && interior
                ? { block: "minecraft:air", states: {} }
                : { block, states }
            );
            placed++;
          }
      return ok(task.id, { placed });
    }
    return fail(task.id, `Unknown blockWriteOp: ${String(task.op)}`);
  }

  // ── scoreboardOp (mirrors handleScoreboardOp) ────────────────────────────

  private handleScoreboardOp(
    task: Extract<Task, { type: "scoreboardOp" }>
  ): TaskResult {
    switch (task.op) {
      case "getObjectives": {
        const objectives = [...this.scoreboard.entries()].map(([id, o]) => ({
          id,
          displayName: o.displayName,
        }));
        return ok(task.id, { objectives });
      }
      case "getScore": {
        if (!task.objectiveId || !task.player)
          return fail(task.id, "objectiveId and player required");
        const obj = this.scoreboard.get(task.objectiveId);
        if (!obj)
          return fail(task.id, `Objective ${task.objectiveId} not found`);
        return ok(task.id, { score: obj.scores.get(task.player) ?? 0 });
      }
      case "getScores": {
        if (!task.player) return fail(task.id, "player required");
        const scores: Array<{ objective: string; score: number }> = [];
        for (const [id, obj] of this.scoreboard) {
          const s = obj.scores.get(task.player);
          if (s !== undefined) scores.push({ objective: id, score: s });
        }
        return ok(task.id, { scores });
      }
      default:
        return fail(task.id, "Unknown scoreboardOp");
    }
  }

  // ── biomeOp (mirrors behavior-pack/src/biome-ops.ts) ────────────────────

  private handleBiomeOp(task: Extract<Task, { type: "biomeOp" }>): TaskResult {
    if (task.op === "list")
      return ok(task.id, {
        biomes: [...this.biomeTypes].sort((a, b) => a.id.localeCompare(b.id)),
      });
    let origin: Vec3;
    const dimension = shortDimension(task.dimension ?? "overworld");
    if (task.playerName) {
      const p = this.players.find((pl) => pl.name === task.playerName);
      if (!p) return fail(task.id, `Player ${task.playerName} not found`);
      if (dimension !== "overworld")
        return fail(
          task.id,
          `Player ${task.playerName} is in overworld, not ${dimension}; pass coordinates and dimension instead`
        );
      origin = p.location;
    } else if (task.location) {
      origin = task.location;
    } else {
      return fail(task.id, "playerName or location required");
    }
    origin = {
      x: Math.floor(origin.x),
      y: Math.floor(origin.y),
      z: Math.floor(origin.z),
    };
    if (task.op === "get")
      return ok(task.id, {
        biome: this.defaultBiome,
        tags:
          this.biomeTypes.find((b) => b.id === this.defaultBiome)?.tags ?? [],
        location: origin,
        dimension,
        loaded: true,
      });
    if (task.op === "locate") {
      if (!task.biome) return fail(task.id, "biome required");
      if (!this.biomeTypes.some((b) => b.id === task.biome))
        return fail(task.id, `Unknown biome ${task.biome}`);
      const size = Math.floor(task.size ?? 0);
      if (size < MIN_LOCATE_SIZE || size > MAX_LOCATE_SIZE)
        return fail(
          task.id,
          `size must be ${MIN_LOCATE_SIZE}..${MAX_LOCATE_SIZE}`
        );
      const half = size / 2;
      const found =
        this.biomeSites
          .filter(
            (s) =>
              s.biome === task.biome &&
              s.dimension === dimension &&
              size <= (s.maxBox ?? Infinity) &&
              Math.abs(s.location.x - origin.x) <= half &&
              Math.abs(s.location.z - origin.z) <= half
          )
          .map((s) => s.location)
          .sort(
            (a, b) =>
              Math.hypot(a.x - origin.x, a.z - origin.z) -
              Math.hypot(b.x - origin.x, b.z - origin.z)
          )[0] ?? null;
      const data: FakeBiomeLocate = {
        found,
        origin,
        dimension,
        size,
        elapsedMs: 0,
      };
      return ok(task.id, data);
    }
    return fail(task.id, "Unknown biomeOp");
  }
}

function dist(a: Vec3, b: Vec3): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}
