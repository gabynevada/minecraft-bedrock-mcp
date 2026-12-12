import { PackWorldAdapter } from "./pack-adapters.js";
import { PackTaskError } from "./pack-errors.js";
export {
  PackWorldAdapter,
  PackPlayerAdapter,
  PackScreenDisplayAdapter,
  PackScoreboardAdapter,
} from "./pack-adapters.js";
export { PackTaskError } from "./pack-errors.js";
import type { JobTask } from "../jobs/protocol.js";
import { agentContext } from "../agent/context.js";
import type { AgentTask } from "../agent/protocol.js";
import { AgentEvents, type AgentChange } from "../agent/events.js";
import type {
  TaskBlockWriteBatchOp,
  BlockWriteReceipt,
} from "../types/block-writes.js";
export type { TaskBlockWriteBatchOp } from "../types/block-writes.js";
import { readAdmissionSnapshot } from "../utils/bounded-reads.js";
import { readCost, takeTasks, TaskPerformance } from "./task-performance.js";
import { OperationReceipts, receiptOwner } from "./operation-receipts.js";
/**
 * PackBridge — HTTP-polling bridge between the Bun MCP server and a Minecraft
 * behavior pack running inside BDS.
 *
 * The behavior pack holds one bounded GET /api/poll while idle, executes the
 * returned tasks using @minecraft/server scripting API or runCommand, then
 * POSTs all results back via POST /api/results.  Events (playerJoin, etc.)
 * arrive via POST /api/event.  The pack registers on startup via POST /api/hello.
 *
 * Typed world/player adapters live in pack-adapters.ts; this module owns
 * transport, task delivery, connection state and capability negotiation.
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
  op:
    | "query"
    | "count"
    | "remove"
    | "tag_add"
    | "tag_remove"
    | "spawn_owned"
    | "group_query"
    | "group_remove";
  /** Server-derived authenticated principal; never a public tool argument. */
  owner?: string;
  groupId?: string;
  positions?: Array<{ x: number; y: number; z: number }>;
  entityType?: string;
  location?: Vec3;
  maxDistance?: number;
  /** Internal scan bounds. X/Z maxima are exclusive, Y is inclusive. */
  sceneBounds?: { min: Vec3; max: Vec3 };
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
    | "scan_region"
    | "find"
    | "heightmap"
    | "view"
    | "loaded"
    | "describe"
    | "catalog";
  prefix?: string;
  /** scan_region: x-fastest linear slice; catalog: result offset. */
  offset?: number;
  /** Optional sorted [relative offset, length] runs within this slice. */
  ranges?: [number, number][];
  /** scan_region: at most 2048 cells in this slice. */
  count?: number;
  x?: number;
  y?: number;
  z?: number;
  locations?: Vec3[];
  from?: Vec3;
  to?: Vec3;
  blockType?: string;
  compact?: boolean;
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
  detailUnavailable?: boolean;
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
    smallWriteBatches?: boolean;
    guardedWrites?: boolean;
    ownedEntityGroups?: boolean;
    blockWriteModes?: boolean;
    regionReadiness?: boolean;
    regionReads?: boolean;
    regionRanges?: boolean;
    compactReads?: boolean;
    agentEvents?: boolean;
    jobEvents?: boolean;
    resultReceipts?: boolean;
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
  controllerKey: string;
  dispatchedAt?: number;
  bytes: number;
  resolve: (r: TaskResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PackBridge {
  private taskQueue: Task[] = [];
  /** Exports may join a queued read only before a dispatch or ordering barrier. */
  readEpoch = 0;
  private waitingPoll?:
    | { wake: () => void; invalidate: () => void }
    | undefined;

  /** At most one held response. Do not take tasks for a closed or superseded
   * poll. Briefly collect siblings so rolling scans can fill one dispatch. */
  private waitForTasks(res: ServerResponse): Promise<boolean> {
    return new Promise((resolve) => {
      let flush: ReturnType<typeof setTimeout> | undefined;
      const finish = (valid: boolean) => {
        clearTimeout(timeout);
        clearTimeout(flush);
        res.off("close", invalidate);
        this.waitingPoll = undefined;
        resolve(valid);
      };
      const invalidate = () => finish(false);
      const timeout = setTimeout(() => finish(true), 400);
      this.waitingPoll = {
        invalidate,
        wake: () => {
          flush ??= setTimeout(() => finish(true), 4);
        },
      };
      res.once("close", invalidate);
    });
  }
  private readonly dispatchState: { lastOwner?: string } = {};
  readonly operationReceipts = new OperationReceipts();
  private supportsResultReceipts = false;
  agentGeneration: string | null = null;
  supportsAgentEvents = false;
  supportsJobEvents = false;
  async waitForJob(
    id: string,
    scope: string,
    generation: string,
    timeoutMs: number,
    signal?: AbortSignal
  ) {
    if (
      !this.supportsJobEvents ||
      !this._connected ||
      generation !== this.agentGeneration
    )
      return;
    await this.agentEvents.waitForJob(id, scope, timeoutMs, signal);
  }
  private eventToken = randomUUID();
  private readonly agentEvents = new AgentEvents();
  agentEventVersion(agent: string, owner: string, actionId?: string): number {
    return this.agentEvents.version(agent, owner, actionId);
  }
  agentCombatEventVersion(agent: string, owner: string): number {
    return this.agentEvents.combatVersion(agent, owner);
  }
  async waitForAgentEvent(
    agent: string,
    owner: string,
    generation: string,
    after: number,
    timeoutMs: number,
    signal?: AbortSignal,
    actionId?: string
  ): Promise<void> {
    if (!this._connected || generation !== this.agentGeneration) return;
    await this.agentEvents.wait(
      agent,
      owner,
      after,
      timeoutMs,
      signal,
      actionId
    );
  }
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
  supportsSmallWriteBatches = false;
  supportsGuardedWrites = false;
  supportsOwnedEntityGroups = false;
  supportsBlockWriteModes = false;
  private supportsRegionReadiness = false;
  supportsRegionReads = false;
  supportsRegionRanges = false;
  supportsCompactReads = false;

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
      this.operationReceipts.start(
        task.id,
        receiptOwner(agentContext.getStore()?.access),
        this.agentGeneration
      );
      const cleanup = (): void => signal?.removeEventListener("abort", abort);
      const abort = (): void => {
        clearTimeout(timer);
        const outcome =
          this.pending.get(task.id)?.dispatchedAt === undefined
            ? "not_started"
            : "unknown";
        this.finishPending(task.id, "cancelled");
        this.operationReceipts.settle(task.id, outcome);
        this.taskQueue = this.taskQueue.filter((t) => t.id !== task.id);
        cleanup();
        reject(
          new PackTaskError(
            "REQUEST_CANCELLED",
            outcome,
            "REQUEST_CANCELLED",
            task.id
          )
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        const outcome =
          this.pending.get(task.id)?.dispatchedAt === undefined
            ? "not_started"
            : "unknown";
        this.finishPending(task.id, "timedOut");
        this.operationReceipts.settle(task.id, outcome);
        this.taskQueue = this.taskQueue.filter((t) => t.id !== task.id);
        reject(
          new PackTaskError(
            `Task timed out (${this.cmdTimeoutMs}ms); outcome ${outcome}: ${task.type}`,
            outcome,
            "PACK_TASK_TIMEOUT",
            task.id
          )
        );
      }, this.cmdTimeoutMs);

      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(task.id, {
        task,
        enqueuedAt: Date.now(),
        controllerKey: agentContext.getStore()?.controllerKey ?? "",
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
      if (readCost(task) === undefined) this.readEpoch++;
      this.taskQueue.push(task);
      this.waitingPoll?.wake();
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
    if (
      ["spawn_owned", "group_query", "group_remove"].includes(args.op) &&
      !this.supportsOwnedEntityGroups
    )
      return Promise.reject(
        new PackTaskError(
          "Connected behavior pack does not support owned entity groups; rebuild and redeploy it.",
          "not_started",
          "ENTITY_GROUPS_UNSUPPORTED"
        )
      );
    return this.enqueueTask({ type: "entityOp", id: randomUUID(), ...args });
  }

  blockQueryOp(
    args: Omit<TaskBlockQueryOp, "type" | "id">
  ): Promise<TaskResult> {
    if (
      args.op === "scan_region" &&
      (!this.supportsRegionReads || (args.ranges && !this.supportsRegionRanges))
    )
      return Promise.resolve({
        id: "",
        statusCode: -1,
        statusMessage: "Connected behavior pack does not support region reads",
      });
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
        this.waitingPoll?.invalidate();
        this.readEpoch++;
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
        this.supportsSmallWriteBatches =
          this.supportsBulkBlockWrites &&
          body.capabilities?.smallWriteBatches === true;
        this.supportsGuardedWrites =
          this.supportsBulkBlockWrites &&
          body.capabilities?.guardedWrites === true;
        this.supportsOwnedEntityGroups =
          body.capabilities?.ownedEntityGroups === true;
        this.supportsBlockWriteModes =
          body.capabilities?.blockWriteModes === true;
        this.supportsRegionReadiness =
          body.capabilities?.regionReadiness === true;
        this.supportsRegionReads = body.capabilities?.regionReads === true;
        this.supportsRegionRanges =
          this.supportsRegionReads && body.capabilities?.regionRanges === true;
        this.supportsCompactReads = body.capabilities?.compactReads === true;
        this.supportsAgentEvents = body.capabilities?.agentEvents === true;
        this.supportsJobEvents =
          this.supportsAgentEvents && body.capabilities?.jobEvents === true;
        this.supportsResultReceipts =
          body.capabilities?.resultReceipts === true;
        this._worldName = body.worldName ?? "Unknown";
        this._localPlayer = body.localPlayer ?? null;
        this._players = body.players ?? [];
        this._connectedAt = new Date();
        this._lastPollAt = Date.now();
        if (!this._connected) {
          this._connected = true;
          this.onConnectCb?.();
        }
        json({ ok: true, agentEventToken: this.eventToken });
        return;
      }

      if (method === "GET" && url === "/api/poll") {
        // Old packs continue to receive an immediate response. An obsolete
        // token cannot consume tasks after the next world has registered.
        const token = req.headers["x-mcp-poll"];
        if (token !== undefined && token !== this.eventToken) {
          json({ tasks: [], connected: false });
          return;
        }
        this._lastPollAt = Date.now();
        this.waitingPoll?.invalidate();
        if (token && this._connected && this.taskQueue.length === 0) {
          const valid = await this.waitForTasks(res);
          if (res.destroyed) return;
          if (!valid || !this._connected || token !== this.eventToken) {
            json({ tasks: [], connected: false });
            return;
          }
        }
        const tasks = takeTasks(
          this.taskQueue,
          (id) => this.pending.get(id)?.enqueuedAt ?? Date.now(),
          Date.now(),
          20,
          {
            ownerOf: (id) => this.pending.get(id)?.controllerKey ?? "",
            state: this.dispatchState,
          }
        );
        if (tasks.length) this.readEpoch++;
        for (const task of tasks) {
          const pending = this.pending.get(task.id);
          if (pending) pending.dispatchedAt = Date.now();
        }
        json({ tasks, connected: this._connected });
        return;
      }

      if (method === "POST" && url === "/api/results") {
        this._lastPollAt = Date.now();
        const body = await readJson<
          TaskResult[] | { generation: string; results: TaskResult[] }
        >(req, 8 * 1024 * 1024);
        if (!body || typeof body !== "object") {
          json({ error: "invalid results" }, 400);
          return;
        }
        const generation = Array.isArray(body)
          ? this.agentGeneration
          : body.generation;
        if (
          (Array.isArray(body) && this.supportsResultReceipts) ||
          generation !== this.agentGeneration
        ) {
          json({ error: "stale or missing generation" }, 409);
          return;
        }
        const results = Array.isArray(body) ? body : body.results;
        if (
          !Array.isArray(results) ||
          results.length > 512 ||
          results.some(
            (r) =>
              !r ||
              typeof r.id !== "string" ||
              typeof r.statusCode !== "number" ||
              !Number.isFinite(r.statusCode) ||
              typeof r.statusMessage !== "string"
          )
        ) {
          json({ error: "invalid results" }, 400);
          return;
        }
        for (const r of results) {
          this.operationReceipts.complete(r, generation);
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
                receipts.some((receipt) => receipt?.success !== true));
            this.finishPending(
              r.id,
              failed ? "failed" : "completed",
              r.executionMs
            );
            if (r.detailUnavailable)
              p.reject(
                new PackTaskError(
                  "Native operation responded, but its result exceeded retention capacity; request smaller reads or reconcile world state",
                  "unknown",
                  "RESULT_DETAIL_UNAVAILABLE",
                  r.id
                )
              );
            else p.resolve(r);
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

      if (method === "POST" && url === "/api/agent-events") {
        if (
          !this._connected ||
          !this.supportsAgentEvents ||
          req.headers["authorization"] !== `Bearer ${this.eventToken}`
        ) {
          json({ error: "unauthorized" }, 401);
          return;
        }
        const body = await readJson<{
          generation: string;
          changes: AgentChange[];
          jobs?: Array<{ id: string; scope: string }>;
        }>(req, 131072);
        if (body.generation !== this.agentGeneration) {
          json({ error: "stale generation" }, 409);
          return;
        }
        if (
          (body.jobs !== undefined &&
            (!this.supportsJobEvents ||
              !Array.isArray(body.jobs) ||
              body.jobs.length > 64 ||
              body.jobs.some(
                (job) =>
                  !job ||
                  typeof job.id !== "string" ||
                  job.id.length > 96 ||
                  typeof job.scope !== "string" ||
                  job.scope.length > 256
              ))) ||
          !Array.isArray(body.changes) ||
          body.changes.length > 256 ||
          body.changes.some(
            (change) =>
              !change ||
              typeof change.agent !== "string" ||
              change.agent.length > 128 ||
              typeof change.owner !== "string" ||
              change.owner.length > 128 ||
              !["damage", "threat", "navigation", "action"].includes(
                change.kind
              ) ||
              (change.actionId !== undefined &&
                (typeof change.actionId !== "string" ||
                  change.actionId.length > 256))
          )
        ) {
          json({ error: "invalid agent events" }, 400);
          return;
        }
        for (const change of body.changes) this.agentEvents.publish(change);
        for (const job of body.jobs ?? [])
          this.agentEvents.completeJob(job.id, job.scope);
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
          performance: {
            ...this.performance.snapshot(),
            readAdmission: readAdmissionSnapshot(this.world),
          },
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
    this.waitingPoll?.invalidate();
    this.readEpoch++;
    this.eventToken = randomUUID();
    this.agentEvents.reset();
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
          "PACK_DISCONNECTED",
          id
        )
      );
      this.operationReceipts.settle(
        id,
        p.dispatchedAt === undefined ? "not_started" : "unknown"
      );
      this.finishPending(id, "failed");
    }
    this.taskQueue.length = 0;
    this.onDisconnectCb?.();
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function readJson<T>(req: IncomingMessage, maxBytes = Infinity): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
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
