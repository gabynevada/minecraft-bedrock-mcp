import type { JobTask } from "../jobs/protocol.js";
import { agentContext } from "../agent/context.js";
import type { AgentTask } from "../agent/protocol.js";
import type {
  BlockWriteOperation,
  BlockWriteReceipt,
  BlockWriteBatchOptions,
} from "../types/block-writes.js";
import { takeTasks, TaskPerformance } from "./task-performance.js";
import type { SetBlockOptions, FillBlocksOptions } from "../types/minecraft.js";
import { UncertainBlockWriteError } from "../utils/integration/write-errors.js";
/**
 * PackBridge — HTTP-polling bridge between the Bun MCP server and a Minecraft
 * behavior pack running inside BDS.
 *
 * The behavior pack polls GET /api/poll every ~50 ms (1 tick), executes the
 * returned tasks using @minecraft/server scripting API or runCommand, then
 * POSTs all results back via POST /api/results.  Events (playerJoin, etc.)
 * arrive via POST /api/event.  The pack registers on startup via POST /api/hello.
 *
 * This module also exports adapter classes (PackWorldAdapter, PackPlayerAdapter,
 * PackScoreboardAdapter) whose shapes are duck-type-compatible
 * with the interfaces socket-be exposes, so all existing tools work without
 * modification — server-pack.ts passes them in with an `as unknown as World` cast.
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

// ─── Wire-protocol types (mirrored in behavior-pack/scripts/main.ts) ─────────

export interface TaskCmd {
  type: "cmd";
  id: string;
  cmd: string;
}

export interface TaskPlayerOp {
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

export interface TaskDimQuery {
  type: "dimQuery";
  id: string;
  query: "getTopSolidBlock";
  x: number;
  z: number;
  yMax?: number;
}

export interface TaskWorldOp {
  type: "worldOp";
  id: string;
  op: "getTime";
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface TaskEffectOp {
  type: "effectOp";
  id: string;
  op: "add" | "list" | "remove" | "clear";
  playerName: string;
  effect?: string;
  /** Duration in seconds (converted to ticks pack-side). */
  duration?: number;
  amplifier?: number;
  showParticles?: boolean;
}

export interface TaskEntityOp {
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

export interface TaskBlockQueryOp {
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

export interface TaskSoundOp {
  type: "soundOp";
  id: string;
  op: "play_player" | "play_world";
  playerName?: string;
  sound: string;
  volume?: number;
  pitch?: number;
  location?: Vec3;
}

export interface TaskPersistOp {
  type: "persistOp";
  id: string;
  op: "get" | "set" | "delete" | "list_keys";
  scope: "world" | "player";
  key?: string;
  value?: string | number | boolean;
  playerName?: string;
}

export interface TaskBlockWriteOp {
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

export interface TaskBlockWriteBatchOp {
  type: "blockWriteBatchOp";
  id: string;
  operations: BlockWriteOperation[];
  stopOnError: boolean;
}

export interface TaskScoreboardOp {
  type: "scoreboardOp";
  id: string;
  op: "getObjectives" | "getScore" | "getScores";
  objectiveId?: string;
  player?: string;
}

export interface TaskBiomeOp {
  type: "biomeOp";
  id: string;
  op: "list" | "get" | "locate";
  /** get/locate: origin is this player's location and dimension. */
  playerName?: string;
  /** get/locate: explicit origin when no player is given. */
  location?: Vec3;
  dimension?: string;
  /** locate: full biome id, e.g. minecraft:cherry_grove. */
  biome?: string;
  /** locate: horizontal edge of the search box, centred on the origin. */
  size?: number;
}

export type Task =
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
  | TaskBiomeOp;

// ─── Rich operation result shapes (data field of TaskResult) ─────────────────

export interface EffectInfo {
  type: string;
  duration: number;
  amplifier: number;
}

export interface EntityInfo {
  id: string;
  typeId: string;
  location: Vec3;
  nameTag: string;
}

export interface BlockInfo {
  x: number;
  y: number;
  z: number;
  block: string;
  states: Record<string, string | number | boolean>;
}

export interface TaskResult {
  id: string;
  statusCode: number;
  statusMessage: string;
  /** Extra structured data for rich operations (playerOp, dimQuery). */
  data?: unknown;
  /** Handler wall time, including cooperative yields; not exclusive CPU. */
  executionMs?: number;
}

export interface PackPlayer {
  name: string;
  xuid: string | null;
  isLocalPlayer: boolean;
  isValid: boolean;
  isLoaded: boolean;
  rawName: string;
  uniqueId: string | null;
  uuid: string | null;
  deviceId: string | null;
}

export interface HelloBody {
  agentGeneration?: string;
  capabilities?: {
    simulatedPlayer?: boolean;
    biomes?: boolean;
    bulkBlockWrites?: boolean;
    blockWriteModes?: boolean;
    regionReadiness?: boolean;
  };
  packVersion: string;
  worldName: string;
  localPlayer: PackPlayer | null;
  players: PackPlayer[];
}

export interface EventBody {
  player?: PackPlayer;
  type: "playerJoin" | "playerUpdate" | "playerLeave" | "chat";
  playerName?: string;
  sender?: string;
  message?: string;
}

// ─── PackBridge ───────────────────────────────────────────────────────────────

type ConnectCb = () => void;
type PlayerCb = (name: string) => void;

interface Pending {
  task: Task;
  enqueuedAt: number;
  dispatchedAt?: number;
  bytes: number;
  resolve: (r: TaskResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A lost acknowledgement is not evidence that a dispatched operation failed. */
export class PackTaskError extends Error {
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly outcome: "unknown" | "not_started",
    readonly code: string
  ) {
    super(message);
    this.name = "PackTaskError";
    this.retryable = outcome === "not_started";
  }
}

export class PackBridge {
  private taskQueue: Task[] = [];
  agentGeneration: string | null = null;
  private pending = new Map<string, Pending>();
  private pendingBytes = 0;
  private readonly performance = new TaskPerformance();

  // State cache — updated by hello + events
  private _worldName = "Unknown";
  private _connectedAt: Date | null = null;
  private _localPlayer: PackPlayer | null = null;
  private _players: PackPlayer[] = [];
  private _connected = false;
  private _lastPollAt = 0;
  private _supportsBiomes = false;
  supportsBulkBlockWrites = false;
  supportsBlockWriteModes = false;
  private supportsRegionReadiness = false;

  // Adapters are created once and reused; their behaviour reflects _connected.
  readonly world: PackWorldAdapter;

  private httpServer: ReturnType<typeof createServer> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private onConnectCb: ConnectCb | null = null;
  private onDisconnectCb: ConnectCb | null = null;
  private onPlayerJoinCb: PlayerCb | null = null;
  private onPlayerLeaveCb: PlayerCb | null = null;
  private onChatCb: ((sender: string, message: string) => void) | null = null;

  constructor(
    private readonly port: number,
    private readonly cmdTimeoutMs = 10000,
    /** Seconds without a poll before treating pack as disconnected. */
    private readonly pollTimeoutSec = 15,
    readonly bindHost = process.env["PACK_BIND_HOST"]?.trim() || "0.0.0.0"
  ) {
    this.world = new PackWorldAdapter(this);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  start(): void {
    this.httpServer = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.httpServer.listen(this.port, this.bindHost, () => {
      if (process.stdin.isTTY !== false) {
        console.error(
          `PackBridge HTTP server listening on ${this.bindHost}:${this.port}`
        );
      }
    });

    // Detect pack going offline: if no poll arrives within pollTimeoutSec
    this.heartbeatTimer = setInterval(() => {
      if (
        this._connected &&
        this._lastPollAt > 0 &&
        Date.now() - this._lastPollAt > this.pollTimeoutSec * 1000
      ) {
        this.markDisconnected("poll timeout");
      }
    }, 5000);
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.httpServer?.close();
    this.markDisconnected("bridge stopped");
  }

  get isConnected(): boolean {
    return this._connected;
  }

  get worldName(): string {
    return this._worldName;
  }

  get connectedAt(): Date | null {
    return this._connectedAt;
  }

  get localPlayerData(): PackPlayer | null {
    return this._localPlayer;
  }

  get playersData(): PackPlayer[] {
    return [...this._players];
  }

  onConnect(cb: ConnectCb): void {
    this.onConnectCb = cb;
  }
  onDisconnect(cb: ConnectCb): void {
    this.onDisconnectCb = cb;
  }
  onPlayerJoin(cb: PlayerCb): void {
    this.onPlayerJoinCb = cb;
  }
  onPlayerLeave(cb: PlayerCb): void {
    this.onPlayerLeaveCb = cb;
  }
  onChat(cb: (sender: string, message: string) => void): void {
    this.onChatCb = cb;
  }

  // ── Task dispatch ─────────────────────────────────────────────────────────

  enqueueTask(task: Task): Promise<TaskResult> {
    if (!this._connected) {
      return Promise.reject(
        new PackTaskError(
          "Pack not connected",
          "not_started",
          "PACK_NOT_CONNECTED"
        )
      );
    }
    if (this.pending.has(task.id))
      return Promise.reject(new Error("DUPLICATE_TASK_ID"));

    const bytes = Buffer.byteLength(JSON.stringify(task));
    if (bytes > 2_097_152) return Promise.reject(new Error("TASK_BYTES_LIMIT"));
    if (this.pending.size >= 512 || this.pendingBytes + bytes > 8_388_608)
      return Promise.reject(new Error("BRIDGE_BACKPRESSURE"));
    const signal = agentContext.getStore()?.signal;
    if (signal?.aborted)
      return Promise.reject(
        new PackTaskError(
          "REQUEST_CANCELLED",
          "not_started",
          "REQUEST_CANCELLED"
        )
      );
    return new Promise<TaskResult>((resolve, reject) => {
      const cleanup = (): void => signal?.removeEventListener("abort", abort);
      const abort = (): void => {
        clearTimeout(timer);
        const outcome =
          this.pending.get(task.id)?.dispatchedAt === undefined
            ? "not_started"
            : "unknown";
        this.finishPending(task.id, "cancelled");
        this.taskQueue = this.taskQueue.filter((t) => t.id !== task.id);
        cleanup();
        reject(
          new PackTaskError("REQUEST_CANCELLED", outcome, "REQUEST_CANCELLED")
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        const outcome =
          this.pending.get(task.id)?.dispatchedAt === undefined
            ? "not_started"
            : "unknown";
        this.finishPending(task.id, "timedOut");
        this.taskQueue = this.taskQueue.filter((t) => t.id !== task.id);
        reject(
          new PackTaskError(
            `Task timed out (${this.cmdTimeoutMs}ms); outcome ${outcome}: ${task.type}`,
            outcome,
            "PACK_TASK_TIMEOUT"
          )
        );
      }, this.cmdTimeoutMs);

      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(task.id, {
        task,
        enqueuedAt: Date.now(),
        bytes,
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        timer,
      });
      this.pendingBytes += bytes;
      this.taskQueue.push(task);
    });
  }

  private finishPending(
    id: string,
    outcome: "completed" | "failed" | "cancelled" | "timedOut",
    executionMs?: number
  ): void {
    const p = this.pending.get(id);
    if (!p) return;
    const now = Date.now();
    this.performance.record(p.task, {
      outcome,
      bytes: p.bytes,
      queueMs: (p.dispatchedAt ?? now) - p.enqueuedAt,
      roundTripMs: now - p.enqueuedAt,
      ...(executionMs !== undefined ? { executionMs } : {}),
    });
    this.pendingBytes -= p.bytes;
    this.pending.delete(id);
  }

  /** Shortcut: queue a command and return its TaskResult. */
  runCommand(cmd: string): Promise<TaskResult> {
    return this.enqueueTask({ type: "cmd", id: randomUUID(), cmd });
  }

  // ── Rich scripting-API operations (mirror pack handlers) ──────────────────

  effectOp(args: Omit<TaskEffectOp, "type" | "id">): Promise<TaskResult> {
    return this.enqueueTask({ type: "effectOp", id: randomUUID(), ...args });
  }

  entityOp(args: Omit<TaskEntityOp, "type" | "id">): Promise<TaskResult> {
    return this.enqueueTask({ type: "entityOp", id: randomUUID(), ...args });
  }

  blockQueryOp(
    args: Omit<TaskBlockQueryOp, "type" | "id">
  ): Promise<TaskResult> {
    if (args.op === "loaded" && !this.supportsRegionReadiness)
      return Promise.resolve({
        id: "",
        statusCode: -1,
        statusMessage:
          "Connected behavior pack does not support region readiness",
      });
    return this.enqueueTask({
      type: "blockQueryOp",
      id: randomUUID(),
      ...args,
    });
  }

  soundOp(args: Omit<TaskSoundOp, "type" | "id">): Promise<TaskResult> {
    return this.enqueueTask({ type: "soundOp", id: randomUUID(), ...args });
  }

  persistOp(args: Omit<TaskPersistOp, "type" | "id">): Promise<TaskResult> {
    return this.enqueueTask({ type: "persistOp", id: randomUUID(), ...args });
  }

  blockWriteOp(
    args: Omit<TaskBlockWriteOp, "type" | "id">
  ): Promise<TaskResult> {
    if (args.mode && args.mode !== "replace" && !this.supportsBlockWriteModes) {
      return Promise.reject(
        new PackTaskError(
          "Connected behavior pack does not support block placement modes; rebuild and redeploy it.",
          "not_started",
          "BLOCK_MODES_UNSUPPORTED"
        )
      );
    }
    return this.enqueueTask({
      type: "blockWriteOp",
      id: randomUUID(),
      ...args,
    });
  }

  scoreboardOp(
    args: Omit<TaskScoreboardOp, "type" | "id">
  ): Promise<TaskResult> {
    return this.enqueueTask({
      type: "scoreboardOp",
      id: randomUUID(),
      ...args,
    });
  }

  biomeOp(args: Omit<TaskBiomeOp, "type" | "id">): Promise<TaskResult> {
    // Older packs drop unknown task types, which would surface as a timeout.
    if (this._connected && !this._supportsBiomes)
      return Promise.resolve({
        id: "",
        statusCode: -1,
        statusMessage:
          "The connected behavior pack does not support biome queries; rebuild and redeploy it.",
      });
    return this.enqueueTask({ type: "biomeOp", id: randomUUID(), ...args });
  }

  // ── HTTP request routing ──────────────────────────────────────────────────

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    const json = (data: unknown, status = 200): void => {
      const body = JSON.stringify(data);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
    };

    try {
      if (method === "POST" && url === "/api/hello") {
        const body = await readJson<HelloBody>(req);
        if (
          this.agentGeneration &&
          body.agentGeneration !== this.agentGeneration
        )
          this.markDisconnected("world restarted");
        this.agentGeneration = body.capabilities?.simulatedPlayer
          ? (body.agentGeneration ?? null)
          : null;
        this._supportsBiomes = body.capabilities?.biomes === true;
        this.supportsBulkBlockWrites =
          body.capabilities?.bulkBlockWrites === true;
        this.supportsBlockWriteModes =
          body.capabilities?.blockWriteModes === true;
        this.supportsRegionReadiness =
          body.capabilities?.regionReadiness === true;
        this._worldName = body.worldName ?? "Unknown";
        this._localPlayer = body.localPlayer ?? null;
        this._players = body.players ?? [];
        this._connectedAt = new Date();
        this._lastPollAt = Date.now();
        if (!this._connected) {
          this._connected = true;
          this.onConnectCb?.();
        }
        json({ ok: true });
        return;
      }

      if (method === "GET" && url === "/api/poll") {
        this._lastPollAt = Date.now();
        const tasks = takeTasks(
          this.taskQueue,
          (id) => this.pending.get(id)?.enqueuedAt ?? Date.now(),
          Date.now()
        );
        for (const task of tasks) {
          const pending = this.pending.get(task.id);
          if (pending) pending.dispatchedAt = Date.now();
        }
        json({ tasks, connected: this._connected });
        return;
      }

      if (method === "POST" && url === "/api/results") {
        this._lastPollAt = Date.now();
        const results = await readJson<TaskResult[]>(req);
        for (const r of results) {
          const p = this.pending.get(r.id);
          if (p) {
            clearTimeout(p.timer);
            const receipts =
              p.task.type === "blockWriteBatchOp"
                ? (r.data as { receipts?: BlockWriteReceipt[] } | undefined)
                    ?.receipts
                : undefined;
            const failed =
              r.statusCode < 0 ||
              (Array.isArray(receipts) &&
                receipts.some((receipt) => !receipt.success));
            this.finishPending(
              r.id,
              failed ? "failed" : "completed",
              r.executionMs
            );
            p.resolve(r);
          }
        }
        json({ ok: true });
        return;
      }

      if (method === "POST" && url === "/api/metrics") {
        const body = await readJson<{ tickIntervalsMs?: number[] }>(req);
        if (Array.isArray(body.tickIntervalsMs))
          this.performance.ticks(body.tickIntervalsMs);
        this._lastPollAt = Date.now();
        json({ ok: true });
        return;
      }

      if (method === "POST" && url === "/api/event") {
        const ev = await readJson<EventBody>(req);
        this.handlePackEvent(ev);
        json({ ok: true });
        return;
      }

      if (method === "POST" && url === "/api/disconnect") {
        this.markDisconnected("pack signalled disconnect");
        json({ ok: true });
        return;
      }

      if (method === "GET" && url === "/api/status") {
        json({
          connected: this._connected,
          worldName: this._worldName,
          playerCount: this._players.length,
          queueDepth: this.taskQueue.length,
          pendingCount: this.pending.size,
          pendingBytes: this.pendingBytes,
          performance: this.performance.snapshot(),
        });
        return;
      }

      json({ error: "not found" }, 404);
    } catch (err) {
      json({ error: String(err) }, 500);
    }
  }

  private handlePackEvent(ev: EventBody): void {
    switch (ev.type) {
      case "playerJoin":
      case "playerUpdate":
        if (ev.playerName) {
          this._players = this._players.filter((p) => p.name !== ev.playerName);
          const joined: PackPlayer = ev.player ?? {
            name: ev.playerName,
            xuid: null,
            isLocalPlayer: false,
            isValid: true,
            isLoaded: true,
            rawName: ev.playerName,
            uniqueId: null,
            uuid: null,
            deviceId: null,
          };
          this._players.push(joined);
          // hello may arrive before any player is online, leaving localPlayer
          // null forever. Adopt the first player to join so tools that default
          // to "the connected player" work in the common single-player case.
          if (!this._localPlayer || this._localPlayer.name === joined.name)
            this._localPlayer = joined;
          if (ev.type === "playerJoin") this.onPlayerJoinCb?.(ev.playerName);
        }
        break;
      case "playerLeave":
        if (ev.playerName) {
          this._players = this._players.filter((p) => p.name !== ev.playerName);
          if (this._localPlayer?.name === ev.playerName) {
            this._localPlayer = this._players[0] ?? null;
          }
          this.onPlayerLeaveCb?.(ev.playerName);
        }
        break;
      case "chat":
        if (ev.sender && ev.message) {
          this.onChatCb?.(ev.sender, ev.message);
        }
        break;
    }
  }

  private markDisconnected(reason: string): void {
    if (!this._connected) return;
    if (process.stdin.isTTY !== false) {
      console.error(`Pack disconnected: ${reason}`);
    }
    this._connected = false;
    this._localPlayer = null;
    this._players = [];
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(
        new PackTaskError(
          `Pack disconnected: ${reason}`,
          p.dispatchedAt === undefined ? "not_started" : "unknown",
          "PACK_DISCONNECTED"
        )
      );
      this.finishPending(id, "failed");
    }
    this.taskQueue.length = 0;
    this.onDisconnectCb?.();
  }
}

// ─── PackWorldAdapter ─────────────────────────────────────────────────────────

/**
 * Duck-type-compatible with socket-be's World.
 * Cast: `tool.setSocketBEInstances(packWorldAdapter as unknown as World, ...)`
 */
export class PackWorldAdapter {
  constructor(private readonly bridge: PackBridge) {}

  // ── Properties ─────────────────────────────────────────────────────────────

  get name(): string {
    return this.bridge.worldName;
  }
  get connectedAt(): Date | null {
    return this.bridge.connectedAt;
  }
  get averagePing(): number | null {
    return null;
  }
  get maxPlayers(): number | null {
    return null;
  }
  get isValid(): boolean {
    return this.bridge.isConnected;
  }

  get localPlayer(): PackPlayerAdapter | null {
    const d = this.bridge.localPlayerData;
    return d ? new PackPlayerAdapter(this.bridge, d) : null;
  }

  get scoreboard(): PackScoreboardAdapter {
    return new PackScoreboardAdapter(this.bridge);
  }

  // ── Methods ────────────────────────────────────────────────────────────────

  /**
   * Time via the scripting API. @minecraft/server's runCommand() returns only
   * successCount (no text), so socket-be's `time query` output cannot be read
   * from a command in pack mode — we fetch it structurally instead.
   */
  private async getTime(): Promise<{
    absoluteTime: number;
    timeOfDay: number;
    day: number;
  }> {
    const r = await this.bridge.enqueueTask({
      type: "worldOp",
      id: randomUUID(),
      op: "getTime",
    });
    const d = r.data as
      | { absoluteTime: number; timeOfDay: number; day: number }
      | undefined;
    return d ?? { absoluteTime: 0, timeOfDay: 0, day: 0 };
  }

  async runCommand(cmd: string): Promise<Record<string, unknown>> {
    // socket-be returns structured text for `time query …`; the scripting API
    // does not echo command output, so emulate it from the world clock to keep
    // shared tools (world.get_time/get_day) transport-agnostic.
    const tq = cmd.trim().match(/^time\s+query\s+(gametime|daytime|day)$/i);
    if (tq) {
      const t = await this.getTime();
      const which = (tq[1] ?? "").toLowerCase();
      const value =
        which === "gametime"
          ? t.absoluteTime
          : which === "daytime"
            ? t.timeOfDay
            : t.day;
      return { statusCode: 0, statusMessage: String(value) };
    }

    const r = await this.bridge.runCommand(cmd);
    return {
      statusCode: r.statusCode,
      statusMessage: r.statusMessage,
      ...(r.data != null ? { data: r.data } : {}),
    };
  }

  async sendMessage(message: string, target?: string): Promise<void> {
    const cmd = target ? `tell ${target} ${message}` : `say ${message}`;
    await this.bridge.runCommand(cmd);
  }

  async getPlayers(): Promise<PackPlayerAdapter[]> {
    return this.bridge.playersData.map(
      (p) => new PackPlayerAdapter(this.bridge, p)
    );
  }

  async setTimeOfDay(ticks: number): Promise<void> {
    await this.bridge.runCommand(`time set ${ticks}`);
  }

  async getDay(): Promise<number> {
    return (await this.getTime()).day;
  }

  async setWeather(
    weatherType: { toString(): string },
    duration?: number
  ): Promise<void> {
    const type = weatherTypeToString(weatherType);
    const cmd =
      duration !== undefined
        ? `weather ${type} ${duration}`
        : `weather ${type}`;
    await this.bridge.runCommand(cmd);
  }

  async getWeather(): Promise<string> {
    // Bedrock has no "weather query" command; return unknown.
    return "unknown";
  }

  async getTopSolidBlock(location?: {
    x?: number;
    y?: number;
    z?: number;
  }): Promise<{
    blockName: string;
    location: { x: number; y: number; z: number };
  }> {
    const x = location?.x ?? 0;
    const z = location?.z ?? 0;
    const yMax = location?.y ?? 319;

    const task: TaskDimQuery = {
      type: "dimQuery",
      id: randomUUID(),
      query: "getTopSolidBlock",
      x,
      z,
      yMax,
    };
    const r = await this.bridge.enqueueTask(task);
    if (r.statusCode < 0) throw new Error(r.statusMessage);
    if (r.data != null) {
      return r.data as {
        blockName: string;
        location: { x: number; y: number; z: number };
      };
    }
    return { blockName: "minecraft:air", location: { x, y: 0, z } };
  }

  async setBlock(
    location: Vec3,
    blockId: string,
    options?: SetBlockOptions
  ): Promise<void> {
    if (options?.mode && !["replace", "keep", "destroy"].includes(options.mode))
      throw new PackTaskError(
        "Unsupported set block mode",
        "not_started",
        "INVALID_BLOCK_MODE"
      );
    const r = await this.bridge.blockWriteOp({
      op: "set",
      blockId,
      location,
      ...(options?.states ? { blockStates: options.states } : {}),
      ...(options?.mode
        ? { mode: options.mode as NonNullable<TaskBlockWriteOp["mode"]> }
        : {}),
    });
    if (r.statusCode < 0) throw new Error(r.statusMessage);
  }

  async fillBlocks(
    from: Vec3,
    to: Vec3,
    blockId: string,
    options?: FillBlocksOptions
  ): Promise<number> {
    if (options?.replaceBlock !== undefined)
      throw new PackTaskError(
        "Filtered replacement is not supported",
        "not_started",
        "INVALID_BLOCK_OPTIONS"
      );
    if (
      options?.mode &&
      !["replace", "keep", "destroy", "hollow", "outline"].includes(
        options.mode
      )
    )
      throw new PackTaskError(
        "Unsupported fill block mode",
        "not_started",
        "INVALID_BLOCK_MODE"
      );
    const r = await this.bridge.blockWriteOp({
      op: "fill",
      blockId,
      from,
      to,
      ...(options?.states ? { blockStates: options.states } : {}),
      ...(options?.mode
        ? { mode: options.mode as NonNullable<TaskBlockWriteOp["mode"]> }
        : {}),
    });
    if (r.statusCode < 0) throw new Error(r.statusMessage);
    const d = r.data as { placed?: number } | undefined;
    return d?.placed ?? 0;
  }

  async writeBlocks(
    operations: BlockWriteOperation[],
    options: BlockWriteBatchOptions = {}
  ): Promise<BlockWriteReceipt[]> {
    if (operations.length > 64)
      throw new Error("Block write batch capped at 64 operations");
    if (operations.length === 0) return [];
    if (this.bridge.supportsBulkBlockWrites) {
      const result = await this.bridge.enqueueTask({
        type: "blockWriteBatchOp",
        id: randomUUID(),
        operations,
        stopOnError: options.stopOnError !== false,
      });
      if (result.statusCode < 0) throw new Error(result.statusMessage);
      const data = result.data as
        | { receipts?: BlockWriteReceipt[] }
        | undefined;
      if (!Array.isArray(data?.receipts))
        throw new Error("Invalid block write batch response");
      return data.receipts;
    }
    const receipts: BlockWriteReceipt[] = [];
    for (const operation of operations) {
      const { from, to, blockId, states } = operation;
      const single = from.x === to.x && from.y === to.y && from.z === to.z;
      let result: TaskResult;
      try {
        result = await this.bridge.blockWriteOp({
          op: single ? "set" : "fill",
          blockId,
          ...(single ? { location: from } : { from, to }),
          ...(states ? { blockStates: states } : {}),
        });
      } catch (error) {
        // Earlier legacy operations were independently acknowledged. Preserve
        // their receipts while keeping the current operation non-retryable.
        throw new UncertainBlockWriteError(
          error instanceof Error ? error.message : String(error),
          receipts
        );
      }
      const benign = /0 blocks? filled/i.test(result.statusMessage);
      const data = result.data as { placed?: number } | undefined;
      const success = result.statusCode >= 0 || benign;
      receipts.push(
        success
          ? {
              success: true,
              ...(benign
                ? { placed: 0 }
                : data?.placed !== undefined
                  ? { placed: data.placed }
                  : single
                    ? { placed: 1 }
                    : {}),
            }
          : { success: false, error: result.statusMessage }
      );
      if (!success && options.stopOnError !== false) break;
    }
    return receipts;
  }

  // ── Rich scripting-API operations (delegate to the bridge) ────────────────

  effectOp(args: Omit<TaskEffectOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.effectOp(args);
  }

  entityOp(args: Omit<TaskEntityOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.entityOp(args);
  }

  blockQueryOp(
    args: Omit<TaskBlockQueryOp, "type" | "id">
  ): Promise<TaskResult> {
    return this.bridge.blockQueryOp(args);
  }

  soundOp(args: Omit<TaskSoundOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.soundOp(args);
  }

  persistOp(args: Omit<TaskPersistOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.persistOp(args);
  }

  biomeOp(args: Omit<TaskBiomeOp, "type" | "id">): Promise<TaskResult> {
    return this.bridge.biomeOp(args);
  }
}

// ─── PackPlayerAdapter ────────────────────────────────────────────────────────

export class PackPlayerAdapter {
  constructor(
    private readonly bridge: PackBridge,
    private readonly data: PackPlayer
  ) {}

  // ── Properties ─────────────────────────────────────────────────────────────

  get name(): string {
    return this.data.name;
  }
  get rawName(): string {
    return this.data.rawName || this.data.name;
  }
  get uniqueId(): string | null {
    return this.data.uniqueId || null;
  }
  get uuid(): string | null {
    return this.data.uuid ?? null;
  }
  get deviceId(): string | null {
    return this.data.deviceId ?? null;
  }
  get xuid(): string | null {
    return this.data.xuid ?? null;
  }
  get isValid(): boolean {
    return this.data.isValid;
  }
  get isLoaded(): boolean {
    return this.data.isLoaded;
  }
  get isLocalPlayer(): boolean {
    return this.data.isLocalPlayer;
  }

  /**
   * On-screen title/subtitle/action-bar display.
   *
   * socket-be / @minecraft/server expose this as a live `ScreenDisplay`
   * object on the player. In pack mode there is no scripting handle to the
   * player object here, so this returns a command-backed adapter that drives
   * Bedrock's `titleraw` / `title` commands targeted at this player.
   */
  get onScreenDisplay(): PackScreenDisplayAdapter {
    return new PackScreenDisplayAdapter(this.bridge, this.data);
  }

  // ── Methods ────────────────────────────────────────────────────────────────

  async getLocation(): Promise<{ x: number; y: number; z: number }> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getLocation",
      playerName: this.data.name,
    });
    return (
      (r.data as { x: number; y: number; z: number } | undefined) ?? {
        x: 0,
        y: 64,
        z: 0,
      }
    );
  }

  async query(): Promise<{
    yRot: number;
    xRot: number;
    dimension?: string;
    location?: { x: number; y: number; z: number };
  }> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "query",
      playerName: this.data.name,
    });
    return (
      (r.data as
        | {
            yRot: number;
            xRot: number;
            dimension?: string;
            location?: { x: number; y: number; z: number };
          }
        | undefined) ?? {
        yRot: 0,
        xRot: 0,
      }
    );
  }

  async sendMessage(message: string): Promise<void> {
    await this.bridge.runCommand(`tell ${this.data.name} ${message}`);
  }

  async giveItem(
    itemId: string,
    amount: number,
    _opts?: unknown
  ): Promise<void> {
    await this.bridge.runCommand(`give ${this.data.name} ${itemId} ${amount}`);
  }

  async setGameMode(gameMode?: { toString(): string }): Promise<void> {
    const mode =
      gameMode !== undefined ? gameModeToString(gameMode) : "survival";
    await this.bridge.runCommand(`gamemode ${mode} ${this.data.name}`);
  }

  async addLevel(levels: number): Promise<void> {
    await this.bridge.runCommand(`xp ${levels}L ${this.data.name}`);
  }

  async getAbilities(): Promise<Record<string, unknown>> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getAbilities",
      playerName: this.data.name,
    });
    return (r.data as Record<string, unknown> | undefined) ?? {};
  }

  async updateAbility(
    ability: { toString(): string },
    value: boolean
  ): Promise<void> {
    await this.bridge.runCommand(
      `ability ${this.data.name} ${String(ability)} ${value}`
    );
  }

  async getTags(): Promise<string[]> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getTags",
      playerName: this.data.name,
    });
    if (Array.isArray(r.data)) return r.data as string[];
    // Fallback: parse "tag list" command output
    const cmdResult = await this.bridge.runCommand(
      `tag ${this.data.name} list`
    );
    if (cmdResult.statusCode < 0) return [];
    // Bedrock: "The entity has the following tags: tag1, tag2"
    const match = cmdResult.statusMessage.match(/tags?: (.+)/i);
    if (!match?.[1]) return [];
    return match[1]
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  async hasTag(tag: string): Promise<boolean> {
    const tags = await this.getTags();
    return tags.includes(tag);
  }

  async getPing(): Promise<number | null> {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getPing",
      playerName: this.data.name,
    });
    return typeof r.data === "number" ? r.data : null;
  }

  async teleport(
    x: number,
    y: number,
    z: number,
    yRot?: number,
    xRot?: number
  ): Promise<void> {
    const rot = yRot !== undefined ? ` ${yRot} ${xRot ?? 0}` : "";
    await this.bridge.runCommand(`tp ${this.data.name} ${x} ${y} ${z}${rot}`);
  }

  async setRotation(yRot: number, xRot = 0): Promise<void> {
    await this.bridge.runCommand(`tp ${this.data.name} ~ ~ ~ ${yRot} ${xRot}`);
  }

  async getInventory(): Promise<
    Array<{ slot: number; typeId: string; amount: number; nameTag?: string }>
  > {
    const r = await this.bridge.enqueueTask({
      type: "playerOp",
      id: randomUUID(),
      op: "getInventory",
      playerName: this.data.name,
    });
    return (
      (r.data as Array<{
        slot: number;
        typeId: string;
        amount: number;
        nameTag?: string;
      }>) ?? []
    );
  }
}

// ─── PackScreenDisplayAdapter ─────────────────────────────────────────────────

/**
 * Duck-type-compatible with socket-be's ScreenDisplay
 * (Player.onScreenDisplay). socket-be / @minecraft/server back this with a
 * live scripting handle; in pack mode there is no such handle, so every
 * member is emulated through Bedrock chat commands targeted at the owning
 * player:
 *
 *   - title / subtitle / actionbar →
 *       `titleraw <target> title|subtitle|actionbar <rawtext-json>`
 *   - fade/stay/fade-out timing    → `titleraw <target> times <in> <stay> <out>`
 *   - clear / reset                → `title <target> clear|reset`
 *
 * The player is targeted with a `@a[name="<name>"]` selector so names
 * containing spaces work and only the owning player is affected. Arbitrary
 * text is delivered via `titleraw` + JSON `rawtext` so it cannot break out of
 * the command (no formatting-code or quoting pitfalls of plain `title`).
 */
/** Title fade/stay timing in ticks (duck-types minecraft.ts TitleTimeOptions). */
type TitleTimeOptions = { fadeIn: number; stay: number; fadeOut: number };

export class PackScreenDisplayAdapter {
  constructor(
    private readonly bridge: PackBridge,
    private readonly data: PackPlayer
  ) {}

  /**
   * Reflects whether this display can currently be driven: the pack must be
   * connected and the player handle valid (mirrors `PackPlayerAdapter.isValid`
   * combined with the bridge connection used by other adapters' `isValid`).
   */
  get isValid(): boolean {
    return this.bridge.isConnected && this.data.isValid;
  }

  /** `@a[name="<name>"]` selector targeting only the owning player. */
  private get target(): string {
    return `@a[name=${JSON.stringify(this.data.name)}]`;
  }

  /** Build a `{"rawtext":[{"text":"…"}]}` payload that safely carries any text. */
  private rawtext(text: string): string {
    return JSON.stringify({ rawtext: [{ text }] });
  }

  private async titleraw(
    kind: "title" | "subtitle" | "actionbar",
    text: string
  ): Promise<void> {
    await this.bridge.runCommand(
      `titleraw ${this.target} ${kind} ${this.rawtext(text)}`
    );
  }

  /** Bedrock: `titleraw <t> times <fadeIn> <stay> <fadeOut>` (ticks). */
  private async times(
    fadeIn: number,
    stay: number,
    fadeOut: number
  ): Promise<void> {
    await this.bridge.runCommand(
      `titleraw ${this.target} times ${Math.round(fadeIn)} ${Math.round(
        stay
      )} ${Math.round(fadeOut)}`
    );
  }

  /**
   * Show a title (optionally with subtitle + timing). In Bedrock the `times`
   * must be applied before the title is shown for it to take effect, and the
   * subtitle must be queued before the title (the title command is what
   * actually renders both).
   */
  async setTitle(
    title: string,
    options?: { subtitle?: string; times?: TitleTimeOptions }
  ): Promise<void> {
    if (options?.times) {
      await this.times(
        options.times.fadeIn,
        options.times.stay,
        options.times.fadeOut
      );
    }
    if (options?.subtitle !== undefined) {
      await this.titleraw("subtitle", options.subtitle);
    }
    await this.titleraw("title", title);
  }

  async updateSubtitle(subtitle: string): Promise<void> {
    await this.titleraw("subtitle", subtitle);
  }

  async setActionBar(text: string): Promise<void> {
    await this.titleraw("actionbar", text);
  }

  async setTitleDuration(options: TitleTimeOptions): Promise<void> {
    await this.times(options.fadeIn, options.stay, options.fadeOut);
  }

  async clearTitle(): Promise<void> {
    await this.bridge.runCommand(`title ${this.target} clear`);
  }

  async resetTitle(): Promise<void> {
    await this.bridge.runCommand(`title ${this.target} reset`);
  }
}

// ─── PackScoreboardAdapter ────────────────────────────────────────────────────

type ScoreboardObjective = {
  id: string;
  displayName: string;
  toJSON(): Record<string, unknown>;
};

export class PackScoreboardAdapter {
  constructor(private readonly bridge: PackBridge) {}

  private async cmd(scoreCmd: string): Promise<TaskResult> {
    return this.bridge.runCommand(`scoreboard ${scoreCmd}`);
  }

  async getObjectives(): Promise<ScoreboardObjective[]> {
    const r = await this.bridge.scoreboardOp({ op: "getObjectives" });
    const d = r.data as
      | { objectives?: Array<{ id: string; displayName: string }> }
      | undefined;
    return (d?.objectives ?? []).map((o) => ({ ...o, toJSON: () => o }));
  }

  async addObjective(
    id: string,
    displayName?: string
  ): Promise<ScoreboardObjective | null> {
    const displayArg = displayName !== undefined ? ` "${displayName}"` : "";
    await this.cmd(`objectives add ${id} dummy${displayArg}`);
    const obj = { id, displayName: displayName ?? id };
    return { ...obj, toJSON: () => obj };
  }

  async removeObjective(id: string): Promise<boolean> {
    const r = await this.cmd(`objectives remove ${id}`);
    return r.statusCode >= 0;
  }

  async getScore(player: string, objectiveId: string): Promise<number> {
    const r = await this.bridge.scoreboardOp({
      op: "getScore",
      objectiveId,
      player,
    });
    const d = r.data as { score?: number } | undefined;
    return d?.score ?? 0;
  }

  async setScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number> {
    await this.cmd(`players set ${player} ${objectiveId} ${score}`);
    return score;
  }

  async addScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number> {
    await this.cmd(`players add ${player} ${objectiveId} ${score}`);
    return score;
  }

  async removeScore(
    player: string,
    objectiveId: string,
    score: number
  ): Promise<number> {
    await this.cmd(`players remove ${player} ${objectiveId} ${score}`);
    return 0;
  }

  async resetScore(player: string, objectiveId?: string): Promise<void> {
    const objArg = objectiveId !== undefined ? ` ${objectiveId}` : "";
    await this.cmd(`players reset ${player}${objArg}`);
  }

  async setDisplay(
    displaySlot: { toString(): string },
    objectiveId?: string,
    sortOrder?: { toString(): string }
  ): Promise<void> {
    const slot = String(displaySlot);
    const objArg = objectiveId !== undefined ? ` ${objectiveId}` : "";
    const sortArg = sortOrder !== undefined ? ` ${String(sortOrder)}` : "";
    await this.cmd(`objectives setdisplay ${slot}${objArg}${sortArg}`);
  }

  async getScores(
    player: string
  ): Promise<Array<{ objective: string; score: number }>> {
    const r = await this.bridge.scoreboardOp({ op: "getScores", player });
    const d = r.data as
      | { scores?: Array<{ objective: string; score: number }> }
      | undefined;
    return d?.scores ?? [];
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function readJson<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()) as T);
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function weatherTypeToString(wt: { toString(): string }): string {
  const s = String(wt).toLowerCase();
  if (s.includes("rain")) return "rain";
  if (s.includes("thunder")) return "thunder";
  return "clear";
}

function gameModeToString(gm: { toString(): string }): string {
  const s = String(gm).toLowerCase();
  if (s.includes("creative")) return "creative";
  if (s.includes("adventure")) return "adventure";
  if (s.includes("spectator")) return "spectator";
  return "survival";
}
