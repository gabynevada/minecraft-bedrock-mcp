/**
 * The TypeScript bridge and the Blood bridge side by side, each with a simulated pack and world of
 * its own. A script says how the packs misbehave: they refuse work, lose it, stop polling or drop
 * the connection. `sequence.ts` compares what both bridges make of that.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { ReadInbox } from "../../../behavior-pack/src/task-results.js";
import { JobEngine } from "../../../src/jobs/engine.js";
import type { JobOperation } from "../../../src/jobs/protocol.js";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import {
  PACK_CAPABILITIES,
  PACK_LIMITS,
  PACK_REVISION,
  type PackCapabilities,
  type PollResponse,
} from "../../../src/transport/task-protocol.js";
import { FakeWorld, makePlayer } from "../../../tests/helpers/fake-world.js";
import { startHarness } from "../../../tests/helpers/harness.js";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** What the pack answers instead of its usual reply. */
export type Reply = Partial<TaskResult> & {
  /** Never answers this task. */
  silent?: true;
  /** Drops the connection instead of answering this and every later task of the poll. */
  drop?: true;
  /** Answers, and drops the connection so many milliseconds later. */
  dropAfter?: number;
  /** Answers, and then does not poll for so many milliseconds. */
  pause?: number;
  /** Runs before the answers of the poll go out. */
  before?: () => Promise<unknown>;
};
/**
 * `nth` counts the tasks of a call from 0, and `same` those of the same type. The commands inside a
 * job are not tasks: their ID is "job", `nth` is -1 and `same` counts them alone.
 */
export type Script = (
  task: Task,
  nth: number,
  same: number
) => Reply | undefined;

export interface Setup {
  /** The names of the players online. */
  players?: string[];
  capabilities?: Partial<PackCapabilities>;
  /** The protocol from before revision 2: no generation, no token and no held polls. */
  legacy?: boolean;
  /** A pack that cannot take a whole batch in one task. */
  noSubmit?: boolean;
  /** Runs the jobs before each request about one, so that what it finds does not depend on time. */
  promptJobs?: boolean;
  /** How long the pack stays away after a dropped connection. */
  away?: number;
  /** Settings of both bridges, besides their tokens. */
  env?: Record<string, string>;
}

export const GENERATION = "parity-world";
const PLAYERS = ["Gaby", "Ann Lee", 'a"b\\c', "José 😀"];

/** What an operation of a job does, as a task. Its ID marks it as part of a job. */
function jobTask(op: JobOperation): Task {
  const id = "job";
  if (op.type === "command") return { type: "cmd", id, cmd: op.command };
  assert(op.type === "set" || op.type === "fill");
  const what = {
    blockId: op.block,
    ...(op.states ? { blockStates: op.states } : {}),
  };
  return op.type === "set"
    ? { type: "blockWriteOp", id, op: "set", location: op.position, ...what }
    : {
        type: "blockWriteOp",
        id,
        op: "fill",
        from: op.from,
        to: op.to,
        ...what,
      };
}

export class ScriptedWorld extends FakeWorld {
  script: Script | undefined;
  noSubmit = false;
  promptJobs = false;
  readonly endedJobs: Array<{ id: string; scope: string }> = [];
  private counts = new Map<string, number>();
  private total = 0;

  override readonly jobs = new JobEngine(GENERATION, {
    acquire: () => undefined,
    release: () => {},
    completed: (id, scope) => void this.endedJobs.push({ id, scope }),
    start: (op) => {
      // The command "hold 300" keeps its job busy for 300 ms.
      const hold = op.type === "command" && /^hold (\d+)$/.exec(op.command);
      const until = hold ? Date.now() + Number(hold[1]) : 0;
      return {
        poll: () => {
          if (Date.now() < until) return undefined;
          const { statusCode, statusMessage } = this.perform(jobTask(op));
          return { success: statusCode >= 0, message: statusMessage };
        },
        cancel: () => {},
      };
    },
  });

  /** Runs the jobs until whatever is left has to wait. */
  finishJobs(): void {
    let left = -1;
    for (let calm = 0; calm < 3;) {
      this.jobs.tick();
      const now = this.jobs.workload().bufferedOperations;
      calm = now === left ? calm + 1 : 0;
      left = now;
    }
  }

  /** Every block, entity and command, in the order in which they came. */
  contents(): string[] {
    const { blocks } = this as unknown as { blocks: Map<string, unknown> };
    return [
      ...[...blocks].map(([at, block]) => `${at} ${JSON.stringify(block)}`),
      ...this.entities.map((e) => `${e.typeId} ${JSON.stringify(e.location)}`),
      ...this.commandLog,
    ];
  }

  begin(script: Script | undefined): void {
    this.script = script;
    this.counts = new Map();
    this.total = 0;
  }

  perform(task: Task): TaskResult & Reply {
    const kind = task.id === "job" ? "job" : task.type;
    const same = this.counts.get(kind) ?? 0;
    this.counts.set(kind, same + 1);
    const nth = kind === "job" ? -1 : this.total++;
    if (this.promptJobs && task.type === "jobOp") this.finishJobs();
    const reply = this.script?.(task, nth, same);
    if (reply && reply.statusCode === undefined && !("data" in reply))
      return { ...this.executeTask(task), ...reply };
    if (reply)
      return { id: task.id, statusCode: 0, statusMessage: "", ...reply };
    const result = this.executeTask(task);
    if (
      this.noSubmit &&
      task.type === "jobOp" &&
      task.input.action === "capabilities"
    )
      delete (result.data as { submit_commands?: true }).submit_commands;
    return result;
  }
}

/** A behavior pack as far as a bridge can tell. */
export class Pack {
  readonly seen: Array<{ task: Task; at: number }> = [];
  /** What the bridge said in the chat on its own. */
  readonly greetings: string[] = [];
  /** Changes when the world starts again. */
  generation = GENERATION;
  private inbox = new ReadInbox(GENERATION);
  protected token = "";
  protected registered = false;
  /** What the bridge said that it understands. */
  protected accepted: Partial<PackCapabilities> | undefined;
  private running = true;
  private awayUntil = 0;
  private resting = false;
  private polling = false;
  private readonly loop: Promise<void>;
  private readonly ticker: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(
    private readonly url: string,
    readonly world: ScriptedWorld,
    protected readonly setup: Setup
  ) {
    this.loop = this.run();
    this.ticker = setInterval(() => this.tick(), 5);
  }

  /** Runs the jobs, and says which have ended. */
  protected tick(): void {
    this.world.jobs.tick();
    if (!this.registered || !this.world.endedJobs.length) return;
    const jobs = this.world.endedJobs.splice(0);
    const { legacy, capabilities } = this.setup;
    if (!legacy && capabilities?.jobEvents !== false)
      void this.reportEnds(jobs);
  }

  /** Tells the bridge that jobs have ended. */
  async reportEnds(jobs: Array<{ id: string; scope: string }>): Promise<void> {
    await this.post("/api/agent-events", { changes: [], jobs });
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  protected async post(path: string, body: JsonObject | Json[]): Promise<Json> {
    const generation = { generation: this.generation };
    const response = await fetch(`${this.url}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(
        Array.isArray(body) || this.setup.legacy
          ? body
          : { ...generation, ...body }
      ),
    });
    return (await response.json()) as Json;
  }

  protected rosterRevision = 1;

  private async hello(): Promise<void> {
    const players = this.world.players.map(({ name }, i) => ({
      name,
      rawName: name,
      uniqueId: `uid-${name}`,
      uuid: null,
      deviceId: null,
      xuid: null,
      isLocalPlayer: i === 0,
      isValid: true,
      isLoaded: true,
    }));
    const { legacy, capabilities } = this.setup;
    this.token = "";
    const reply = (await this.post("/api/hello", {
      packVersion: "1.0.0",
      worldName: "Parity",
      localPlayer: players[0] ?? null,
      players,
      ...(legacy
        ? {}
        : {
            protocolRevision: PACK_REVISION,
            limits: PACK_LIMITS,
            rosterRevision: this.rosterRevision,
          }),
      // An old pack names its world only for its simulated players.
      ...(!legacy || capabilities?.simulatedPlayer
        ? { agentGeneration: this.generation }
        : {}),
      capabilities: {
        ...PACK_CAPABILITIES,
        ...(legacy
          ? {
              agentEvents: false,
              jobEvents: false,
              simulatedPlayer: false,
              resultReceipts: false,
              readDispatch: false,
              initialReadDispatch: false,
            }
          : {}),
        ...capabilities,
      },
    })) as {
      agentEventToken: string;
      capabilities?: Partial<PackCapabilities>;
    };
    this.inbox = new ReadInbox(this.generation);
    this.accepted = reply.capabilities;
    if (!legacy) this.token = reply.agentEventToken;
    this.registered = true;
  }

  private async run(): Promise<void> {
    while (this.running) {
      if (Date.now() < this.awayUntil || this.setup.legacy) await Bun.sleep(8);
      if (this.resting && this.registered && this.running) {
        await Bun.sleep(3);
        continue;
      }
      if (!this.running || Date.now() < this.awayUntil) continue;
      try {
        if (!this.registered) await this.hello();
        await this.poll();
      } catch {
        this.registered = false;
        await Bun.sleep(8);
      }
    }
  }

  private async poll(): Promise<void> {
    const token = this.token;
    this.polling = true;
    const reply = (await (
      await fetch(`${this.url}/api/poll`, {
        headers: token
          ? { "X-MCP-Poll": token, "X-MCP-Dispatch": this.inbox.accepted }
          : {},
      }).finally(() => (this.polling = false))
    ).json()) as PollResponse;
    if (!this.registered || token !== this.token) return;
    if (!reply.connected) {
      this.registered = false;
      return;
    }
    const tasks = reply.dispatch
      ? this.inbox.accept(reply.dispatch)
      : reply.tasks;
    if (!tasks.length) return;
    this.busy = true;
    try {
      await this.execute(tasks);
    } finally {
      this.busy = false;
    }
  }

  private async execute(tasks: Task[]): Promise<void> {
    const results: TaskResult[] = [];
    let pause = 0;
    let dropAfter: number | undefined;
    const before: Array<() => Promise<unknown>> = [];
    for (const task of tasks) {
      // A bridge greets the world when a pack connects, and players who join.
      if (task.type === "cmd" && task.cmd.startsWith("say §")) {
        this.greetings.push(task.cmd);
        results.push({ id: task.id, statusCode: 0, statusMessage: "" });
        continue;
      }
      this.seen.push({ task, at: Date.now() });
      const {
        silent,
        drop,
        dropAfter: later,
        pause: rest,
        before: first,
        ...result
      } = this.world.perform(task);
      if (first) before.push(first);
      if (drop) return this.drop();
      if (!silent) results.push(result);
      pause = Math.max(pause, rest ?? 0);
      dropAfter ??= later;
    }
    for (const wait of before) await wait();
    if (dropAfter !== undefined) setTimeout(() => void this.drop(), dropAfter);
    if (results.length)
      await this.post(
        "/api/results",
        this.setup.legacy
          ? (results as unknown as Json[])
          : { results: results as unknown as Json[] }
      );
    if (pause) await Bun.sleep(pause);
  }

  /** Asks for no more tasks, once the poll under way is over. */
  async rest(): Promise<void> {
    this.resting = true;
    do await Bun.sleep(8);
    while (this.polling || this.busy);
  }

  wake(): void {
    this.resting = false;
  }

  /** Sends an answer that nobody waits for any more. */
  async report(result: TaskResult): Promise<void> {
    await this.post("/api/results", { results: [result as never] });
  }

  /** Ends the connection. The pack comes back on its own. */
  async drop(): Promise<void> {
    this.registered = false;
    this.awayUntil = Date.now() + (this.setup.away ?? 60);
    await this.post("/api/disconnect", {});
  }

  /** Waits until the pack is registered and nothing is left to do. */
  async settle(): Promise<void> {
    for (let quiet = 0, i = 0; quiet < 2; i++) {
      assert(i < 2000, "the pack did not settle");
      const status = (await (await fetch(`${this.url}/api/status`)).json()) as {
        connected: boolean;
        queueDepth: number;
      };
      const calm = status.connected && !status.queueDepth && !this.busy;
      quiet = calm && this.registered ? quiet + 1 : 0;
      await Bun.sleep(5);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.ticker);
    await this.loop;
    if (this.registered)
      await this.post("/api/disconnect", {}).catch(() => null);
    this.registered = false;
  }
}

export interface Side {
  name: "TypeScript" | "Blood";
  url: string;
  packUrl: string;
  token: string;
  pack: Pack;
}

export function newWorld(setup: Setup): ScriptedWorld {
  const world = new ScriptedWorld({
    players: (setup.players ?? PLAYERS).map((name) => makePlayer(name)),
  });
  world.noSubmit = setup.noSubmit ?? false;
  world.promptJobs = setup.promptJobs ?? false;
  world.time = { absoluteTime: 54321, timeOfDay: 6321, day: 2 };
  world.setBlockDirect(3, 70, 4, "minecraft:oak_log", { pillar_axis: "x" });
  world.setBlockDirect(0, 64, 0, "minecraft:stone");
  world.scoreboard.set("kills", {
    displayName: "Kills",
    scores: new Map([["Gaby", 7]]),
  });
  return world;
}

async function freePorts(): Promise<[number, number]> {
  // Hold both probes open together so the ports differ.
  const probes = [createServer(), createServer()];
  const ports = await Promise.all(
    probes.map(
      (probe) =>
        new Promise<number>((done, fail) => {
          probe.once("error", fail);
          probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            assert(address && typeof address === "object");
            done(address.port);
          });
        })
    )
  );
  await Promise.all(
    probes.map((probe) => new Promise((done) => probe.close(done)))
  );
  return [ports[0]!, ports[1]!];
}

/** Every Blood bridge of this process. None may outlive it, whatever goes wrong. */
const servers = new Set<Bun.Subprocess>();
process.on("exit", () => {
  for (const server of servers) server.kill("SIGKILL");
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(1));

async function startBlood(executable: string, token: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [packPort, mcpPort] = await freePorts();
    const server = Bun.spawn(
      [executable, `--port=${packPort}`, `--mcp-port=${mcpPort}`],
      {
        env: { ...process.env, MCP_BRIDGE_TOKEN: token },
        stdout: "ignore",
        stderr: "ignore",
      }
    );
    servers.add(server);
    // It ends at once when another process has just taken one of its ports.
    for (let i = 0; i < 200 && server.exitCode === null; i++) {
      const ready = await fetch(`http://127.0.0.1:${packPort}/api/status`).then(
        (r) => r.ok,
        () => false
      );
      if (ready) return { server, packPort, mcpPort };
      await Bun.sleep(25);
    }
    server.kill("SIGKILL");
    servers.delete(server);
  }
  throw new Error("Blood did not start");
}

export async function startPair(executable: string, setup: Setup) {
  const harness = await startHarness({ pollIntervalMs: 5 });
  await harness.pack.stop();
  const token = "parity-token";
  const { server, packPort, mcpPort } = await startBlood(executable, token);
  const side = (
    name: Side["name"],
    [pack, mcp]: [number, number],
    secret: string
  ): Side => {
    const packUrl = `http://127.0.0.1:${pack}`;
    return {
      name,
      url: `http://127.0.0.1:${mcp}/mcp`,
      packUrl,
      token: secret,
      pack: new Pack(packUrl, newWorld(setup), setup),
    };
  };
  const ts = side(
    "TypeScript",
    [harness.packPort, harness.mcpPort],
    // startHarness puts its token here.
    process.env["MCP_BRIDGE_TOKEN"]!
  );
  const blood = side("Blood", [packPort, mcpPort], token);
  await Promise.all([ts.pack.settle(), blood.pack.settle()]);
  const disconnect = () => Promise.all([ts.pack.stop(), blood.pack.stop()]);
  const stop = async () => {
    await disconnect();
    await harness.stop();
    server.kill("SIGTERM");
    assert.equal(await server.exited, 0, "Blood did not shut down cleanly");
    servers.delete(server);
  };
  return { ts, blood, server, disconnect, stop };
}
export type Pair = Awaited<ReturnType<typeof startPair>>;

export async function rpc(
  side: Side,
  method: string,
  params: string
): Promise<Json> {
  const name = /^"(?:name|uri)":"([^"]*)",/.exec(params)?.[1];
  const response = await fetch(side.url, {
    method: "POST",
    // No call of the comparison takes half as long.
    signal: AbortSignal.timeout(50_000),
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${side.token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: `{"jsonrpc":"2.0","id":1,"method":"${method}","params":{${params}"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"parity","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}`,
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${side.name}: ${text.slice(0, 300)}`);
  const line = text.trimStart().startsWith("{")
    ? text
    : text
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:") && l.length > 6)!
        .slice(5);
  const reply = JSON.parse(line) as { result?: Json };
  assert(reply.result, `${side.name}: ${line.slice(0, 300)}`);
  return reply.result;
}

/** A small seeded generator (mulberry32), so that a seed always gives the same calls. */
export function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A result that the TypeScript bridge kept as a resource, with every picture. */
export async function readRetained(
  side: Side,
  index: string
): Promise<{ envelope: JsonObject; images: string[] }> {
  const read = async (uri: string) =>
    (
      (await rpc(side, "resources/read", `"uri":"${uri}",`)) as {
        contents: Array<{ text?: string; blob?: string }>;
      }
    ).contents[0]!;
  const about = JSON.parse((await read(index)).text!) as {
    first: string;
    imageCount: number;
  };
  const parts: string[] = [];
  for (let next: string | null = about.first; next;) {
    const page = JSON.parse((await read(next)).text!) as {
      chunk: string;
      next: string | null;
    };
    parts.push(page.chunk);
    next = page.next;
  }
  const images: string[] = [];
  for (let i = 0; i < about.imageCount; i++)
    images.push((await read(index.replace(/index$/, `image-${i}`))).blob!);
  return { envelope: JSON.parse(parts.join("")) as JsonObject, images };
}
