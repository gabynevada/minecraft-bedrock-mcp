/**
 * FakePack — a behavior-pack stand-in that speaks the real wire protocol.
 *
 * It does exactly what `behavior-pack/src/main.ts` does on the network:
 *
 *   POST /api/hello  →  (loop) GET /api/poll  →  POST /api/results
 *
 * but executes every task against an in-memory {@link FakeWorld} instead of a
 * live Bedrock world. Plugged into a real, running PackBridge it closes the
 * full stack:  MCP client → McpHttpServer → tool → PackWorldAdapter →
 * PackBridge → FakePack → FakeWorld → back.
 *
 * Reused by both `tests/tools-e2e.test.ts` and the `--auto-test` runtime mode,
 * so the thing CI checks and the thing you run while iterating are identical.
 */

import type { Task, TaskResult } from "../../src/transport/pack-bridge.js";
import { FakeWorld, type FakePlayerState } from "./fake-world.js";

function packPlayer(p: FakePlayerState, isLocal: boolean) {
  return {
    name: p.name,
    xuid: null,
    isLocalPlayer: isLocal,
    isValid: true,
    isLoaded: true,
    rawName: p.name,
    uniqueId: `uid-${p.name}`,
    uuid: null,
    deviceId: null,
  };
}

export interface FakePackOptions {
  /** Bridge base URL, e.g. http://127.0.0.1:8059 */
  baseUrl: string;
  world: FakeWorld;
  /** Poll cadence in ms. Tight by default for fast tests. */
  pollIntervalMs?: number;
}

export class FakePack {
  readonly world: FakeWorld;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private running = false;
  private registered = false;
  private loopPromise: Promise<void> | null = null;

  /** Every task this pack has executed, newest last. */
  readonly tasksSeen: Task[] = [];

  constructor(opts: FakePackOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.world = opts.world;
    this.pollIntervalMs = opts.pollIntervalMs ?? 15;
  }

  /** Register with the bridge and start the poll loop. Resolves once the
   *  bridge acknowledges hello and the connect-greeting has been drained. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.hello();
    this.loopPromise = this.loop();
    // Drain the "AI tools are now available" greeting the server enqueues
    // on connect so tests start from a clean task log.
    await this.drain();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopPromise) await this.loopPromise;
    this.loopPromise = null;
    try {
      await fetch(`${this.baseUrl}/api/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch {
      // bridge already gone — fine for teardown
    }
  }

  /** Wait until the bridge has no queued tasks (all round-trips settled). */
  async drain(maxMs = 3000): Promise<void> {
    const deadline = Date.now() + maxMs;
    // Two consecutive empty polls = quiescent (a task could be mid-flight
    // between poll and results on the first empty read).
    let consecutiveEmpty = 0;
    while (Date.now() < deadline) {
      await sleep(this.pollIntervalMs);
      const status = await this.status();
      if (status && status.queued === 0) {
        if (++consecutiveEmpty >= 2) return;
      } else {
        consecutiveEmpty = 0;
      }
    }
  }

  private async status(): Promise<{
    connected: boolean;
    queued: number;
  } | null> {
    try {
      const res = await fetch(`${this.baseUrl}/api/status`);
      if (res.status !== 200) return null;
      const body = (await res.json()) as Record<string, unknown>;
      return {
        connected: body["connected"] === true,
        // PackBridge exposes unpolled tasks as `queueDepth`. A task that has
        // been polled but not yet resulted lives in an internal `pending`
        // map that status does not surface; the two-empty-polls rule in
        // drain() covers that mid-flight gap.
        queued:
          typeof body["queueDepth"] === "number"
            ? (body["queueDepth"] as number)
            : 0,
      };
    } catch {
      return null;
    }
  }

  private async hello(): Promise<void> {
    const players = this.world.players;
    const local = players[0];
    await fetch(`${this.baseUrl}/api/hello`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packVersion: "1.0.0",
        capabilities: {
          biomes: true,
          bulkBlockWrites: true,
          smallWriteBatches: true,
          guardedWrites: true,
          blockWriteModes: true,
          regionReadiness: true,
          materialDefaults: true,
          regionReads: true,
          regionRanges: true,
          compactReads: true,
          guardedViews: true,
          uniformRegions: true,
        },
        worldName: this.world.worldName,
        localPlayer: local ? packPlayer(local, true) : null,
        players: players.map((p, i) => packPlayer(p, i === 0)),
      }),
    });
    this.registered = true;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      await sleep(this.pollIntervalMs);
      if (!this.running) break;
      this.world.jobs.tick();
      try {
        if (!this.registered) {
          await this.hello();
        }
        const res = await fetch(`${this.baseUrl}/api/poll`);
        if (res.status !== 200) {
          this.registered = false;
          continue;
        }
        const body = (await res.json()) as {
          tasks?: Task[];
          connected?: boolean;
        };
        if (body.connected === false) {
          // Fresh bridge container that hasn't seen our hello.
          this.registered = false;
          continue;
        }
        const tasks = body.tasks ?? [];
        if (tasks.length === 0) continue;

        const results: TaskResult[] = tasks.map((task) => {
          this.tasksSeen.push(task);
          return this.world.executeTask(task);
        });

        await fetch(`${this.baseUrl}/api/results`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(results),
        });
      } catch {
        // Network blip / bridge stopping — re-register next tick.
        this.registered = false;
      }
    }
  }

  /** Tasks of a given wire type seen so far (for assertions). */
  tasksOfType<T extends Task["type"]>(
    type: T
  ): Array<Extract<Task, { type: T }>> {
    return this.tasksSeen.filter(
      (t): t is Extract<Task, { type: T }> => t.type === type
    );
  }

  /** Raw command strings the pack received (cmd tasks), in order. */
  get commands(): string[] {
    return this.world.commandLog;
  }

  /** Forget all recorded tasks/commands (start a fresh assertion window). */
  clearLog(): void {
    this.tasksSeen.length = 0;
    this.world.commandLog.length = 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
