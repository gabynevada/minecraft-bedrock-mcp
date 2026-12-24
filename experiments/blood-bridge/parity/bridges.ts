/** Two bridges side by side, each with its own simulated pack and world, for the
 * scripts that send both the same calls. */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { FakePack } from "../../../tests/helpers/fake-pack.js";
import { FakeWorld, makePlayer } from "../../../tests/helpers/fake-world.js";
import { startHarness } from "../../../tests/helpers/harness.js";
import { hideReceipts, keptResult } from "./delivery.js";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** What the pack answers instead of its usual reply, given how many tasks of the
 * same type came before in this call. "silence" never answers, and "restart"
 * drops the connection while the caller waits. `restartAfter` drops it that
 * many milliseconds after the answer. */
export type Reply = Partial<TaskResult> & { restartAfter?: number };
export type Script = (
  task: Task,
  nth: number
) => Reply | "silence" | "restart" | undefined;

export interface Result {
  /** Set when the arguments were refused. */
  invalid?: true;
  envelope?: JsonObject;
  /** What the reply held of a result that was kept, without its address. */
  short?: JsonObject;
  tasks: JsonObject[];
  /** Every block of the world, in the order in which it was first written. */
  world: string[];
}

// ── Bridges and worlds ─────────────────────────────────────────────────────

export class ScriptedWorld extends FakeWorld {
  script: Script | undefined;
  restart: () => void = () => {};
  private readonly counts = new Map<string, number>();

  /** Starts a call, in an empty world unless the last one should stay. */
  begin(script: Script | undefined, keep = false): void {
    this.script = script;
    this.counts.clear();
    if (!keep) this.stored.clear();
  }
  private get stored(): Map<string, { block: string; states: unknown }> {
    return (this as unknown as { blocks: Map<string, never> }).blocks;
  }
  contents(): string[] {
    return [...this.stored].map(
      ([at, { block, states }]) => `${at} ${block} ${JSON.stringify(states)}`
    );
  }
  override executeTask(task: Task): TaskResult {
    const nth = this.counts.get(task.type) ?? 0;
    this.counts.set(task.type, nth + 1);
    const reply = this.script?.(task, nth);
    if (!reply) return super.executeTask(task);
    if (reply === "restart") this.restart();
    // A reply for an unknown task is ignored, so the caller waits until it gives up.
    if (typeof reply === "string")
      return { id: "nobody", statusCode: 0, statusMessage: "" };
    const { restartAfter, ...result } = reply;
    if (restartAfter) setTimeout(() => this.restart(), restartAfter);
    return { id: task.id, statusCode: 0, statusMessage: "", ...result };
  }
}

export interface Side {
  name: string;
  /** Where the pack and where MCP clients connect. */
  packUrl: string;
  url: string;
  token: string;
  pack: FakePack;
  world: ScriptedWorld;
}

const CURRENT = {
  biomes: true,
  blockWriteModes: true,
  regionReadiness: true,
  bulkBlockWrites: true,
  smallWriteBatches: true,
  guardedWrites: true,
  regionReads: true,
  regionRanges: true,
  uniformRegions: true,
};
export type Capabilities = Partial<
  Record<keyof typeof CURRENT | "materialDefaults" | "sparseRegions", boolean>
>;

/** Registers as a pack with other capabilities than FakePack has. */
async function say(baseUrl: string, change: Capabilities): Promise<void> {
  const player = { name: "Gaby", uniqueId: "uid-Gaby", isLocalPlayer: true };
  const response = await fetch(`${baseUrl}/api/hello`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      packVersion: "1.0.0",
      worldName: "FakeWorld",
      localPlayer: player,
      players: [player],
      capabilities: { ...CURRENT, ...change },
    }),
  });
  assert.equal(response.status, 200);
}

async function connect(
  name: string,
  packPort: number,
  mcpPort: number,
  token: string,
  change: Capabilities,
  World: typeof ScriptedWorld
): Promise<Side> {
  const baseUrl = `http://127.0.0.1:${packPort}`;
  const world = new World({ players: [makePlayer("Gaby")] });
  world.restart = () => {
    void fetch(`${baseUrl}/api/disconnect`, { method: "POST", body: "{}" });
  };
  const pack = new FakePack({ baseUrl, world, pollIntervalMs: 3 });
  await pack.start();
  await say(baseUrl, change);
  await pack.drain();
  const url = `http://127.0.0.1:${mcpPort}/mcp`;
  return { name, packUrl: baseUrl, url, token, pack, world };
}

/** Waits until a pack whose connection was dropped is back. */
export async function reconnected(side: Side): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const response = await fetch(`${side.packUrl}/api/status`);
    if (((await response.json()) as JsonObject)["connected"] === true) return;
    await Bun.sleep(5);
  }
  assert.fail(`${side.name}: the pack did not come back`);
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

/** Another process can take a free port before it is used, so try a few times. */
async function withPorts<T>(start: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await start();
    } catch (error) {
      if (tries === 5) throw error;
      await Bun.sleep(50 * tries);
    }
  }
}

async function startBlood(executable: string, token: string) {
  const [packPort, mcpPort] = await freePorts();
  const server = Bun.spawn(
    [executable, `--port=${packPort}`, `--mcp-port=${mcpPort}`],
    {
      env: { ...process.env, MCP_BRIDGE_TOKEN: token },
      stdout: "ignore",
      stderr: "ignore",
    }
  );
  for (let i = 0; ; i++) {
    const ready = await fetch(`http://127.0.0.1:${packPort}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    assert(i < 200 && server.exitCode === null, "Blood did not start");
    if (ready) return { packPort, mcpPort, server };
    await Bun.sleep(25);
  }
}

export async function startPair(
  executable: string,
  change: Capabilities,
  World = ScriptedWorld
) {
  const harness = await withPorts(() => startHarness({ pollIntervalMs: 5 }));
  await harness.pack.stop();
  const ts = await connect(
    "TypeScript",
    harness.packPort,
    harness.mcpPort,
    // startHarness puts its token here.
    process.env["MCP_BRIDGE_TOKEN"]!,
    change,
    World
  );
  const token = "parity-token";
  const { packPort, mcpPort, server } = await withPorts(() =>
    startBlood(executable, token)
  );
  const blood = await connect("Blood", packPort, mcpPort, token, change, World);
  const disconnect = () => Promise.all([ts.pack.stop(), blood.pack.stop()]);
  const stop = async () => {
    await disconnect();
    await harness.stop();
    server.kill("SIGTERM");
    assert.equal(await server.exited, 0, "Blood did not shut down cleanly");
  };
  return { ts, blood, disconnect, stop };
}
export type Pair = Awaited<ReturnType<typeof startPair>>;

// ── Calls ──────────────────────────────────────────────────────────────────

export async function rpc(
  side: Side,
  method: string,
  params: string
): Promise<Json> {
  const name = /^"(?:name|uri)":"([^"]*)",/.exec(params)?.[1];
  const response = await fetch(side.url, {
    method: "POST",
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
  assert.equal(response.status, 200, `${side.name}: ${text}`);
  const line = text.trimStart().startsWith("{")
    ? text
    : text
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:") && l.length > 6)!
        .slice(5);
  const reply = JSON.parse(line) as { result?: Json };
  assert(reply.result, `${side.name}: ${line}`);
  return reply.result;
}

/** Joins the pages of a result that a bridge kept as a resource. */
export async function readRetained(
  side: Side,
  index: string
): Promise<JsonObject> {
  const read = async (uri: string) => {
    const result = (await rpc(side, "resources/read", `"uri":"${uri}",`)) as {
      contents: Array<{ text: string }>;
    };
    return JSON.parse(result.contents[0]!.text) as JsonObject;
  };
  let text = "";
  let next: Json = (await read(index))["first"]!;
  while (typeof next === "string") {
    const page = await read(next);
    text += page["chunk"] as string;
    next = page["next"]!;
  }
  return JSON.parse(text) as JsonObject;
}

export async function call(
  side: Side,
  tool: string,
  given: JsonObject | string,
  script?: Script,
  keepWorld = false
): Promise<Result> {
  side.pack.clearLog();
  side.world.begin(script, keepWorld);
  const args = typeof given === "string" ? given : JSON.stringify(given);
  const result = (await rpc(
    side,
    "tools/call",
    `"name":"${tool}","arguments":${args},`
  )) as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ text: string }>;
  };
  const names: string[] = [];
  const tasks = side.pack.tasksSeen
    .map((task) => structuredClone(task) as unknown as JsonObject)
    // The TypeScript bridge greets a pack that comes back.
    .filter(({ cmd }) => typeof cmd !== "string" || !cmd.startsWith("say §"));
  const ids = tasks.map((task) => task["id"] as string);
  for (const task of tasks) {
    delete task["id"];
    if (typeof task["cmd"] !== "string") continue;
    // The names of ticking areas differ, but each must be removed again.
    task["cmd"] = task["cmd"].replace(
      /\b(mcp[lr]d)_[a-z0-9]+_[a-z0-9]+$/,
      (name, kind) => {
        if (!names.includes(name)) names.push(name);
        return `AREA_${kind}_${names.indexOf(name)}`;
      }
    );
  }
  const world = side.world.contents();
  const envelope = result.structuredContent;
  if (!envelope) {
    assert.equal(result.isError, true, `${side.name} gave no result object`);
    assert(
      result.content[0]!.text.startsWith(
        `Input validation error: Invalid arguments for tool ${tool}: `
      ),
      result.content[0]!.text
    );
    return { invalid: true, tasks, world };
  }
  assert.deepEqual(JSON.parse(result.content[0]!.text), envelope);
  assert.equal(result.isError, envelope["success"] !== true);
  const kept = keptResult(envelope);
  if (!kept) return { envelope: hideReceipts(envelope, ids), tasks, world };
  const whole = await readRetained(side, kept.uri);
  return {
    envelope: hideReceipts(whole, ids),
    short: hideReceipts(kept.short, ids),
    tasks,
    world,
  };
}

/** Replaces references with what they point to. */
export function plainSchema(node: Json, defs: JsonObject): Json {
  if (Array.isArray(node)) return node.map((item) => plainSchema(item, defs));
  if (!node || typeof node !== "object") return node;
  const { $ref, $defs: _defs, ...own } = node;
  const target =
    typeof $ref === "string"
      ? defs[$ref.slice($ref.lastIndexOf("/") + 1)]!
      : undefined;
  return {
    ...(target ? (plainSchema(target, defs) as JsonObject) : {}),
    ...Object.fromEntries(
      Object.entries(own).map(([key, value]) => [key, plainSchema(value, defs)])
    ),
  };
}
