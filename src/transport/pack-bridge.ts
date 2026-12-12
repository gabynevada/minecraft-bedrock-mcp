import { PackWorldAdapter } from "./pack-adapters.js";
import { PackTaskError } from "./pack-errors.js";
export {
  PackWorldAdapter,
  PackPlayerAdapter,
  PackScreenDisplayAdapter,
  PackScoreboardAdapter,
} from "./pack-adapters.js";
export { PackTaskError } from "./pack-errors.js";

import { agentContext } from "../agent/context.js";

import { AgentEvents, type AgentChange } from "../agent/events.js";
import type { BlockWriteReceipt } from "../types/block-writes.js";
import {
  negotiateCapabilities,
  type EventBody,
  type HelloBody,
  type PackMetrics,
  type ReadDispatch,
  type PackPlayer,
  type Task,
  type TaskResult,
  type TaskEffectOp,
  type TaskEntityOp,
  type TaskBlockQueryOp,
  type TaskBlockWriteOp,
  type TaskSoundOp,
  type TaskPersistOp,
  type TaskScoreboardOp,
  type TaskBiomeOp,
} from "./task-protocol.js";
export type * from "./task-protocol.js";
import { recoverTrackedAreas } from "../utils/integration/ensure-loaded.js";
import { readAdmissionSnapshot } from "../utils/bounded-reads.js";
import { DispatchBudget, WORK_POLICY } from "./work-policy.js";
import { JOB_LIMITS } from "../jobs/protocol.js";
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
  mutationEpoch = 0;
  private waitingPoll?:
    | { wake: () => void; invalidate: () => void }
    | undefined;

  /** At most one held response. Do not take tasks for a closed or superseded
   * poll. Briefly collect siblings so rolling scans can fill one dispatch. */
  private waitForTasks(res: ServerResponse, timeoutMs = 400): Promise<boolean> {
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
      const timeout = setTimeout(() => finish(true), timeoutMs);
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
  private readonly budget = new DispatchBudget();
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
  supportsMaterialDefaults = false;
  supportsUniformRegions = false;
  supportsSparseRegions = false;
  supportsGuardedViews = false;
  supportsCompactReads = false;

  // Adapters are created once and reused; their behaviour reflects _connected.
  private connection = new AbortController();
  get connectionSignal(): AbortSignal {
    return this.connection.signal;
  }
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
    const bound = agentContext.getStore()?.worldSignal;
    if (bound && bound !== this.connectionSignal)
      return Promise.reject(
        new PackTaskError(
          "World connection changed",
          "not_started",
          "WORLD_CHANGED"
        )
      );
    if (this.pending.has(task.id))
      return Promise.reject(new Error("DUPLICATE_TASK_ID"));

    const bytes = Buffer.byteLength(JSON.stringify(task));
    if (bytes > WORK_POLICY.maxTaskBytes)
      return Promise.reject(new Error("TASK_BYTES_LIMIT"));
    if (
      this.pending.size >= WORK_POLICY.maxPending ||
      this.pendingBytes + bytes > WORK_POLICY.maxPendingBytes
    )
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
      const readOnly = readCost(task) !== undefined;
      this.operationReceipts.start(
        task.id,
        receiptOwner(agentContext.getStore()?.access),
        this.agentGeneration,
        readOnly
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
      if (!readOnly) {
        this.readEpoch++;
        this.mutationEpoch++;
      }
      this.taskQueue.push(task);
      this.waitingPoll?.wake();
    });
  }

  private finishPending(
    id: string,
    outcome: "completed" | "failed" | "cancelled" | "timedOut",
    executionMs?: number,
    data?: unknown
  ): void {
    const p = this.pending.get(id);
    if (!p) return;
    const now = Date.now();
    this.performance.record(p.task, {
      outcome,
      bytes: p.bytes,
      data,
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
    if (
      (args.probeUniform && !this.supportsUniformRegions) ||
      (args.probeSparse &&
        (!args.probeUniform || !this.supportsSparseRegions)) ||
      (args.guard && !this.supportsGuardedViews)
    )
      return Promise.resolve({
        id: "",
        statusCode: -1,
        statusMessage: "Unsupported block query optimization",
      });
    if (args.op === "defaults" && !this.supportsMaterialDefaults)
      return Promise.resolve({
        id: "",
        statusCode: -1,
        statusMessage:
          "Connected behavior pack does not support material defaults",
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

  private dispatchTasks(queue: Task[]): Task[] {
    const tasks = takeTasks(
      queue,
      (id) => this.pending.get(id)?.enqueuedAt ?? Date.now(),
      Date.now(),
      WORK_POLICY.maxTasksPerPoll,
      {
        budget: this.budget.current(Date.now()),
        ownerOf: (id) => this.pending.get(id)?.controllerKey ?? "",
        state: this.dispatchState,
      }
    );
    if (tasks.length) this.readEpoch++;
    for (const task of tasks) {
      const pending = this.pending.get(task.id);
      if (pending) pending.dispatchedAt = Date.now();
    }
    return tasks;
  }

  private supportsReadDispatch = false;
  private initialReadDispatch = false;
  // Only one batch may be in transit. Keep the same Pending task references
  // so recovery does not charge them twice or resurrect cancelled work.
  private offered: { parent?: string; dispatch: ReadDispatch } | undefined;

  private recoverDispatch() {
    if (!this.offered) return;
    const { dispatch } = this.offered;
    dispatch.tasks = dispatch.tasks.filter(
      (task) => this.pending.get(task.id)?.task === task
    );
    if (dispatch.tasks.length) return dispatch;
    this.offered = undefined;
    return;
  }

  private async offerReads(res: ServerResponse, token: string, parent: string) {
    if (this.waitingPoll || !this._connected || !this.agentGeneration) return;
    if (!this.taskQueue.length && !(await this.waitForTasks(res, 12))) return;
    if (
      res.destroyed ||
      !this._connected ||
      token !== this.eventToken ||
      this.offered
    )
      return;
    // Preserve the existing fairness and tick budget within a bounded prefix.
    // Stop at the first other task, including every ordering barrier.
    const prefix: TaskBlockQueryOp[] = [];
    let bytes = 0;
    for (const task of this.taskQueue) {
      if (task.type !== "blockQueryOp") break;
      bytes += this.pending.get(task.id)!.bytes;
      if (bytes > 256 * 1024) break;
      prefix.push(task);
    }
    if (!prefix.length) return;
    this.taskQueue.splice(0, prefix.length);
    const tasks = this.dispatchTasks(prefix) as TaskBlockQueryOp[];
    this.taskQueue.unshift(...prefix);
    const dispatch = {
      generation: this.agentGeneration,
      dispatchId: randomUUID(),
      tasks,
    };
    this.offered = { parent, dispatch };
    return dispatch;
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
        const features = negotiateCapabilities(body.capabilities);
        const generation = features.simulatedPlayer
          ? (body.agentGeneration ?? null)
          : null;
        const sameWorld =
          typeof generation === "string" &&
          generation.length > 0 &&
          generation === this.agentGeneration &&
          this._worldName === (body.worldName ?? "Unknown");
        if (this._connected && !sameWorld)
          this.markDisconnected("world restarted");
        this.agentGeneration = generation;
        this._supportsBiomes = features.biomes;
        this.supportsBulkBlockWrites = features.bulkBlockWrites;
        this.supportsSmallWriteBatches = features.smallWriteBatches;
        this.supportsGuardedWrites = features.guardedWrites;
        this.supportsOwnedEntityGroups = features.ownedEntityGroups;
        this.supportsBlockWriteModes = features.blockWriteModes;
        this.supportsRegionReadiness = features.regionReadiness;
        this.supportsRegionReads = features.regionReads;
        this.supportsRegionRanges = features.regionRanges;
        this.supportsMaterialDefaults = features.materialDefaults;
        this.supportsUniformRegions = features.uniformRegions;
        this.supportsSparseRegions = features.sparseRegions;
        this.supportsGuardedViews = features.guardedViews;
        this.supportsCompactReads = features.compactReads;
        this.supportsAgentEvents = features.agentEvents;
        this.supportsJobEvents = features.jobEvents;
        this.supportsResultReceipts = features.resultReceipts;
        this.supportsReadDispatch = features.readDispatch && !!generation;
        this.initialReadDispatch = features.initialReadDispatch && !!generation;
        this._worldName = body.worldName ?? "Unknown";
        this._localPlayer = body.localPlayer ?? null;
        this._players = body.players ?? [];
        this._connectedAt = new Date();
        this._lastPollAt = Date.now();
        if (!this._connected) {
          const previous = this.connectionSignal;
          this.connection.abort(new Error("World connection changed"));
          this.connection = new AbortController();
          this._connected = true;
          if (sameWorld) recoverTrackedAreas(this.world, previous);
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
        const dispatch = this.recoverDispatch();
        if (dispatch) {
          if (!token || !this.supportsReadDispatch) {
            json({ tasks: [], connected: false });
            return;
          }
          if (req.headers["x-mcp-dispatch"] !== dispatch.dispatchId) {
            json({ tasks: [], connected: true, dispatch });
            return;
          }
          this.offered = undefined;
        }
        if (token && this._connected && this.taskQueue.length === 0) {
          const valid = await this.waitForTasks(res);
          if (res.destroyed) return;
          if (!valid || !this._connected || token !== this.eventToken) {
            json({ tasks: [], connected: false });
            return;
          }
        }
        const tasks = this.dispatchTasks(this.taskQueue);
        if (
          token &&
          this.initialReadDispatch &&
          this.agentGeneration &&
          tasks.length &&
          tasks.every((task) => task.type === "blockQueryOp") &&
          tasks.reduce((sum, t) => sum + this.pending.get(t.id)!.bytes, 0) <=
            256 * 1024
        ) {
          const dispatch = {
            generation: this.agentGeneration,
            dispatchId: randomUUID(),
            tasks,
          };
          this.offered = { dispatch };
          json({ tasks: [], connected: true, dispatch });
          return;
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
              (r.notStarted !== undefined &&
                (r.notStarted !== true || r.statusCode >= 0)) ||
              typeof r.statusCode !== "number" ||
              !Number.isFinite(r.statusCode) ||
              typeof r.statusMessage !== "string"
          )
        ) {
          json({ error: "invalid results" }, 400);
          return;
        }
        const next = req.headers["x-mcp-next"];
        if (next !== undefined && next !== this.eventToken) {
          json({ error: "stale registration" }, 409);
          return;
        }
        const offered = this.offered?.dispatch;
        if (
          offered &&
          req.headers["x-mcp-dispatch"] === offered.dispatchId &&
          results.some((r) => offered.tasks.some((t) => t.id === r.id))
        )
          this.offered = undefined;
        let parent: string | undefined;
        for (const r of results) {
          if (r.notStarted) this.operationReceipts.settle(r.id, "not_started");
          else this.operationReceipts.complete(r, generation);
          const p = this.pending.get(r.id);
          if (p) {
            if (p.dispatchedAt !== undefined) parent = r.id;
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
              r.executionMs,
              r.data
            );
            if (r.notStarted)
              p.reject(
                new PackTaskError(
                  r.statusMessage,
                  "not_started",
                  "PACK_BATCH_INTERRUPTED",
                  r.id
                )
              );
            else if (r.detailUnavailable)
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
        if (next && this.supportsReadDispatch && this._connected) {
          const existing = this.recoverDispatch();
          if (existing && results.some((r) => r.id === this.offered?.parent)) {
            json({ ok: true, dispatch: existing });
            return;
          }
          if (!existing && parent) {
            const dispatch = await this.offerReads(res, next, parent);
            if (!res.destroyed) json({ ok: true, dispatch });
            return;
          }
        }
        json({ ok: true });
        return;
      }

      if (method === "POST" && url === "/api/metrics") {
        const body = await readJson<PackMetrics>(req);
        // Keep legacy samples for diagnostics, but only the current registered
        // pack can adjust the dispatch budget.
        if (
          this._connected &&
          req.headers["authorization"] === `Bearer ${this.eventToken}`
        )
          this.budget.observe(body, Date.now());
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
            dispatch: {
              ...this.budget.snapshot(Date.now()),
              limits: WORK_POLICY,
              jobLimits: {
                active: JOB_LIMITS.active,
                perTick: JOB_LIMITS.perTick,
                tickBudgetMs: JOB_LIMITS.tickBudgetMs,
              },
            },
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
    this.offered = undefined;
    this.waitingPoll?.invalidate();
    this.readEpoch++;
    this.eventToken = randomUUID();
    this.agentEvents.reset();
    this.budget.reset();
    delete this.dispatchState.lastOwner;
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
    // Preserve dispatch certainty before cancelling waits and queued reads.
    this.connection.abort(new Error("World connection changed"));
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
