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
  private readonly inbox = new ReadInbox(GENERATION);
  private token = "";
  private registered = false;
  private running = true;
  private awayUntil = 0;
  private readonly loop: Promise<void>;
  private readonly ticker: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(
    private readonly url: string,
    readonly world: ScriptedWorld,
    private readonly setup: Setup
  ) {
    this.loop = this.run();
    this.ticker = setInterval(() => this.tick(), 5);
  }

  /** Runs the jobs, and says which have ended. */
  private tick(): void {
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

  private async post(path: string, body: JsonObject | Json[]): Promise<Json> {
    const generation = { generation: GENERATION };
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
            rosterRevision: 1,
            agentGeneration: GENERATION,
          }),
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
    })) as { agentEventToken: string };
    if (!legacy) this.token = reply.agentEventToken;
    this.registered = true;
  }

  private async run(): Promise<void> {
    while (this.running) {
      if (Date.now() < this.awayUntil || this.setup.legacy) await Bun.sleep(8);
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
    const reply = (await (
      await fetch(`${this.url}/api/poll`, {
        headers: token
          ? { "X-MCP-Poll": token, "X-MCP-Dispatch": this.inbox.accepted }
          : {},
      })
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
    for (const task of tasks) {
      // The TypeScript bridge greets the world when a pack connects.
      if (task.type === "cmd" && task.cmd.startsWith("say §")) {
        results.push({ id: task.id, statusCode: 0, statusMessage: "" });
        continue;
      }
      this.seen.push({ task, at: Date.now() });
      const {
        silent,
        drop,
        dropAfter: later,
        pause: rest,
        ...result
      } = this.world.perform(task);
      if (drop) return this.drop();
      if (!silent) results.push(result);
      pause = Math.max(pause, rest ?? 0);
      dropAfter ??= later;
    }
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

/**
 * Blood keeps no operation receipts and cannot name one, so it words a missing answer differently.
 * Makes both wordings the same, except for the outcome and for how the answer was lost.
 */
export function hideReceipts(ts: JsonObject, blood: JsonObject): JsonObject[] {
  const receipt = String.raw`\. Reconcile receipt: minecraft://operations/[\w-]+`;
  const change = (value: JsonObject, rules: Array<[RegExp, string]>) => {
    let text = JSON.stringify(value);
    for (const [from, to] of rules) text = text.replace(from, to);
    return JSON.parse(text) as JsonObject;
  };
  const time = "The pack did not answer in time";
  return [
    change(ts, [
      [/PackTaskError: /g, ""],
      [
        new RegExp(
          String.raw`Task timed out \(10000ms\); outcome (\w+): \w+${receipt}`,
          "g"
        ),
        "<timeout $1>",
      ],
      [
        new RegExp(String.raw`Pack disconnected: [\w ]+${receipt}`, "g"),
        "<disconnected>",
      ],
      [new RegExp(receipt, "g"), ""],
    ]),
    change(blood, [
      [/PackTaskError: /g, ""],
      [
        new RegExp(`${time}\\. The effect is unknown\\.`, "g"),
        "<timeout unknown>",
      ],
      [
        new RegExp(`${time}\\. It had not started the task\\.`, "g"),
        "<timeout not_started>",
      ],
      [
        /The pack disconnected\. (?:The effect is unknown|It had not started the task)\./g,
        "<disconnected>",
      ],
    ]),
  ];
}

/** What a comparison knows about one call. */
interface Compared {
  envelope?: JsonObject;
  tasks: JsonObject[];
}
const stepsOf = ({ envelope }: Compared): JsonObject[] => {
  const { results } = (envelope?.["data"] ?? {}) as { results?: Json };
  return Array.isArray(results) ? (results as JsonObject[]) : [];
};
/** Whether the last step of a sequence is a spawn whose result became a cancellation. */
const endsHidden = (ts: Compared): boolean => {
  const last = stepsOf(ts).at(-1);
  return (
    last?.["tool"] === "entities" && last["message"] === "Sequence cancelled"
  );
};

/** An accepted difference that the calls of several scripts can show. */
export const hiddenOutcome = {
  reason:
    "A TypeScript bug: when the connection is lost during a free spawn, TypeScript throws away what it knows and reports an exception without an outcome, or a cancelled step. Blood reports the outcome, as both do for `batch`.",
  applies: (ts: Compared): boolean =>
    ts.envelope?.["message"] ===
      "Tool execution exception: World connection changed" || endsHidden(ts),
  settle: (ts: Compared, blood: Compared): void => {
    let told = blood.envelope!;
    if (endsHidden(ts)) {
      const [theirs, ours] = [stepsOf(ts), stepsOf(blood)];
      told = ours.at(-1)!;
      assert.equal(ours.length, theirs.length);
      assert.deepEqual(ours.slice(0, -1), theirs.slice(0, -1));
      assert.equal(
        (blood.envelope!["data"] as JsonObject)["cancelled"],
        true,
        "Blood did not notice the lost connection"
      );
      assert.match(told["outcome"] as string, /^(?:unknown|not_started)$/);
    } else {
      assert.deepEqual(ts.envelope, {
        success: false,
        message: "Tool execution exception: World connection changed",
        code: "TOOL_EXCEPTION",
        retryable: false,
      });
      // Only without a request about its job is it certain that nothing was summoned.
      const asked = blood.tasks.some((task) => task["type"] === "jobOp");
      assert.equal(told["outcome"], asked ? "unknown" : "not_started");
    }
    assert.equal(told["success"], false);
    assert.equal(told["retryable"], false);
    ts.envelope = structuredClone(blood.envelope!);
  },
};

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
