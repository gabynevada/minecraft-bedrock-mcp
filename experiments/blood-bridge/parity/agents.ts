/**
 * Compares managed players with the TypeScript bridge, without Minecraft: the tools `agent`, `observe`
 * and `jobs` for every role, the selectors of `look`, `player` and `sequence`, access, controllers and
 * their leases, and who can read which resource.
 *
 *     blood build -o bridge && bun parity/agents.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * The same calls go to both bridges, each with its own simulated pack and world (agent-world.ts). The
 * tasks, the text of every action, their order and timing, and the results must be equal. The parts
 * are independent and run side by side without `--part`: `access`, `actions`, `control`, `views`,
 * `jobs`, `lost`, `lists`, `policies` and `random`. `policies` asks both what a restricted caller or
 * the holder of one player's token may do, without a bridge, and needs `blood` in the PATH.
 *
 * Every accepted difference is in KNOWN with its reason. One that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MinecraftPackMCPServer } from "../../../src/server-pack.js";
import type { Task } from "../../../src/transport/pack-bridge.js";
import { AgentPack, AgentWorld } from "./agent-world.js";
import { difference, hideReceipts, keptResult } from "./delivery.js";
import { decodePng, option, withDriver } from "./harness.js";
import {
  defensiveMobs,
  gameplayPolicyError,
  playerPolicyError,
  playerRecipes,
  type AgentInput,
  type AgentTask,
} from "../../../src/agent/protocol.js";
import {
  random,
  type Json,
  type JsonObject,
  type Reply,
  type Script,
  type Setup,
} from "./two-bridges.js";

const PARTS = [
  "access",
  "actions",
  "control",
  "views",
  "jobs",
  "lost",
  "lists",
  "policies",
  "random",
] as const;
type Part = (typeof PARTS)[number];

const KNOWN: Record<string, { parts: readonly Part[]; reason: string }> = {
  goalTools: {
    parts: ["lists"],
    reason:
      "Blood lacks agent_goal and embodied_agent, and the text minecraft://help/agent-goal. Nobody can see or call them.",
  },
  playerTools: {
    parts: ["lists"],
    reason:
      "Blood lacks the 21 tools of player-mode.ts, so a player token can connect and read its kept results, but do nothing.",
  },
  stepWording: {
    parts: ["views", "random"],
    reason:
      "TypeScript shows zod's list of problems with a step, Blood one sentence. Both must name the same tool, and nothing may have run.",
  },
};
const seenKnown = new Map<string, number>();
const note = (name: keyof typeof KNOWN) =>
  void seenKnown.set(name as string, (seenKnown.get(name as string) ?? 0) + 1);

/** Differences outside single results. */
const OTHER_DIFFERENCES = [
  "The names of controllers, tasks and request IDs are random. The script checks that each is used throughout.",
  "Renewals of leases come from a timer. The script compares which leases are renewed and how often, not between which calls.",
  "Messages about refused arguments differ in wording. Both bridges must refuse the same ones and send nothing.",
];

let failures = 0;
let checks = 0;
const kinds = { success: 0, failure: 0, invalid: 0, refused: 0 };
let tasksCompared = 0;
function fail(text: string): void {
  failures++;
  process.stderr.write(`\nMISMATCH ${text}\n`);
}
function same(what: string, ts: unknown, blood: unknown): boolean {
  checks++;
  if (isDeepStrictEqual(ts, blood)) return true;
  fail(`${what}${difference(ts, blood)}`);
  return false;
}

// ── Bridges ────────────────────────────────────────────────────────────────

/** Callers: an endpoint and a token, and maybe a controller and a profile of their own. */
interface Who {
  path: string;
  token: string;
  controller?: string;
  profile?: string;
}
const ADMIN: Who = { path: "/mcp", token: "parity-admin" };
const TEAM: Who = { path: "/mcp/agent", token: "parity-team" };
const OTHER: Who = { path: "/mcp/agent", token: "parity-other" };
const PLAYER: Who = { path: "/mcp/player", token: "parity-player" };
const as = (who: Who, controller: string): Who => ({ ...who, controller });

const ENV: Record<string, string> = {
  MCP_AGENT_MODE: "manual",
  MCP_AGENT_SPAWN: '{"x":1.50,"y":64,"z":-2}',
  MCP_AGENT_PROFILES:
    '{"builder":{"spawn":{"x":5,"y":70,"z":5},"gamemode":"creative"},"idle":{"mode":"off","spawn":{"x":0,"y":0,"z":0}}}',
  MCP_AGENT_CREDENTIALS:
    '{"team":{"token":"parity-team","max_agents":3,"spawn":{"x":9,"y":65,"z":9}},"other":{"token":"parity-other"}}',
  MCP_PLAYER_CREDENTIALS: '{"agent_fake1_a":{"token":"parity-player"}}',
};

interface Side {
  name: "TypeScript" | "Blood";
  packPort: number;
  port: number;
  pack: AgentPack;
  /** The names of random IDs, in the order in which they came. */
  ids: Map<string, string>;
  start(): Promise<void>;
  /** Ends the bridge as a signal would. */
  stop(): Promise<void>;
}

async function freePorts(count: number): Promise<number[]> {
  // Hold all probes open together so the ports differ.
  const probes = Array.from({ length: count }, () => createServer());
  const ports = await Promise.all(
    probes.map(
      (probe) =>
        new Promise<number>((done, reject) => {
          probe.once("error", reject);
          probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            assert(address && typeof address === "object");
            done(address.port);
          });
        })
    )
  );
  await Promise.all(probes.map((p) => new Promise((done) => p.close(done))));
  return ports;
}

const servers = new Set<Bun.Subprocess>();
process.on("exit", () => {
  for (const server of servers) server.kill("SIGKILL");
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(1));

async function ready(port: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    if (up) return;
    await Bun.sleep(25);
  }
  throw new Error("a bridge did not start");
}

interface PairSetup extends Setup {
  generation?: string;
}
interface Pair {
  ts: Side;
  blood: Side;
  setup: PairSetup;
  stop(): Promise<void>;
}

async function startPair(
  executable: string,
  setup: PairSetup = {}
): Promise<Pair> {
  const ports = await freePorts(4);
  const env = { ...ENV, MCP_ALLOWED_HOSTS: "", ...setup.env };
  const side = (
    name: Side["name"],
    packPort: number,
    port: number,
    run: () => Promise<() => Promise<void>>
  ): Side => {
    let end: (() => Promise<void>) | undefined;
    return {
      name,
      packPort,
      port,
      pack: undefined as unknown as AgentPack,
      ids: new Map(),
      start: async () => {
        end = await run();
        await ready(packPort);
      },
      stop: async () => {
        await end?.();
      },
    };
  };
  const ts = side("TypeScript", ports[0]!, ports[1]!, async () => {
    // The bridge in this process reads its settings when it is made.
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    const server = new MinecraftPackMCPServer();
    // As main() does it.
    const list = (name: string) =>
      process.env[name]
        ?.split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    const hosts = list("MCP_ALLOWED_HOSTS");
    await server.start(
      ports[0]!,
      ports[1]!,
      ADMIN.token,
      undefined,
      hosts?.length ? hosts : undefined
    );
    return () => server.stopForTest();
  });
  const blood = side("Blood", ports[2]!, ports[3]!, async () => {
    const child = Bun.spawn(
      [executable, `--port=${ports[2]}`, `--mcp-port=${ports[3]}`],
      {
        env: { ...process.env, ...env, MCP_BRIDGE_TOKEN: ADMIN.token },
        stdout: "ignore",
        stderr: "ignore",
      }
    );
    servers.add(child);
    return async () => {
      child.kill("SIGTERM");
      assert.equal(await child.exited, 0, "Blood did not shut down cleanly");
      servers.delete(child);
    };
  });
  for (const s of [ts, blood]) {
    await s.start();
    const world = new AgentWorld(setup.generation ?? "parity-world");
    // What a request finds then does not depend on time.
    world.promptJobs = true;
    const url = `http://127.0.0.1:${s.packPort}`;
    s.pack = new AgentPack(url, world, setup);
  }
  await Promise.all([ts.pack.settle(), blood.pack.settle()]);
  const stop = async () => {
    for (const s of [ts, blood]) {
      await s.stop();
      await s.pack.stop();
    }
  };
  return { ts, blood, setup, stop };
}

const both = <T>({ ts, blood }: Pair, work: (side: Side) => Promise<T>) =>
  Promise.all([work(ts), work(blood)]);

// ── Requests ───────────────────────────────────────────────────────────────

interface Answer {
  status: number;
  headers: Record<string, string | null>;
  body: JsonObject;
}

async function ask(
  side: Side,
  who: Who,
  method: string,
  params: string,
  more: RequestInit & { extra?: Record<string, string> } = {}
): Promise<Answer> {
  const name = /^"(?:name|uri)":"([^"]*)",/.exec(params)?.[1];
  const response = await fetch(`http://127.0.0.1:${side.port}${who.path}`, {
    method: "POST",
    signal: AbortSignal.timeout(50_000),
    body: `{"jsonrpc":"2.0","id":1,"method":"${method}","params":{${params}"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"parity","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}`,
    ...more,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${who.token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
      ...(who.controller ? { "X-MCP-Controller-Id": who.controller } : {}),
      ...(who.profile ? { "X-MCP-Agent-Id": who.profile } : {}),
      ...more.extra,
    },
  });
  const text = await response.text();
  const line = text.trimStart().startsWith("{")
    ? text
    : (text
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:") && l.length > 6)
        ?.slice(5) ?? "{}");
  const headers = Object.fromEntries(
    ["www-authenticate", "allow", "retry-after"].map((h) => [
      h,
      response.headers.get(h),
    ])
  );
  const body = JSON.parse(line) as JsonObject;
  // Each bridge has a name of its own.
  const meta = (body["result"] as JsonObject | undefined)?.["_meta"];
  if (meta) (body["result"] as JsonObject)["_meta"] = Object.keys(meta);
  return { status: response.status, headers, body };
}

const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;

/** Gives every random ID the name of its first appearance on that side. */
function named<T>(side: Side, value: T): T {
  if (value === undefined) return value;
  const text = JSON.stringify(value).replace(UUID, (id) => {
    if (!side.ids.has(id)) side.ids.set(id, `ID${side.ids.size}`);
    return side.ids.get(id)!;
  });
  return JSON.parse(text) as T;
}

/** Replaces the times that differ, after checking them. */
function settleTimes(value: Json, since: number): Json {
  if (Array.isArray(value)) return value.map((v) => settleTimes(v, since));
  if (typeof value !== "object" || !value) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (typeof v !== "number") return [key, settleTimes(v, since)];
      const now = Date.now();
      if (
        ["server_time", "timestamp", "started_at", "completed_at"].includes(key)
      ) {
        assert(v >= since - 2 && v <= now + 2, `odd ${key}`);
        return [key, "NOW"];
      }
      if (key === "expires") {
        assert(v >= since + 8990 && v <= now + 9002, "odd expiry");
        return [key, "LATER"];
      }
      if (["elapsed_ms", "durationMs"].includes(key)) {
        assert(Number.isInteger(v) && v >= 0 && v <= 60_000, `odd ${key}`);
        return [key, "TIME"];
      }
      return [key, v];
    })
  );
}

interface Case {
  who: Who;
  tool: string;
  args: JsonObject | string;
  /** What TypeScript makes of it. `same` only requires that both bridges agree. */
  expect: "success" | "failure" | "invalid" | "refused" | "same";
  /** What a failure's message holds. */
  says?: string;
  /** How many tasks TypeScript sends, without renewals. */
  sends?: number;
  script?: Script;
  /** Happens to each side just before the call, or so many milliseconds into it. */
  before?: (side: Side) => unknown;
  during?: [number, (side: Side) => unknown];
  /** Hangs up so many milliseconds into the call. */
  hangUp?: number;
  /** The number of looks at a running action is a matter of luck. */
  manyLooks?: true;
}

interface Result {
  kind: "success" | "failure" | "invalid" | "refused" | "gone";
  status?: number;
  error?: Json;
  envelope?: JsonObject;
  short?: JsonObject;
  images: string[];
  tasks: JsonObject[];
  times: number[];
  elapsed: number;
}

const isRenewal = (task: Task) =>
  task.type === "agentOp" && task.op === "lease";
const isLook = (task: JsonObject) =>
  /"action":"status"/.test(JSON.stringify(task["text"] ?? "")) ||
  (task["input"] as JsonObject | undefined)?.["action"] === "status";

async function readKept(side: Side, who: Who, index: string) {
  const read = async (uri: string) => {
    const { body } = await ask(side, who, "resources/read", `"uri":"${uri}",`);
    const { contents } = body["result"] as unknown as {
      contents: Array<{ text?: string; blob?: string }>;
    };
    return contents[0]!;
  };
  const about = JSON.parse((await read(index)).text!) as {
    first: string;
    imageCount: number;
  };
  let text = "";
  for (let next: string | null = about.first; next;) {
    const page = JSON.parse((await read(next)).text!) as {
      chunk: string;
      next: string | null;
    };
    text += page.chunk;
    next = page.next;
  }
  return JSON.parse(text) as JsonObject;
}

async function call(side: Side, c: Case): Promise<Result> {
  const { pack } = side;
  pack.seen.length = 0;
  pack.world.begin(c.script);
  await c.before?.(side);
  const started = Date.now();
  const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
  const during = c.during
    ? Bun.sleep(c.during[0]).then(() => c.during![1](side))
    : undefined;
  const answer = await ask(
    side,
    c.who,
    "tools/call",
    `"name":"${c.tool}","arguments":${args},`,
    c.hangUp === undefined ? {} : { signal: AbortSignal.timeout(c.hangUp) }
  ).catch((error: unknown) => {
    if (c.hangUp === undefined) throw error;
    return undefined;
  });
  const elapsed = Date.now() - started;
  await during;
  if (!answer) await Bun.sleep(80);
  await pack.settle();
  const seen = pack.seen.splice(0).filter(({ task }) => !isRenewal(task));
  pack.world.begin(undefined);
  const tasks = seen.map(({ task }) => {
    const { id: _id, ...plain } = structuredClone(
      task
    ) as unknown as JsonObject;
    const actor = plain["actor"] as JsonObject | undefined;
    if (actor) assert.match(actor["id"] as string, UUID);
    delete actor?.["id"];
    // The pack compares the text of an action, so its members must come in the same order.
    const text = JSON.stringify(plain["input"] ?? null);
    return named(side, settleTimes({ ...plain, text }, started) as JsonObject);
  });
  const base = {
    tasks,
    times: seen.map(({ at }) => at - started),
    elapsed,
    images: [] as string[],
  };
  if (!answer) return { ...base, kind: "gone" };
  if (answer.status !== 200 || answer.body["error"])
    return {
      ...base,
      kind: "refused",
      status: answer.status,
      error: named(side, answer.body),
    };
  const reply = answer.body["result"] as unknown as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ type: string; text?: string; data?: string }>;
  };
  const envelope = reply.structuredContent;
  if (!envelope) {
    assert.equal(reply.isError, true, `${side.name} gave no result object`);
    const start = `Input validation error: Invalid arguments for tool ${c.tool}: `;
    assert(reply.content[0]!.text!.startsWith(start), reply.content[0]!.text);
    return { ...base, kind: "invalid" };
  }
  assert.deepEqual(JSON.parse(reply.content[0]!.text!), envelope);
  assert.equal(reply.isError, envelope["success"] !== true);
  const taskIds = seen.map(({ task }) => task.id);
  const settled = (value: JsonObject) =>
    named(
      side,
      settleTimes(hideReceipts(value, taskIds), started)
    ) as JsonObject;
  const kept = keptResult(envelope);
  const whole = kept ? await readKept(side, c.who, kept.uri) : envelope;
  return {
    ...base,
    kind: whole["success"] === true ? "success" : "failure",
    envelope: settled(whole),
    ...(kept ? { short: settled(kept.short) } : {}),
    images: reply.content
      .filter(({ type }) => type === "image")
      .map(({ data }) => data!),
  };
}

/** The most that the same moment may differ between the bridges, in milliseconds. */
const LEEWAY = 350;
const TASK_LEEWAY = 10;

function dropLooks(r: Result): void {
  const kept = r.tasks.flatMap((task, i) => (isLook(task) ? [] : [i]));
  r.times = kept.map((i) => r.times[i]!);
  r.tasks = kept.map((i) => r.tasks[i]!);
}

function assertSame(ts: Result, blood: Result, c: Case): void {
  const message = (ts.envelope?.["message"] ?? "") as string;
  const step = /^Invalid \S+ step: (?=\[)/.exec(message);
  if (step) {
    const other = blood.envelope!["message"] as string;
    assert(other.startsWith(step[0]), other);
    ts.envelope!["message"] = blood.envelope!["message"] = step[0];
    delete ts.short;
    assert.deepEqual([ts.tasks, blood.tasks], [[], []], "a task ran");
    note("stepWording");
  }
  if (c.manyLooks) for (const r of [ts, blood]) dropLooks(r);
  assert.equal(blood.kind, ts.kind, "kind");
  for (const part of ["tasks", "envelope", "short"] as const)
    assert(
      isDeepStrictEqual(ts[part], blood[part]),
      `${part}${difference(stable((ts[part] ?? null) as Json), stable((blood[part] ?? null) as Json))}${leaves(ts[part], blood[part])}`
    );
  assert.deepEqual([blood.status, blood.error], [ts.status, ts.error]);
  assert.equal(blood.images.length, ts.images.length, "pictures");
  for (const [i, image] of blood.images.entries()) {
    const [a, b] = [ts.images[i]!, image].map((data) =>
      decodePng(Buffer.from(data, "base64"))
    );
    assert(isDeepStrictEqual(a, b), `picture ${i} differs`);
  }
  for (const [i, time] of blood.times.entries())
    assert(
      Math.abs(time - ts.times[i]!) < LEEWAY + i * TASK_LEEWAY,
      `task ${i} came after ${time} ms, not ${ts.times[i]} ms`
    );
  assert(
    Math.abs(blood.elapsed - ts.elapsed) <
      LEEWAY + ts.tasks.length * TASK_LEEWAY,
    `took ${blood.elapsed} ms, not ${ts.elapsed} ms`
  );
}

/** Every value that differs, because the first one seldom says why. */
function leaves(ts: unknown, blood: unknown, path = ""): string {
  if (isDeepStrictEqual(ts, blood)) return "";
  if (ts && blood && typeof ts === "object" && typeof blood === "object") {
    const [a, b] = [ts as JsonObject, blood as JsonObject];
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .map((key) => leaves(a[key], b[key], `${path}/${key}`))
      .join("");
  }
  const [a, b] = [ts, blood].map((v) =>
    (JSON.stringify(v) ?? "-").slice(0, 200)
  );
  return `\n    ${path}: ${a} became ${b}`;
}

/** Compares cases one after the other. Later ones depend on what earlier ones did. */
async function compare(pair: Pair, group: string, cases: Case[]) {
  let matched = 0;
  for (const c of cases) {
    const text = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
    const label = `${group}: ${c.who.path} ${c.who.controller ?? ""} ${c.tool} ${text.slice(0, 300)}`;
    try {
      const [a, b] = await both(pair, (side) => call(side, c));
      const shown = () => `TypeScript: ${JSON.stringify(a).slice(0, 700)}`;
      if (c.expect !== "same" && c.hangUp === undefined)
        assert.equal(a.kind, c.expect, shown());
      if (c.says)
        assert(JSON.stringify(a.envelope ?? a.error).includes(c.says), shown());
      if (c.sends !== undefined) assert.equal(a.tasks.length, c.sends, shown());
      if (a.kind !== "gone") kinds[a.kind]++;
      tasksCompared += a.tasks.length;
      checks++;
      assertSame(a, b, c);
      matched++;
    } catch (error) {
      fail(`${label}\n${String((error as Error).message).slice(0, 2500)}`);
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

// ── Writing cases ──────────────────────────────────────────────────────────

const agent = (
  who: Who,
  args: JsonObject,
  expect: Case["expect"] = "success",
  more: Partial<Case> = {}
): Case => ({ who, tool: "agent", args, expect, ...more });
const no = (who: Who, args: JsonObject, says: string, more?: Partial<Case>) =>
  agent(who, args, "failure", { says, ...more });
const create = (who: Who, name: string, more: JsonObject = {}): Case =>
  agent(who, { action: "create", name, ...more });
const tool = (
  name: string,
  who: Who,
  args: JsonObject,
  expect: Case["expect"] = "success",
  more: Partial<Case> = {}
): Case => ({ who, tool: name, args, expect, ...more });
const step = (name: string, args: JsonObject, more: JsonObject = {}) => ({
  tool: name,
  arguments: args,
  ...more,
});
const seq = (...steps: Json[]): JsonObject => ({ steps });

const at = { x: 1, y: 64, z: -3 };
const guard = (agent_id: string, more: JsonObject = {}): JsonObject => ({
  generation: "parity-world",
  agent_id,
  tick: 5,
  max_age_ticks: 20,
  ...more,
});

/** Every physical action once, written in an order that is not the schema's. */
const physical: JsonObject[] = [
  {
    position: { z: 3.5, y: 6.4e1, x: -0 },
    action: "navigate",
    speed: 0.5,
    tolerance: 1,
    timeout_ms: 5000,
  },
  { duration_ms: 120, forward: 1, action: "move" },
  { duration_ms: 120, strafe: -0.5, speed: 0.1, forward: -1, action: "move" },
  { position: { x: 1.5, y: 64, z: 2 }, action: "turn" },
  { entity_id: "-1", action: "turn" },
  { pitch: -20.25, yaw: 90, action: "turn" },
  { yaw: -180, action: "turn" },
  { action: "jump" },
  { hotbar_slot: 8, slot: 35, action: "equip" },
  { slot: 0, action: "equip" },
  { position: at, action: "mine", timeout_ms: 100 },
  { position: { ...at, y: 0 }, action: "mine" },
  { face: "Up", position: at, slot: 8, action: "place" },
  { face: "East", position: at, action: "place" },
  { action: "interact" },
  { face: "North", position: at, action: "interact" },
  { face: "Down", entity_id: "-1", action: "interact" },
  { action: "attack" },
  { entity_id: "-12 é😀", action: "attack" },
  { duration_ms: 90, action: "use" },
  { duration_ms: 90, item_use: "consume", action: "use" },
  { duration_ms: 1200, item_use: "bow", entity_id: "-1", action: "use" },
  { action: "respawn" },
];

const oddInputs: JsonObject[] = [
  {},
  { action: "nope" },
  { action: null },
  { action: "behavior", agent: "Ann" },
  { action: "wait", agent: "Ann", duration_ms: 100 },
  { action: "chat", agent: "Ann", message: "hi" },
  { action: "list", agent: "Ann" },
  { action: "release", agent: "Ann" },
  { action: "list", request_id: "a" },
  { action: "status" },
  { action: "status", agent: "Ann", agent_id: "x" },
  { action: "status", agent: "Ann", agent_id: null },
  { action: "status", agent: "" },
  { action: "status", agent: "A n" },
  { action: "status", agent: "x".repeat(33) },
  { action: "status", agent_id: "" },
  { action: "status", agent_id: "x".repeat(81) },
  { action: "status", agent: "Ann", request_id: "a" },
  { action: "status", agent: "Ann", action_id: "" },
  { action: "inventory", agent: "Ann", wait_ms: 1 },
  { action: "create" },
  { action: "create", name: "é" },
  { action: "create", name: "B", agent: "Ann" },
  { action: "create", name: "B", spawn: { x: 1, y: 2 } },
  { action: "create", name: "B", gamemode: "creative" },
  { action: "create", name: "B", access: { role: "admin" } },
  { action: "create", name: "B", appearance: { arm_size: "slim" } },
  { action: "create", name: "B", appearance: { skin_color: { red: 1 } } },
  {
    action: "create",
    name: "B",
    appearance: { skin_color: { red: 2, green: 0, blue: 0 } },
  },
  { action: "create", name: "B", request_id: "" },
  { action: "create", name: "B", request_id: "x".repeat(129) },
  { action: "create", name: "B", wait_ms: 31001 },
  { action: "create", name: "B", wait_ms: 0.5 },
  { action: "rename", agent: "Ann" },
  { action: "appearance", agent: "Ann" },
  { action: "navigate", agent: "Ann" },
  { action: "navigate", agent: "Ann", position: { x: 1, y: 2, z: "3" } },
  { action: "navigate", agent: "Ann", position: at, speed: 0 },
  { action: "navigate", agent: "Ann", position: at, timeout_ms: 99 },
  { action: "move", agent: "Ann", forward: 2, duration_ms: 100 },
  { action: "move", agent: "Ann", forward: 1 },
  { action: "move", agent: "Ann", forward: 1, duration_ms: 49 },
  { action: "move", agent: "Ann", forward: 1, duration_ms: 100, gait: "walk" },
  { action: "turn", agent: "Ann" },
  { action: "turn", agent: "Ann", yaw: 181 },
  { action: "turn", agent: "Ann", pitch: 5 },
  { action: "turn", agent: "Ann", yaw: 1, position: at },
  { action: "turn", agent: "Ann", entity_id: "", yaw: 1 },
  { action: "turn", agent: "Ann", entity_id: "a", position: at },
  { action: "equip", agent: "Ann", slot: 36 },
  { action: "equip", agent: "Ann", slot: 1, hotbar_slot: 9 },
  { action: "mine", agent: "Ann", position: { x: 1.5, y: 2, z: 3 } },
  { action: "place", agent: "Ann", position: at },
  { action: "place", agent: "Ann", position: at, face: "up" },
  { action: "place", agent: "Ann", position: at, face: "Up", slot: 9 },
  { action: "interact", agent: "Ann", position: at, entity_id: "a" },
  { action: "use", agent: "Ann" },
  { action: "use", agent: "Ann", duration_ms: 1200, item_use: "bow" },
  {
    action: "use",
    agent: "Ann",
    duration_ms: 100,
    item_use: "bow",
    entity_id: "a",
  },
  { action: "use", agent: "Ann", duration_ms: 100, entity_id: "a" },
  { action: "respawn", agent: "Ann", guard: guard("x") },
  { action: "stop", agent: "Ann", guard: guard("x") },
  { action: "batch", agent: "Ann" },
  { action: "batch", agent: "Ann", steps: [] },
  {
    action: "batch",
    agent: "Ann",
    steps: Array.from({ length: 65 }, () => ({ action: "jump" })),
  },
  ...[
    { action: "batch", steps: [{ action: "jump" }] },
    { action: "stop" },
    { action: "create", name: "C" },
    { action: "jump", agent: "Bob" },
    { action: "jump", request_id: "a" },
    { action: "execute_command", command: "say hi" },
    { action: "rename" },
    1,
  ].map((bad) => ({
    action: "batch",
    agent: "Ann",
    steps: [{ action: "jump" }, bad as Json],
  })),
  ...(
    [
      {},
      { tick: -1 },
      { tick: 0.5 },
      { max_age_ticks: 41 },
      { generation: "" },
      {
        blocks: Array.from({ length: 5 }, () => ({ position: at, block: "a" })),
      },
      { blocks: [{ position: at }] },
      { blocks: [{ position: at, block: "a", states: { a: null } }] },
      { item: { slot: 1 } },
      { item: { slot: 1, fingerprint: "" } },
      { defense: { registration: "a" } },
      { safe_move: 1 },
      { hunt: { registration: "a", quarry_id: "b" } },
    ] as JsonObject[]
  ).map((more, i) => ({
    action: "jump",
    agent: "Ann",
    guard: i ? guard("x", more) : {},
  })),
];

// ── Actions ────────────────────────────────────────────────────────────────

const actionCases = (who: Who, name: string): Case[] => {
  const me = { agent: name };
  const admin = who.path === "/mcp";
  return [
    agent(who, { action: "list" }),
    no(who, { action: "status", ...me }, "AGENT_NOT_FOUND", { sends: 1 }),
    create(who, name, {
      request_id: `make-${name}`,
      appearance: {
        skin_color: { blue: 1, green: 0.5, red: 0 },
        arm_size: "Wide",
      },
    }),
    // The same request again, and another one under its name.
    create(who, name, {
      appearance: {
        arm_size: "Wide",
        skin_color: { red: 0, green: 0.5, blue: 1.0 },
      },
      wait_ms: 0,
      request_id: `make-${name}`,
    }),
    no(
      who,
      { action: "create", name: "Z", request_id: `make-${name}` },
      "REQUEST_ID_CONFLICT"
    ),
    no(who, { action: "create", name: name.toUpperCase() }, "NAME_IN_USE"),
    ...physical.map((input) => agent(who, { ...input, ...me }, "same")),
    ...physical
      .slice(0, 8)
      .map((input, i) =>
        agent(
          who,
          { request_id: `again-${name}-${i}`, ...input, ...me },
          "same"
        )
      ),
    // Retries of a finished action, with its members in another order and with another meaning.
    agent(who, { ...me, action: "jump", request_id: "r1" }),
    agent(who, { request_id: "r1", action: "jump", wait_ms: 5, ...me }),
    no(
      who,
      { ...me, action: "turn", yaw: 1, request_id: "r1" },
      "REQUEST_ID_CONFLICT"
    ),
    agent(who, { ...me, action: "status", action_id: "r1" }),
    no(who, { ...me, action: "status", action_id: "never" }, "ACTION_EXPIRED"),
    // Waits that end before the action, with it, and never begin.
    ...[0, 1, 100, 600].flatMap((wait_ms, i) => [
      agent(who, {
        ...me,
        action: "move",
        forward: 1,
        duration_ms: 300,
        wait_ms,
        request_id: `w${i}`,
      }),
      agent(who, { ...me, action: "status" }),
      agent(who, { ...me, action: "status", action_id: `w${i}` }),
      agent(who, { ...me, action: "stop" }),
    ]),
    // Longer than the time after which a bridge asks again anyway.
    agent(who, {
      ...me,
      action: "move",
      forward: 0,
      duration_ms: 1400,
      wait_ms: 3000,
    }),
    // Queued behind another action, and stopped.
    agent(who, {
      ...me,
      action: "move",
      forward: 1,
      duration_ms: 500,
      wait_ms: 0,
      request_id: "q1",
    }),
    agent(who, { ...me, action: "turn", yaw: 5, wait_ms: 0, request_id: "q2" }),
    agent(who, {
      ...me,
      action: "turn",
      yaw: 6,
      wait_ms: 2000,
      request_id: "q3",
    }),
    agent(who, {
      ...me,
      action: "move",
      forward: 1,
      duration_ms: 900,
      wait_ms: 0,
      request_id: "q4",
    }),
    agent(who, { ...me, action: "jump", wait_ms: 0, request_id: "q5" }),
    no(
      who,
      { ...me, action: "jump", guard: guard("agent_fake1_a") },
      "CONTROL_BUSY"
    ),
    agent(who, { ...me, action: "stop" }),
    no(who, { ...me, action: "status", action_id: "q5" }, "STOPPED"),
    // Batches that end, fail and rename.
    agent(who, {
      ...me,
      action: "batch",
      wait_ms: 3000,
      steps: [
        { yaw: 5, action: "turn" },
        { duration_ms: 60, action: "move", forward: 1 },
        { action: "appearance", appearance: {} },
        { name: `${name}2`, action: "rename", wait_ms: 5 },
        { action: "rename", name },
      ],
    }),
    no(
      who,
      {
        ...me,
        action: "batch",
        wait_ms: 3000,
        steps: [{ action: "jump" }, { action: "attack" }, { action: "jump" }],
      },
      "NO_TARGET"
    ),
    agent(
      who,
      {
        ...me,
        action: "jump",
        guard: guard("agent_nobody", {
          defense: { event_id: "e", attacker_id: "a", registration: "r" },
          item: { fingerprint: "f", slot: 3 },
          safe_move: true,
          blocks: [
            {
              states: { b: 1, 10: "x", a: true, 2: 0.5 },
              block: "stone",
              position: { y: 1, x: 0.5, z: 2 },
            },
            { block: "é😀", position: at },
          ],
        }),
      },
      "failure"
    ),
    agent(who, { ...me, action: "inventory" }),
    agent(who, { ...me, action: "rename", name: `${name}3` }),
    agent(who, { ...me, action: "rename", name }, "failure", {
      says: "AGENT_NOT_FOUND",
    }),
    agent(who, { agent: `${name}3`, action: "rename", name }),
    agent(who, { ...me, action: "join" }),
    ...(admin
      ? [
          agent(who, { ...me, action: "leave" }),
          agent(who, { ...me, action: "status" }),
          no(who, { ...me, action: "jump" }, "NOT_JOINED"),
          agent(who, {
            ...me,
            spawn: { z: 1, y: 65, x: 0.25 },
            action: "join",
          }),
          create(who, "Temp", { spawn: { z: 3, y: 64.5, x: -1e-7 } }),
          agent(who, { action: "remove", agent: "Temp", request_id: "gone" }),
          no(who, { action: "status", agent: "Temp" }, "AGENT_NOT_FOUND"),
        ]
      : [
          ...["leave", "remove"].map((action) =>
            agent(who, { ...me, action }, "invalid")
          ),
          agent(who, { ...me, action: "join", spawn: at }, "invalid"),
          agent(who, { action: "create", name: "S", spawn: at }, "invalid"),
        ]),
    ...oddInputs.map((args) =>
      agent(who, { ...args }, "invalid", { sends: 0 })
    ),
    {
      who,
      tool: "agent",
      expect: "invalid",
      args: `{"action":"turn","agent":"${name}","yaw":1e999}`,
    },
    {
      who,
      tool: "agent",
      expect: "same",
      args: `{"yaw":7,"action":"jump","action":"turn","agent":"${name}","yaw":8.50,"request_id":"\\u0064up"}`,
    },
  ];
};

// ── Control ────────────────────────────────────────────────────────────────

const A1 = as(ADMIN, "one");
const A2 = as(ADMIN, "two");
const T1 = as(TEAM, "one");
const T2 = as(TEAM, "two");
const O1 = as(OTHER, "one");
const jump = (name: string): JsonObject => ({ action: "jump", agent: name });

const controlCases: Case[] = [
  create(A1, "Ann"),
  create(T1, "Tim"),
  create(O1, "Oda"),
  // Everybody can see what is theirs, and only one controller at a time can act.
  ...[A1, A2, ADMIN, T1, T2, O1].map((who) => agent(who, { action: "list" })),
  ...[A2, ADMIN].flatMap((who) => [
    agent(who, { action: "status", agent: "Ann" }),
    no(who, jump("Ann"), "CONTROL_IN_USE"),
    agent(who, { action: "status", agent: "Tim" }),
    no(who, jump("Tim"), "CONTROL_IN_USE"),
  ]),
  no(T2, jump("Tim"), "CONTROL_IN_USE"),
  ...["Ann", "Oda"].flatMap((name) => [
    no(T1, { action: "status", agent: name }, "AGENT_ACCESS_DENIED"),
    no(T1, jump(name), "AGENT_ACCESS_DENIED"),
    no(T1, { action: "inventory", agent: name }, "AGENT_ACCESS_DENIED"),
    tool("observe", T1, { agent: name, image: false }, "failure", {
      says: "AGENT_ACCESS_DENIED",
    }),
  ]),
  no(
    T1,
    { action: "status", agent_id: "agent_fake1_a" },
    "AGENT_ACCESS_DENIED"
  ),
  // The quota of a token holds for all of its controllers.
  create(T2, "Tom"),
  create(T1, "Tia"),
  no(T2, { action: "create", name: "Ted" }, "AGENT_QUOTA_EXCEEDED"),
  // A release gives back everything of one controller, and stops what runs.
  agent(T1, {
    action: "move",
    agent: "Tim",
    forward: 1,
    duration_ms: 2000,
    wait_ms: 0,
    request_id: "long",
  }),
  agent(T1, { action: "jump", agent: "Tim", wait_ms: 0, request_id: "queued" }),
  agent(T1, { action: "release" }, "success", { sends: 2 }),
  no(
    T2,
    { action: "status", agent: "Tim", action_id: "long" },
    "SESSION_CLOSED"
  ),
  agent(T2, jump("Tim")),
  agent(T2, jump("Tia")),
  no(T1, jump("Tim"), "CONTROL_IN_USE"),
  agent(T1, { action: "release" }, "success", { sends: 0 }),
  agent(T2, { action: "release" }, "success", { sends: 3 }),
  agent(T1, jump("Tim")),
  // An administrator can use a player of a restricted caller once it is free.
  agent(A2, jump("Tom")),
  no(T2, jump("Tom"), "CONTROL_IN_USE"),
  agent(A2, { action: "release" }),
  agent(T2, jump("Tom")),
  // A release while an action is waited for.
  agent(
    A1,
    {
      action: "move",
      agent: "Ann",
      forward: 1,
      duration_ms: 1500,
      wait_ms: 4000,
      request_id: "cut",
    },
    "failure",
    {
      says: "SESSION_CLOSED",
      during: [
        250,
        (side) =>
          ask(
            side,
            A1,
            "tools/call",
            '"name":"agent","arguments":{"action":"release"},'
          ),
      ],
    }
  ),
  agent(A2, jump("Ann")),
  // The pack takes players back from a silent controller. The next renewal notices.
  no(A1, jump("Ann"), "CONTROL_IN_USE", {
    before: ({ pack }) => pack.world.tickAgents(),
  }),
  agent(A1, jump("Ann"), "success", {
    before: ({ pack }) => pack.world.expireLeases(),
  }),
  no(A2, jump("Ann"), "CONTROL_IN_USE"),
  // A profile belongs to a controller for as long as that lives.
  agent(
    { ...ADMIN, controller: "p", profile: "builder" },
    { action: "create", name: "Bea" }
  ),
  agent({ ...ADMIN, controller: "p" }, { action: "list" }, "refused", {
    says: "Controller profile cannot change while active",
  }),
  agent(
    { ...ADMIN, controller: "p", profile: "builder" },
    { action: "release" }
  ),
  agent({ ...ADMIN, controller: "p" }, { action: "list" }),
  no(
    { ...ADMIN, controller: "q", profile: "idle" },
    { action: "list" },
    "AGENT_DISABLED: configure MCP_AGENT_MODE=manual"
  ),
  agent({ ...ADMIN, controller: "q", profile: "idle" }, { action: "release" }),
  agent({ ...TEAM, controller: "r", profile: "idle" }, { action: "list" }),
  agent(
    { ...TEAM, controller: "r", profile: "builder" },
    { action: "list" },
    "refused"
  ),
  // Actions of two controllers at once, and reports about others.
  agent(
    A1,
    {
      action: "move",
      agent: "Ann",
      forward: 1,
      duration_ms: 400,
      wait_ms: 2000,
    },
    "success",
    {
      during: [100, ({ pack }) => pack.world.hurt("agent_fake1_a")],
    }
  ),
];

/** Which leases are renewed, over some seconds. */
async function compareRenewals(pair: Pair): Promise<void> {
  await compare(pair, "players to keep", [
    create(A1, "Kai"),
    create(A2, "Kim"),
    create(O1, "Kay"),
  ]);
  const names = async (side: Side) => {
    // One round tells a bridge which of its leases others took over.
    await Bun.sleep(3400);
    side.pack.world.renewals.length = 0;
    await Bun.sleep(6400);
    const { renewals } = side.pack.world;
    const counts = new Map<string, number>();
    for (const { agent } of renewals)
      counts.set(agent, (counts.get(agent) ?? 0) + 1);
    // The timers of the bridges began at different times.
    for (const [agent, count] of counts)
      assert(count === 2 || count === 3, `${side.name}: ${agent} ${count}`);
    return [...counts.keys()].sort();
  };
  const [a, b] = await both(pair, names);
  assert(a.length > 2, "no renewals");
  same("renewed leases", a, b);
}

/** Leases that others took over are renewed no more, and idle controllers give theirs back. */
async function compareIdle(executable: string): Promise<void> {
  const pair = await startPair(executable, {
    env: { MCP_CONTROLLER_IDLE_MS: "700", MCP_MAX_CONTROLLERS: "3" },
  });
  await compare(pair, "idle controllers", [
    create(A1, "Ann"),
    create(A2, "Abe"),
    agent(as(ADMIN, "three"), { action: "list" }),
    agent(as(ADMIN, "four"), { action: "list" }, "refused", {
      says: "MCP capacity reached; retry later",
    }),
    agent(T1, { action: "list" }, "refused"),
    agent(A1, jump("Ann")),
    // A long call keeps its controller, though nothing comes from it meanwhile.
    agent(A1, {
      action: "move",
      agent: "Ann",
      forward: 1,
      duration_ms: 1300,
      wait_ms: 3000,
    }),
    // The request of another one closes those that did nothing: here the one of Abe.
    agent(as(ADMIN, "four"), jump("Abe"), "success"),
    agent(A2, jump("Abe"), "failure", { says: "CONTROL_IN_USE" }),
  ]);
  // Nobody calls, so only the timer can give the players back.
  const [a, b] = await both(pair, async (side) => {
    await Bun.sleep(6200);
    await side.pack.settle();
    return [...side.pack.world.agents.values()].map((m) => [m.name, m.owner]);
  });
  assert.deepEqual(a, [
    ["Ann", ""],
    ["Abe", ""],
  ]);
  same("owners after a while", a, b);
  await pair.stop();
}

/** Several controllers and roles at the same time. Only the results and the tasks as a set count. */
async function compareTogether(pair: Pair): Promise<void> {
  const play = async (side: Side) => {
    side.pack.seen.length = 0;
    side.pack.world.begin(undefined);
    const lanes = [A1, A2, T1, T2, O1].map(async (who, i) => {
      const names = [`Lane${i}a`, `Lane${i}b`];
      const results: Json[] = [];
      const use = async (args: JsonObject) => {
        const { body } = await ask(
          side,
          who,
          "tools/call",
          `"name":"agent","arguments":${JSON.stringify(args)},`
        );
        const { structuredContent } = body["result"] as {
          structuredContent: JsonObject;
        };
        const text = JSON.stringify(structuredContent)
          .replace(UUID, "ID")
          .replace(/agent_fake\d+_a/g, "AGENT")
          .replace(/"entity_id":"[^"]*"/g, "");
        results.push(
          JSON.parse(
            text.replace(/,,|\{,/g, (m) => (m === ",," ? "," : "{"))
          ) as Json
        );
      };
      await use({ action: "release" });
      for (const name of names) await use({ action: "create", name });
      for (let round = 0; round < 3; round++)
        await Promise.all(
          names.map(async (name) => {
            await use({
              action: "move",
              agent: name,
              forward: 1,
              duration_ms: 150,
              wait_ms: 2000,
              request_id: `${round}`,
            });
          })
        );
      await use({
        action: "batch",
        agent: names[0]!,
        wait_ms: 3000,
        steps: [{ action: "jump" }, { action: "jump" }],
      });
      await use({ action: "release" });
      return results.map((r) => JSON.stringify(r)).sort();
    });
    const results = await Promise.all(lanes);
    await side.pack.settle();
    const owners = [...side.pack.world.agents.values()]
      .filter((m) => m.name.startsWith("Lane"))
      .map((m) => m.owner);
    assert(
      owners.every((owner) => owner === ""),
      "a player is still owned"
    );
    return results;
  };
  const [a, b] = await both(pair, play);
  for (const [i, results] of a.entries())
    same(`controller ${i} beside others`, results, b[i]);
}

// ── Views and selectors ────────────────────────────────────────────────────

const refuse = (statusMessage: string, more: Reply = {}): Reply => ({
  statusCode: -1,
  statusMessage,
  ...more,
});
/** Answers the nth task of a call, whatever it is. */
const onTask =
  (n: number, reply: Reply): Script =>
  (_task, nth) =>
    nth === n ? reply : undefined;

const viewCases: Case[] = [
  create(ADMIN, "Ann"),
  create(TEAM, "Tim"),
  tool("look", ADMIN, { agent: "Ann", quality: "low" }),
  tool("look", ADMIN, {
    agent_id: "agent_fake1_a",
    quality: "low",
    fov: 80,
    distance: 20,
  }),
  tool("look", ADMIN, { agent: "ANN" }),
  // An ordinary player's eyes, on a pack that says too little, and whose answers get lost.
  ...[
    onTask(0, refuse("no query")),
    onTask(0, { data: { yRot: 5 } }),
    onTask(0, { data: null }),
    onTask(0, { drop: true }),
    ((task) =>
      task.type === "playerOp" ? refuse("no players") : undefined) as Script,
  ].map((script) =>
    tool("look", ADMIN, { quality: "low" }, "same", { script })
  ),
  // Rows that the pack refuses, does not begin, or whose rays are gone.
  ...[
    refuse(""),
    refuse("interrupted", { notStarted: true }),
    { detailUnavailable: true },
  ].map((reply) =>
    tool("look", ADMIN, { agent: "Ann", quality: "low" }, "failure", {
      script: (task) =>
        task.type === "blockQueryOp" && task.op === "view" && !task.rowStart
          ? reply
          : undefined,
    })
  ),
  // Another player's eyes are free to use for an administrator.
  tool("look", ADMIN, { agent: "Tim", quality: "low" }),
  tool("look", ADMIN, { agent: "Nobody" }, "failure", {
    says: "Error: AGENT_NOT_FOUND",
  }),
  tool("look", ADMIN, { agent: "Ann" }, "failure", {
    says: "UNSUPPORTED_VIEW_DIMENSION",
    script: onTask(0, {
      data: { player_name: "Ann", dimension: "minecraft:nether" },
      statusMessage: "Agent state",
    }),
  }),
  tool("look", ADMIN, { agent: "Ann" }, "failure", {
    says: "Player Ghost not found",
    script: onTask(0, {
      data: { player_name: "Ghost", dimension: "minecraft:overworld" },
    }),
  }),
  tool("look", ADMIN, { agent: "Ann" }, "failure", {
    says: "view failed",
    script: onTask(1, refuse("view failed")),
  }),
  ...[
    refuse(""),
    refuse("NOT_JOINED"),
    { statusMessage: "" },
    { data: null },
    { data: {} },
  ].map((reply) =>
    tool("look", ADMIN, { agent: "Ann" }, "same", {
      script: onTask(0, reply),
    })
  ),
  ...(
    [
      { agent: "Ann", agent_id: "x" },
      { agent: "" },
      { agent_id: "" },
      { agent: 5 },
      { agent: "Ann", player_name: "Gaby" },
      { agent: "Ann", x: 1, y: 2, z: 3 },
      { agent: "Ann", yaw: 1 },
      { agent: "Ann", pitch: 1 },
      { agent_id: "x", look_at_x: 1, look_at_y: 2, look_at_z: 3 },
      { agent: "Ann", target: "self" },
    ] as JsonObject[]
  ).map((args) => tool("look", ADMIN, args, "invalid")),
  ...(
    [
      { action: "get_info" },
      { action: "get_location" },
      { action: "get_inventory" },
      { action: "get_abilities" },
      { action: "get_tags" },
      { action: "get_ping" },
      { action: "list_all_players" },
      { action: "teleport", x: 1, y: 65, z: 2 },
      { action: "face", face_direction: "north" },
      { action: "send_message", message: "hi" },
      { action: "give_item", item_id: "stone" },
      { action: "set_gamemode" },
      { action: "add_levels", levels: 2 },
      { action: "set_ability", ability: "mute", ability_value: true },
      { action: "check_tag", tag: "a" },
    ] as JsonObject[]
  ).flatMap((args) => [
    tool("player", ADMIN, { ...args, agent: "ann" }, "same"),
    tool("player", ADMIN, { ...args, agent_id: "agent_fake2_a" }, "same"),
  ]),
  tool("player", ADMIN, { action: "get_info", agent: "Nobody" }, "failure", {
    says: "Error: AGENT_NOT_FOUND",
  }),
  ...(
    [
      { action: "get_info", agent: "" },
      { action: "get_info", agent: "Ann", player_name: "Gaby" },
      { action: "get_info", agent: "Ann", agent_id: "x" },
      { action: "get_info", target: "self" },
      {
        action: "sequence",
        agent: "Ann",
        player_name: "Gaby",
        steps: [{ type: "wait", wait_time: 0 }],
      },
      {
        action: "sequence",
        agent: "Ann",
        steps: [{ type: "get_info", agent: "Ann", player_name: "Gaby" }],
      },
    ] as JsonObject[]
  ).map((args) => tool("player", ADMIN, args, "invalid")),
  tool("player", ADMIN, {
    action: "sequence",
    agent: "Ann",
    steps: [
      { type: "get_info" },
      { type: "get_info", player_name: "Gaby" },
      { type: "get_tags", agent: "Tim" },
      { type: "get_tags", agent_id: "agent_fake2_a" },
      { type: "wait", wait_time: 0 },
      { type: "list_all_players" },
    ],
  }),
  tool(
    "player",
    ADMIN,
    { action: "sequence", agent_id: "nobody", steps: [{ type: "get_info" }] },
    "failure"
  ),
  tool(
    "player",
    ADMIN,
    {
      action: "sequence",
      steps: [{ type: "get_info", agent: "nobody" }, { type: "get_info" }],
    },
    "failure"
  ),
  // Sequences with players: each step waits for its action, and a retry repeats the same request.
  tool(
    "sequence",
    ADMIN,
    seq(
      step("agent", { action: "list" }),
      step("agent", {
        action: "move",
        agent: "Ann",
        forward: 1,
        duration_ms: 1300,
      }),
      step("agent", {
        action: "turn",
        agent: "Ann",
        yaw: 3,
        request_id: "mine",
      }),
      step("agent", { action: "status", agent: "Ann", action_id: "mine" }),
      step("agent", { action: "inventory", agent: "Ann" }),
      step("look", { agent: "Ann", quality: "low" }),
      step("player", { action: "get_location", agent: "Ann" })
    )
  ),
  tool(
    "sequence",
    ADMIN,
    seq(
      { tool: "agent", type: "jump", agent: "Ann" },
      { tool: "agent", type: "status", agent: "Ann" },
      { tool: "agent", type: "execute", action: "jump", agent: "Ann" },
      { tool: "player", type: "get_tags", agent: "Ann" },
      { tool: "agent", type: "list" }
    )
  ),
  ...["stop", "continue", "retry"].flatMap((on_error) => [
    tool(
      "sequence",
      ADMIN,
      seq(
        step(
          "agent",
          { action: "attack", agent: "Ann" },
          { on_error, retry_count: 2 }
        ),
        step("agent", { action: "jump", agent: "Ann" })
      ),
      "failure"
    ),
    // The pack never began it, so it may be tried again under the same name.
    tool(
      "sequence",
      ADMIN,
      seq(
        step(
          "agent",
          { action: "jump", agent: "Ann" },
          { on_error, retry_count: 1 }
        ),
        step("agent", { action: "release" })
      ),
      "same",
      { script: onTask(0, refuse("interrupted", { notStarted: true })) }
    ),
  ]),
  tool(
    "sequence",
    ADMIN,
    seq(
      step("agent", { action: "release" }),
      step("agent", { action: "status", agent: "Ann" })
    ),
    "failure",
    {
      says: "SESSION_NOT_INITIALIZED",
    }
  ),
  ...(
    [
      step("agent", { action: "nope" }),
      step("agent", { action: "jump" }),
      { tool: "agent", type: "nope" },
      { tool: "agent", type: "execute" },
      step("look", { agent: "Ann", x: 1 }),
      step("player", { action: "get_info", agent: "" }),
      step("jobs", { action: "create", kind: "agent" }),
    ] as Json[]
  ).map((bad) =>
    tool(
      "sequence",
      ADMIN,
      seq(step("agent", { action: "jump", agent: "Ann" }), bad),
      "failure",
      { sends: 0 }
    )
  ),
  ...["observe", "embodied_agent", "nope"].map((name) =>
    tool(
      "sequence",
      ADMIN,
      seq({ tool: name, arguments: { agent: "Ann" } }),
      "failure",
      { sends: 0, says: "not found in registry" }
    )
  ),
  // What a restricted caller sees through its own player.
  ...(
    [
      { image: false },
      { image: false, quality: "high" },
      {},
      { quality: "medium" },
      { quality: "high" },
      { quality: "glance" },
    ] as JsonObject[]
  ).flatMap((args) => [
    tool("observe", TEAM, { agent: "Tim", ...args }),
    tool("observe", TEAM, { agent_id: "agent_fake2_a", ...args }),
  ]),
  ...(
    [
      {},
      { agent: "Tim", agent_id: "x" },
      { agent: "Tim", x: 0, y: 0, z: 0 },
      { player_name: "Gaby" },
      { agent: "Tim", yaw: 1 },
      { agent: "Tim", distance: 128 },
      { agent: "Tim", quality: "best" },
      { agent: "Tim", image: "yes" },
      { agent: "T m" },
    ] as JsonObject[]
  ).map((args) => tool("observe", TEAM, args, "invalid", { sends: 0 })),
  ...["Ann", "Nobody"].flatMap((name) =>
    [{ image: false }, {}, { quality: "glance" }].map((more) =>
      tool("observe", TEAM, { agent: name, ...more }, "failure")
    )
  ),
  // Pictures that fail leave the rest of the answer. Reasons that hold details are hidden.
  ...[0, 1, 2, 3, 4, 5].flatMap((n) =>
    [
      refuse("lower case: /secret"),
      refuse("NOT_READY"),
      refuse("interrupted", { notStarted: true }),
    ].map((reply) =>
      tool("observe", TEAM, { agent: "Tim" }, "same", {
        script: onTask(n, reply),
      })
    )
  ),
  tool("observe", TEAM, { agent: "Tim", image: false }, "failure", {
    script: onTask(0, { detailUnavailable: true }),
    says: "RESULT_DETAIL_UNAVAILABLE",
  }),
  ...(
    [
      { palette: ["a"], rays: [1, 2], stride: 6 },
      { palette: ["a"], rays: [], stride: 5 },
      { palette: "a", rays: [], stride: 6 },
      null,
    ] as Json[]
  ).map((glance) =>
    tool("observe", TEAM, { agent: "Tim", quality: "glance" }, "success", {
      script: onTask(0, {
        data: {
          tick: 1,
          camera: { eye: at, yaw: 0, pitch: 0 },
          visible: [],
          ...(glance === null ? {} : { glance }),
        },
        statusMessage: "seen",
      }),
    })
  ),
  tool("observe", ADMIN, { agent: "Ann" }, "refused", {
    says: "Tool observe not found",
  }),
  ...[
    "execute_command",
    "sequence",
    "batch",
    "look",
    "player",
    "blocks",
    "scan",
    "persistent_data",
    "embodied_agent",
  ].flatMap((name) => [
    tool(name, TEAM, { command: "say escaped", agent: "Tim" }, "refused", {
      sends: 0,
    }),
    // A player has a tool of its own that is called look.
    ...(name === "look"
      ? []
      : [
          tool(name, PLAYER, { command: "say escaped" }, "refused", {
            sends: 0,
          }),
        ]),
  ]),
  ...["agent", "jobs"].map((name) =>
    tool(name, PLAYER, { action: "list" }, "refused", { sends: 0 })
  ),
  // A refused action can leave the player with a controller that does not know it.
  agent(ADMIN, { action: "leave", agent: "Ann" }, "success", {
    before: ({ pack }) => pack.world.expireLeases(),
  }),
  // An absent player has no name.
  tool("look", ADMIN, { agent: "Ann" }, "failure", {
    says: "Error: NOT_JOINED",
  }),
  tool("player", ADMIN, { action: "get_info", agent: "Ann" }, "failure"),
];

// ── Jobs ───────────────────────────────────────────────────────────────────

const JOB_TIME = Date.now();
/** A call about a job. Both bridges get the same ID, which the world accepts for some seconds. */
const jobOf = (
  action: string,
  name: string,
  more: JsonObject = {}
): JsonObject => ({
  action,
  job_id: `${JOB_TIME}_parity-${name}-0000`,
  generation: "parity-world",
  ...more,
});
const cell = (x: number, more: JsonObject = {}): JsonObject => ({
  block: "stone",
  position: { z: 2, y: 64, x },
  ...more,
});
const jobsCall = (
  who: Who,
  args: JsonObject,
  expect: Case["expect"] = "success",
  more: Partial<Case> = {}
) => tool("jobs", who, args, expect, more);
const layer = (rows: string[], more: JsonObject = {}): JsonObject => ({
  origin: { x: 1, y: 64, z: -5 },
  palette: { A: "white_carpet", b: "minecraft:stone" },
  rows,
  ...more,
});

const jobCases = (who: Who, name: string): Case[] => {
  const me = { agent: name };
  const own = (label: string) => `${name.toLowerCase()}-${label}`;
  const kind = { kind: "agent", ...me };
  const admin = who.path === "/mcp";
  return [
    create(who, name),
    jobsCall(who, { action: "capabilities" }),
    jobsCall(who, jobOf("create", own("a"), kind)),
    // The job has the player now, not the controller.
    no(who, jump(name), "CONTROL_IN_USE"),
    jobsCall(who, jobOf("create", own("a"), kind)),
    jobsCall(
      who,
      jobOf("create", own("a"), { ...kind, on_error: "continue" }),
      "failure",
      { says: "JOB_ID_CONFLICT" }
    ),
    jobsCall(
      who,
      jobOf("append", own("a"), {
        sequence: 0,
        operations: [
          { input: { yaw: 5, wait_ms: 3, action: "turn" }, type: "agent" },
          {
            type: "agent",
            input: { duration_ms: 600, forward: 1, action: "move" },
          },
          { face: "North", type: "build", ...cell(3) },
          { type: "agent", input: { action: "respawn" } },
        ],
      })
    ),
    jobsCall(who, jobOf("status", own("a"), { wait_ms: 100 }), "success"),
    jobsCall(who, jobOf("seal", own("a"))),
    jobsCall(who, jobOf("status", own("a"), { wait_ms: 1000 })),
    jobsCall(who, jobOf("results", own("a"))),
    agent(who, jump(name)),
    // Blueprints, listed and drawn, with and without waiting.
    jobsCall(
      who,
      jobOf("blueprint", own("b"), {
        ...me,
        blocks: [cell(1), cell(2, { face: "West" })],
      })
    ),
    jobsCall(who, jobOf("status", own("b"), { wait_ms: 1000 })),
    jobsCall(
      who,
      jobOf("blueprint", own("c"), {
        ...me,
        wait_ms: 5000,
        on_error: "continue",
        blocks: layer(["A.b", "bA", ".", "AAA"]),
      })
    ),
    jobsCall(
      who,
      jobOf("blueprint", own("d"), {
        ...me,
        wait_ms: 5000,
        blocks: [cell(1), cell(2, { block: "nothing" }), cell(3)],
      })
    ),
    jobsCall(
      who,
      jobOf("blueprint", own("d2"), {
        ...me,
        wait_ms: 60,
        blocks: [cell(1, { block: "slow" }), cell(2)],
      })
    ),
    jobsCall(who, jobOf("cancel", own("d2"))),
    jobsCall(
      who,
      jobOf("blueprint", own("e"), { ...me, blocks: layer(["AxA"]) }),
      "failure",
      { says: "Error: MISSING_PALETTE_ENTRY: x" }
    ),
    ...[
      layer([".", ".."]),
      layer([
        "A".repeat(64),
        ...Array.from({ length: 8 }, () => "b".repeat(64)),
      ]),
      layer(["AA"], { origin: { x: 30_000_000, y: 0, z: 0 } }),
      layer(["A", "A"], { origin: { x: 0, y: 0, z: 30_000_000 } }),
    ].map((blocks) =>
      jobsCall(
        who,
        jobOf("blueprint", own("e"), { ...me, blocks }),
        "failure",
        { says: "INVALID_PATTERN" }
      )
    ),
    ...(
      [
        { blocks: [] },
        { blocks: Array.from({ length: 513 }, (_, i) => cell(i)) },
        { blocks: [cell(1, { block: "Stone" })] },
        { blocks: [cell(1, { block: "minecraft:" })] },
        { blocks: [cell(1, { block: "x".repeat(129) })] },
        { blocks: [cell(1, { face: "up" })] },
        { blocks: [cell(1, { type: "build" })] },
        { blocks: [cell(1.5)] },
        { blocks: [{ position: at }] },
        { blocks: layer([]) },
        { blocks: layer([""]) },
        { blocks: layer(["A A"]) },
        { blocks: layer(["A".repeat(65)]) },
        { blocks: layer(Array.from({ length: 65 }, () => "A")) },
        { blocks: layer(["A"], { palette: { AB: "stone" } }) },
        { blocks: layer(["A"], { palette: { A: "No" } }) },
        { blocks: layer(["A"], { palette: { "-": "stone" } }) },
        { blocks: { rows: ["A"] } },
        { blocks: layer(["A"], { extra: 1 }) },
        { blocks: "A" },
        { blocks: null },
        {},
        { blocks: [cell(1)], wait_ms: 15001 },
        { blocks: [cell(1)], kind: "agent" },
        { blocks: [cell(1)], agent_id: "x" },
      ] as JsonObject[]
    ).map((more) =>
      jobsCall(
        who,
        jobOf("blueprint", own("f"), { ...me, ...more }),
        "invalid",
        { sends: 0 }
      )
    ),
    jobsCall(
      who,
      jobOf("blueprint", own("f"), { blocks: [cell(1)] }),
      "invalid"
    ),
    ...(
      [
        { type: "agent" },
        { type: "agent", input: { action: "stop" } },
        { type: "agent", input: { action: "rename", name: "x" } },
        { type: "agent", input: { action: "jump", agent: name } },
        { type: "agent", input: { action: "jump", request_id: "a" } },
        { type: "agent", input: { action: "move", forward: 1 } },
        { type: "agent", input: { action: "jump" }, extra: 1 },
        { type: "build", position: at },
        { type: "build", ...cell(1), states: {} },
      ] as JsonObject[]
    ).map((bad) =>
      jobsCall(
        who,
        jobOf("append", own("g"), { sequence: 0, operations: [bad] }),
        "invalid",
        { sends: 0 }
      )
    ),
    // Jobs of commands are for administrators, whatever the role says in the arguments.
    jobsCall(
      who,
      jobOf("create", own("h"), { kind: "commands" }),
      admin ? "success" : "invalid"
    ),
    ...[
      { type: "command", command: "say hi" },
      { type: "set", position: at, block: "stone" },
    ].map((op) =>
      jobsCall(
        who,
        jobOf("append", own("h"), { sequence: 0, operations: [op] }),
        admin ? "same" : "invalid"
      )
    ),
    jobsCall(
      who,
      jobOf("append", own("h"), {
        sequence: 1,
        operations: [{ type: "agent", input: { action: "jump" } }],
      }),
      "failure"
    ),
    jobsCall(who, jobOf("cancel", own("h")), admin ? "success" : "failure"),
    // A player that is busy, gone or owned by somebody else.
    agent(who, {
      action: "move",
      ...me,
      forward: 1,
      duration_ms: 700,
      wait_ms: 0,
    }),
    jobsCall(who, jobOf("create", own("i"), kind), "failure", {
      says: "AGENT_BUSY",
    }),
    agent(who, { action: "stop", ...me }),
    jobsCall(
      who,
      jobOf("create", own("i"), { kind: "agent", agent: "Nobody" }),
      "failure",
      { says: "AGENT_NOT_FOUND" }
    ),
    jobsCall(as(who, "other"), jobOf("create", own("i"), kind), "failure", {
      says: "CONTROL_IN_USE",
    }),
    jobsCall(who, jobOf("create", own("i"), kind), "failure", {
      says: "JOB_CAPACITY",
      script: onTask(0, refuse("JOB_CAPACITY")),
    }),
    agent(who, jump(name)),
    // A late or foreign note about the player changes nothing for the caller.
    jobsCall(who, jobOf("create", own("j"), kind), "success", {
      script: onTask(0, {
        data: {
          transferred_agent_id: "agent_fake1_a",
          job_id: "another",
          generation: "parity-world",
          state: "open",
        },
      }),
    }),
    jobsCall(
      who,
      jobOf("create", own("k"), { kind: "agent", agent_id: "missing" }),
      "failure"
    ),
  ];
};
const jobOwnerCases: Case[] = [
  // The jobs of one principal do not exist for the others.
  create(ADMIN, "Ann"),
  create(TEAM, "Tim"),
  jobsCall(TEAM, jobOf("create", "team", { kind: "agent", agent: "Tim" })),
  ...[ADMIN, OTHER].flatMap((who) => [
    jobsCall(who, jobOf("status", "team"), "failure", {
      says: "JOB_NOT_FOUND",
    }),
    jobsCall(who, jobOf("cancel", "team"), "failure", {
      says: "JOB_NOT_FOUND",
    }),
    jobsCall(
      who,
      jobOf("append", "team", {
        sequence: 0,
        operations: [{ type: "build", ...cell(1) }],
      }),
      "failure"
    ),
  ]),
  jobsCall(as(TEAM, "two"), jobOf("status", "team")),
  jobsCall(as(TEAM, "two"), jobOf("cancel", "team")),
  jobsCall(
    TEAM,
    jobOf("create", "x", { kind: "agent", agent: "Ann" }),
    "failure",
    { says: "AGENT_ACCESS_DENIED" }
  ),
  tool(
    "sequence",
    ADMIN,
    seq(
      step("jobs", jobOf("create", "s", { kind: "agent", agent: "Ann" })),
      step(
        "jobs",
        jobOf("append", "s", {
          sequence: 0,
          operations: [{ type: "build", ...cell(1) }],
        })
      ),
      step("jobs", jobOf("seal", "s")),
      step("jobs", jobOf("status", "s", { wait_ms: 1000 })),
      step("agent", { action: "jump", agent: "Ann" })
    )
  ),
];

// ── Lost answers and connections ───────────────────────────────────────────

const move = (more: JsonObject = {}): JsonObject => ({
  action: "move",
  agent: "Ann",
  forward: 1,
  duration_ms: 400,
  wait_ms: 3000,
  ...more,
});

/** Each takes ten seconds, so each runs beside the others. */
const silentCases: Case[][] = [
  [
    create(ADMIN, "Ann"),
    no(ADMIN, jump("Ann"), "RESULT_UNKNOWN: PackTaskError: Task timed out", {
      script: onTask(0, { silent: true }),
    }),
    agent(ADMIN, jump("Ann")),
  ],
  [
    create(ADMIN, "Ann"),
    no(ADMIN, move(), "RESULT_UNKNOWN", {
      script: onTask(1, { silent: true }),
    }),
    agent(ADMIN, jump("Ann")),
  ],
  [
    create(TEAM, "Ann"),
    tool("observe", TEAM, { agent: "Ann", image: false }, "failure", {
      says: "PACK_TASK_TIMEOUT",
      script: onTask(0, { silent: true }),
    }),
  ],
  [
    create(ADMIN, "Ann"),
    agent(ADMIN, { action: "release" }, "success", {
      script: onTask(0, { silent: true }),
    }),
    agent(ADMIN, jump("Ann"), "same"),
  ],
  // The pack stops polling, so the next task never leaves the bridge.
  [
    create(ADMIN, "Ann"),
    no(ADMIN, move({ duration_ms: 1100 }), "outcome not_started", {
      script: onTask(0, { pause: 12_600 }),
    }),
  ],
];

const troubleCases = (who: Who): Case[] => [
  create(who, "Ann"),
  ...[0, 1].flatMap((n) => [
    no(who, move(), "interrupted", {
      script: onTask(n, refuse("interrupted", { notStarted: true })),
    }),
    no(who, move(), "RESULT_UNKNOWN", {
      script: onTask(n, { detailUnavailable: true }),
    }),
    agent(who, move(), "same", {
      script: onTask(n, refuse("", { data: { a: 1 } })),
    }),
    agent(who, move(), "same", {
      script: onTask(n, refuse("Unknown block: x")),
    }),
    agent(who, move(), "same", {
      script: onTask(n, { data: null, statusMessage: "fine" }),
    }),
    agent(who, move(), "same", { script: onTask(n, { statusMessage: "é" }) }),
    agent(who, move(), "same", {
      script: onTask(n, { data: { agent_id: "agent_fake1_a", action: null } }),
    }),
  ]),
  // The connection ends: with the task, between two looks, and while an action is waited for.
  ...[0, 1].map((n) =>
    no(who, move(), "RESULT_UNKNOWN: PackTaskError: Pack disconnected", {
      script: onTask(n, { drop: true }),
    })
  ),
  no(who, move({ duration_ms: 900 }), "REQUEST_CANCELLED", {
    during: [300, ({ pack }) => pack.drop()],
  }),
  no(who, { action: "list" }, "Pack disconnected", {
    script: onTask(0, { drop: true }),
  }),
  // The same world is back, and so are the leases.
  agent(who, jump("Ann")),
  // Another world does not know the action, and has nobody in it.
  no(who, move({ duration_ms: 900 }), "REQUEST_CANCELLED", {
    during: [300, ({ pack }) => pack.restartWorld("parity-next")],
  }),
  no(who, { action: "status", agent: "Ann" }, "NOTHING", {
    script: onTask(0, refuse("NOTHING")),
  }),
  agent(who, { action: "status", agent: "Ann" }),
  no(who, jump("Ann"), "NOT_JOINED"),
];

const hangUpCases: Case[] = [
  create(ADMIN, "Ann"),
  // The client leaves while its action runs, while it is queued, and before it ends in a sequence.
  agent(ADMIN, move({ duration_ms: 1500 }), "same", { hangUp: 300 }),
  agent(ADMIN, { action: "status", agent: "Ann" }),
  agent(
    ADMIN,
    { ...move({ duration_ms: 1500 }), request_id: "named" },
    "same",
    { hangUp: 300 }
  ),
  no(
    ADMIN,
    { action: "status", agent: "Ann", action_id: "named" },
    "REQUEST_CANCELLED"
  ),
  agent(ADMIN, {
    ...move({ duration_ms: 600, wait_ms: 0 }),
    request_id: "first",
  }),
  agent(
    ADMIN,
    { action: "jump", agent_id: "agent_fake1_a", wait_ms: 5000 },
    "same",
    { hangUp: 250 }
  ),
  agent(ADMIN, { action: "status", agent: "Ann", action_id: "first" }, "same"),
  agent(ADMIN, { action: "status", agent: "Ann" }, "same", {
    hangUp: 60,
    script: onTask(0, { silent: true }),
  }),
  tool(
    "sequence",
    ADMIN,
    seq(step("agent", move({ duration_ms: 800 })), step("agent", jump("Ann"))),
    "same",
    { hangUp: 300 }
  ),
  tool(
    "sequence",
    ADMIN,
    seq(
      step("agent", jump("Ann")),
      { type: "wait", wait_time: 0.8 },
      step("agent", jump("Ann"))
    ),
    "same",
    { hangUp: 400 }
  ),
  agent(ADMIN, { action: "status", agent: "Ann" }),
];

/** A restricted caller leaves while each task of a call has no answer, and while its actions run. */
const teamHangUpCases: Case[] = [
  create(TEAM, "Tim"),
  ...[0, 1, 2, 3, 4, 5, 6].flatMap((n) =>
    (
      [
        ["observe", { agent: "Tim" }],
        ["observe", { agent: "Tim", quality: "glance" }],
        ["observe", { agent: "Tim", image: false }],
        ["agent", { action: "inventory", agent: "Tim" }],
        ["agent", { action: "jump", agent: "Tim", wait_ms: 3000 }],
        ["jobs", { action: "capabilities" }],
      ] as Array<[string, JsonObject]>
    ).map(([name, args]) =>
      tool(name, TEAM, args, "same", {
        hangUp: 150,
        script: onTask(n, { silent: true }),
      })
    )
  ),
  ...[60, 160, 260, 420].flatMap((hangUp) => [
    agent(TEAM, { ...move({ duration_ms: 900 }), agent: "Tim" }, "same", {
      hangUp,
    }),
    agent(TEAM, { action: "status", agent: "Tim" }),
    // What another controller asks meanwhile goes on.
    agent(TEAM, { ...move({ duration_ms: 500 }), agent: "Tim" }, "same", {
      hangUp,
      during: [
        20,
        (side) =>
          ask(
            side,
            OTHER,
            "tools/call",
            `"name":"agent","arguments":{"action":"list"},`
          ),
      ],
    }),
  ]),
  agent(TEAM, { action: "status", agent: "Tim" }),
  agent(TEAM, { action: "release" }),
];
/** The same for an administrator who looks through a managed player, or asks for its data. */
const lookHangUpCases: Case[] = [
  create(ADMIN, "Ann"),
  ...[0, 1, 2, 3].flatMap((n) =>
    (
      [
        ["look", { agent: "Ann", quality: "low" }],
        ["player", { action: "get_info", agent: "Ann" }],
        ["player", { action: "get_location", agent: "Ann" }],
      ] as Array<[string, JsonObject]>
    ).map(([name, args]) =>
      tool(name, ADMIN, args, "same", {
        hangUp: 150,
        script: onTask(n, { silent: true }),
      })
    )
  ),
  agent(ADMIN, { action: "status", agent: "Ann" }),
];

const oldPackCases = (who: Who): Case[] => [
  create(who, "Ann"),
  agent(who, jump("Ann"), "same", { manyLooks: true }),
  agent(who, move({ duration_ms: 500 }), "same", { manyLooks: true }),
  agent(who, move({ duration_ms: 700, wait_ms: 200 }), "same", {
    manyLooks: true,
  }),
  agent(who, { action: "stop", agent: "Ann" }),
  agent(who, { action: "status", agent: "Ann" }),
  agent(who, { action: "release" }),
];
const noPlayersCases: Case[] = [ADMIN, TEAM].flatMap((who) => [
  no(who, { action: "list" }, "UNSUPPORTED_AGENT_API", { sends: 0 }),
  no(who, { action: "create", name: "Ann" }, "UNSUPPORTED_AGENT_API", {
    sends: 0,
  }),
  agent(who, { action: "release" }),
]);
const offlineCases: Case[] = [ADMIN, TEAM].flatMap((who) => [
  no(who, { action: "list" }, "WORLD_UNAVAILABLE"),
  no(who, jump("Ann"), "WORLD_UNAVAILABLE"),
  agent(who, { action: "release" }),
  agent(who, { action: "nope" }, "invalid"),
  jobsCall(who, { action: "capabilities" }, "failure"),
  ...(who === ADMIN
    ? [
        tool("look", who, { agent: "Ann" }, "failure", {
          says: "Error: WORLD_UNAVAILABLE",
        }),
        tool("player", who, { action: "get_info", agent: "Ann" }, "failure"),
      ]
    : [
        tool("observe", who, { agent: "Ann" }, "failure"),
        tool("observe", who, { agent: "Ann", image: false }, "failure"),
      ]),
]);

/** A batch whose task is just as large as a bridge sends, and one byte larger. */
const sizeCases = (): Case[] => {
  const batch = (bytes: number): JsonObject => {
    const args = (id: string): JsonObject => ({
      action: "batch",
      agent: "Ann",
      request_id: "big",
      wait_ms: 0,
      steps: [{ action: "attack", entity_id: id }],
    });
    const input = {
      action: "batch",
      request_id: "big",
      wait_ms: 0,
      steps: [{ action: "attack", entity_id: "" }],
      agent: "Ann",
    };
    const uuid = "0".repeat(36);
    const task = {
      type: "agentOp",
      id: uuid,
      identity: "Ann",
      owner: uuid,
      access: { role: "admin", principal: "admin" },
      generation: "parity-world",
      expires: Date.now(),
      op: "command",
      profile: {
        mode: "manual",
        name: "Agent",
        spawn: { x: 1.5, y: 64, z: -2 },
        dimension: "overworld",
        gamemode: "survival",
      },
      input,
    };
    return args("x".repeat(bytes - Buffer.byteLength(JSON.stringify(task))));
  };
  const LIMIT = 2_097_152;
  return [
    create(ADMIN, "Ann"),
    no(ADMIN, batch(LIMIT + 1), "RESULT_UNKNOWN: Error: TASK_BYTES_LIMIT", {
      sends: 0,
    }),
    agent(ADMIN, batch(LIMIT), "same", { sends: 1 }),
  ];
};

/** Both bridges stop and start again, first in good order and then with another pack. */
async function compareRestarts(executable: string): Promise<void> {
  const pair = await startPair(executable);
  await compare(pair, "before a restart", [
    create(A1, "Ann"),
    create(T1, "Tim"),
    agent(A1, move({ wait_ms: 0, duration_ms: 3000 })),
  ]);
  const stopped = await both(pair, async (side) => {
    side.pack.seen.length = 0;
    await side.stop();
    const sent = side.pack.seen
      .map(({ task }) => task)
      .filter((task) => task.type === "agentOp" && task.op !== "lease")
      .map((task) =>
        task.type === "agentOp" ? [task.op, task.input.agent_id] : []
      );
    const owners = [...side.pack.world.agents.values()].map((m) => m.owner);
    await side.start();
    await side.pack.settle();
    return { sent, owners };
  });
  assert.deepEqual(stopped[0].owners, ["", ""]);
  same("players given back at a shutdown", ...stopped);
  await compare(pair, "after a restart", [
    agent(A2, { action: "status", agent: "Ann" }),
    agent(A2, jump("Ann")),
    agent(T2, jump("Tim")),
    agent(T2, { action: "list" }),
  ]);
  await pair.stop();
}

// ── Access ─────────────────────────────────────────────────────────────────

/** Every endpoint with every token, every method and some odd headers. */
async function compareAccess(pair: Pair): Promise<void> {
  const compareRequests = async (
    label: string,
    who: Who,
    more: RequestInit & { extra?: Record<string, string> } = {},
    method = "server/discover"
  ) => {
    const [a, b] = await both(pair, (side) => {
      const extra = Object.fromEntries(
        Object.entries(more.extra ?? {}).map(([k, v]) => [
          k,
          v.replace("PORT", String(side.port)),
        ])
      );
      return ask(side, who, method, "", { ...more, extra });
    });
    for (const answer of [a, b]) {
      if (answer.status === 200) answer.body = {};
      const text = JSON.stringify(answer.body).replace(/:\d{4,5}\b/, ":PORT");
      answer.body = JSON.parse(text) as JsonObject;
      assert(
        !/parity-(?:admin|team|other|player)/.test(text),
        `${label}: a token in the answer`
      );
    }
    kinds[a.status === 200 ? "success" : "refused"]++;
    same(`access: ${label}`, a, b);
    return a.status;
  };
  const tokens = [ADMIN, TEAM, OTHER, PLAYER].map(({ token }) => token);
  for (const path of [
    "/mcp",
    "/mcp/agent",
    "/mcp/player",
    "/mcp/",
    "/mcp/admin",
    "/",
    "/mcp/agent/",
  ])
    for (const token of [...tokens, "wrong", "", "parity-tea", "parity-team2"])
      for (const method of ["POST", "GET", "DELETE", "PUT"]) {
        const right = [ADMIN, TEAM, OTHER, PLAYER].some(
          (w) => w.path === path && w.token === token
        );
        const status = await compareRequests(
          `${method} ${path} ${token}`,
          { path, token },
          method === "POST" ? {} : { method, body: null }
        );
        if (
          path.startsWith("/mcp") &&
          !path.endsWith("/") &&
          path !== "/mcp/admin"
        )
          assert.equal(status, !right ? 401 : method === "POST" ? 200 : 405);
      }
  for (const [label, extra] of Object.entries({
    "no scheme": { Authorization: "parity-team" },
    "small scheme": { Authorization: "bearer parity-team" },
    "two spaces": { Authorization: "Bearer  parity-team" },
    "basic scheme": { Authorization: "Basic parity-team" },
    list: { Authorization: "Bearer parity-team, Bearer parity-other" },
    "evil host": { Host: "evil.example" },
    "wrong port": { Host: "localhost:1" },
    "bare host": { Host: "localhost" },
    "own host": { Host: "127.0.0.1:PORT" },
    "allowed host": { Host: "mine.example:PORT" },
    "allowed host with a port": { Host: "fixed.example:99" },
    "allowed net": { Host: "10.1.2.254:PORT" },
    "edge of the net": { Host: "10.1.2.255" },
    "start of the net": { Host: "10.1.2.0" },
    "second net": { Host: "10.9.8.7" },
    "other net": { Host: "10.1.99.1" },
    "own origin": { Origin: "http://localhost:PORT" },
    "safe origin": { Origin: "https://127.0.0.1" },
    "evil origin": { Origin: "https://evil.example" },
    "allowed origin": { Origin: "https://mine.example:PORT" },
    "null origin": { Origin: "null" },
    "origin with a path": { Origin: "http://localhost:PORT/" },
    "host before token": {
      Host: "evil.example",
      Authorization: "Bearer wrong",
    },
    "origin before token": {
      Origin: "https://evil.example",
      Authorization: "Bearer wrong",
    },
    "bad controller": { "X-MCP-Controller-Id": "a b" },
    "long controller": { "X-MCP-Controller-Id": "x".repeat(65) },
    "longest controller": { "X-MCP-Controller-Id": "x".repeat(64) },
    "token before controller": {
      "X-MCP-Controller-Id": "a b",
      Authorization: "Bearer wrong",
    },
    "bad profile": { "X-MCP-Agent-Id": "a/b" },
  }) as Array<[string, Record<string, string>]>)
    await compareRequests(label, TEAM, { extra });
  // A player's profile is not its own to choose, so not even a bad one matters.
  await compareRequests("bad profile of a player", PLAYER, {
    extra: { "X-MCP-Agent-Id": "a/b" },
  });
  await compareRequests("bad controller of a player", PLAYER, {
    extra: { "X-MCP-Controller-Id": "" },
  });
}

const ACCESS_ENV = {
  MCP_ALLOWED_HOSTS:
    " mine.example, fixed.example:99 ,10.1.2.0/24,10.9.8.*,10.1.999.0/24,,",
};

/** Settings that a bridge must refuse to start with, and some that it must accept. */
async function compareSettings(executable: string): Promise<void> {
  const agents = (value: unknown) => ({
    MCP_AGENT_CREDENTIALS:
      typeof value === "string" ? value : JSON.stringify(value),
  });
  const players = (value: unknown) => ({
    MCP_PLAYER_CREDENTIALS: JSON.stringify(value),
  });
  const spawn = { x: 1, y: 2, z: 3 };
  const settings: Array<[boolean, Record<string, string>]> = [
    [true, {}],
    [true, agents({ a: { token: "t1", max_agents: 64, spawn } })],
    [true, agents({ __proto__x: { token: "t1" } })],
    [false, agents("not json: s3cret")],
    [false, agents("[]")],
    [false, agents({ a: { token: "" } })],
    [false, agents({ a: { token: "  " } })],
    [false, agents({ a: { token: ADMIN.token } })],
    [false, agents({ a: { token: "s3cret" }, b: { token: "s3cret" } })],
    [false, agents({ "a b": { token: "s3cret" } })],
    [false, agents({ ["x".repeat(65)]: { token: "s3cret" } })],
    [false, agents({ a: { token: "s3cret", role: "admin" } })],
    [false, agents({ a: { token: 5 } })],
    [false, agents({ a: "s3cret" })],
    [false, agents({ a: { token: "s3cret", max_agents: 0 } })],
    [false, agents({ a: { token: "s3cret", max_agents: 65 } })],
    [false, agents({ a: { token: "s3cret", max_agents: 1.5 } })],
    [false, agents({ a: { token: "s3cret", spawn: { x: 1, y: 2 } } })],
    [false, agents({ a: { token: "s3cret", spawn: { ...spawn, w: 4 } } })],
    [false, { MCP_AGENT_CREDENTIALS: '{"__proto__":{"token":"s3cret"}}' }],
    [false, { MCP_PLAYER_CREDENTIALS: '{"__proto__":{"token":"s3cret"}}' }],
    [false, { MCP_AGENT_CREDENTIALS: '{"a":{"token":s3cret}}' }],
    [true, players({ agent_ab1_c2: { token: "t1" } })],
    ...[
      "Pip",
      "agent_a",
      "agent_A_b",
      "agent_a_b_c",
      "agent__b",
      `agent_${"a".repeat(80)}_b`,
    ].map((id): [boolean, Record<string, string>] => [
      false,
      players({ [id]: { token: "s3cret" } }),
    ]),
    [false, players({ agent_a_b: { token: "s3cret", max_agents: 1 } })],
    [
      false,
      {
        ...agents({ a: { token: "s3cret" } }),
        ...players({ agent_a_b: { token: "s3cret" } }),
      },
    ],
    [false, { MCP_AGENT_MODE: "on" }],
    [false, { MCP_AGENT_SPAWN: "1,2,3" }],
    [false, { MCP_AGENT_PROFILES: '{"a":{"mode":"manual"}}' }],
    [
      false,
      {
        MCP_AGENT_PROFILES: JSON.stringify({
          a: { spawn, gamemode: "spectator" },
        }),
      },
    ],
    [
      false,
      { MCP_AGENT_PROFILES: JSON.stringify({ a: { spawn, name: "a b" } }) },
    ],
    [
      true,
      {
        MCP_AGENT_PROFILES: JSON.stringify({
          "a b": { spawn, dimension: "nether" },
        }),
      },
    ],
    ...["0", "-1", "1.5", "NaN", "2147483648", "1e3"].map(
      (value): [boolean, Record<string, string>] => [
        false,
        { MCP_CONTROLLER_IDLE_MS: value },
      ]
    ),
    [true, { MCP_CONTROLLER_IDLE_MS: " 5000 " }],
    [false, { MCP_MAX_IN_FLIGHT: "4097" }],
    [false, { MCP_MAX_CONTROLLERS: "0" }],
    [true, { MCP_MAX_CONTROLLERS: "4096", MCP_MAX_IN_FLIGHT: "1" }],
  ];
  const none = {
    MCP_AGENT_MODE: "off",
    MCP_AGENT_SPAWN: '{"x":0,"y":64,"z":0}',
    MCP_AGENT_PROFILES: "{}",
    MCP_AGENT_CREDENTIALS: "{}",
    MCP_PLAYER_CREDENTIALS: "{}",
    MCP_CONTROLLER_IDLE_MS: "",
    MCP_MAX_IN_FLIGHT: "",
    MCP_MAX_CONTROLLERS: "",
  };
  for (const [good, given] of settings) {
    const [a, b, c, d] = await freePorts(4);
    const env = { ...none, ...given };
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    const server = new MinecraftPackMCPServer();
    const started = await server.start(a!, b!, ADMIN.token).then(
      () => true,
      () => false
    );
    if (started) await server.stopForTest();
    const child = Bun.spawn([executable, `--port=${c}`, `--mcp-port=${d}`], {
      env: { ...process.env, ...env, MCP_BRIDGE_TOKEN: ADMIN.token },
      stdout: "ignore",
      stderr: "pipe",
    });
    servers.add(child);
    const up = await Promise.race([
      child.exited.then(() => false),
      ready(c!).then(() => true),
    ]);
    child.kill("SIGTERM");
    const said = await new Response(child.stderr).text();
    const code = await child.exited;
    servers.delete(child);
    assert.equal(started, good, JSON.stringify(given));
    assert(!said.includes("s3cret") && !said.includes(ADMIN.token), said);
    assert.equal(code, up ? 0 : 1);
    same(`settings ${JSON.stringify(given)}`, started, up);
  }
  for (const key of Object.keys(none)) delete process.env[key];
}

/** Every JavaScript object has members of these names. No profile may come of them. */
async function compareProfileNames(executable: string): Promise<void> {
  const pair = await startPair(executable, { env: { MCP_AGENT_MODE: "off" } });
  await compare(
    pair,
    "profiles named like object members",
    ["constructor", "__proto__", "toString"].map((profile) =>
      no(
        { ...ADMIN, controller: `c${profile.length}`, profile },
        { action: "list" },
        "AGENT_DISABLED",
        { sends: 0 }
      )
    )
  );
  await compare(pair, "managed players are off", [
    ...[ADMIN, TEAM].flatMap((who) => [
      no(who, { action: "list" }, "AGENT_DISABLED", { sends: 0 }),
      no(who, { action: "create", name: "Ann" }, "AGENT_DISABLED", {
        sends: 0,
      }),
      agent(who, { action: "release" }),
    ]),
    tool("look", ADMIN, { agent: "Ann" }, "failure", { sends: 0 }),
    create({ ...ADMIN, controller: "b", profile: "builder" }, "Bea"),
  ]);
  await pair.stop();
}

/** Who can read which receipt and which kept result. */
async function compareResources(pair: Pair): Promise<void> {
  const everyone = [
    ADMIN,
    as(ADMIN, "two"),
    TEAM,
    as(TEAM, "two"),
    OTHER,
    PLAYER,
  ];
  const read = async (side: Side, who: Who, uri: string) => {
    const { status, body } = await ask(
      side,
      who,
      "resources/read",
      `"uri":"${uri}",`
    );
    const text = stable(body)
      .replace(/(createdAt|expiresAt)(\\*":)\d{13}/g, "$1$20")
      .replaceAll(uri, "URI");
    return { status, text };
  };
  for (const who of [ADMIN, TEAM]) {
    // An answer that got lost names its receipt.
    const receipts = await both(pair, async (side) => {
      side.pack.world.begin(onTask(0, { drop: true }));
      const { body } = await ask(
        side,
        who,
        "tools/call",
        '"name":"agent","arguments":{"action":"list"},'
      );
      await side.pack.settle();
      side.pack.world.begin(undefined);
      const uri = /minecraft:\/\/operations\/[\w-]+/.exec(
        JSON.stringify(body)
      )![0];
      const id = uri.slice(uri.lastIndexOf("/") + 1);
      const out = [];
      for (const reader of everyone) {
        const { status, text } = await read(side, reader, uri);
        out.push({
          reader,
          status,
          text: text.replaceAll(id, "TASK"),
          found: text.includes("unknown"),
        });
      }
      return out;
    });
    assert.deepEqual(
      receipts[0].map(({ found }) => found),
      everyone.map(({ token }) => token === who.token)
    );
    same(`receipts of ${who.path}`, ...receipts);
    // A result that is too large for the reply.
    const results = await both(pair, async (side) => {
      side.pack.world.begin(onTask(0, { data: { list: "é".repeat(20_000) } }));
      const { body } = await ask(
        side,
        who,
        "tools/call",
        '"name":"agent","arguments":{"action":"list"},'
      );
      side.pack.world.begin(undefined);
      const uri = /minecraft:\/\/results\/[\w-]+/.exec(
        JSON.stringify(body)
      )![0];
      const out = [];
      for (const reader of everyone)
        for (const page of ["index", "data-0", "image-0", "nope"]) {
          const { status, text } = await read(side, reader, `${uri}/${page}`);
          out.push({
            reader,
            page,
            status,
            text: text.replaceAll(uri, "RESULT"),
            found: !text.includes('"error"'),
          });
        }
      return out;
    });
    assert.equal(results[0].filter(({ found }) => found).length, 4);
    same(`kept results of ${who.path}`, ...results);
  }
  // One caller's many results push out its own, not those of others.
  const kept = await both(pair, async (side) => {
    const make = async (who: Who) => {
      side.pack.world.begin(onTask(0, { data: { list: "x".repeat(40_000) } }));
      const { body } = await ask(
        side,
        who,
        "tools/call",
        '"name":"agent","arguments":{"action":"list"},'
      );
      return /minecraft:\/\/results\/[\w-]+/.exec(JSON.stringify(body))![0];
    };
    const made: Array<[Who, string]> = [];
    for (const who of [
      TEAM,
      ADMIN,
      OTHER,
      ...Array.from({ length: 17 }, () => ADMIN),
      TEAM,
      TEAM,
    ])
      made.push([who, await make(who)]);
    side.pack.world.begin(undefined);
    const left = [];
    for (const [who, uri] of made)
      left.push(
        !(await read(side, who, `${uri}/index`)).text.includes('"error"')
      );
    return left;
  });
  assert(kept[0].includes(true) && kept[0].includes(false));
  same("which kept results are left", ...kept);
  for (const who of everyone)
    for (const uri of [
      "minecraft://blocks/stone",
      "minecraft://block-catalog/_/0",
      "minecraft://diagnostics/tools",
      "minecraft://operations/none",
      "minecraft://results/none/index",
      "minecraft://nope/x",
    ]) {
      if (who.token === ADMIN.token && uri.includes("diagnostics")) continue;
      const [a, b] = await both(pair, (side) => read(side, who, uri));
      same(`${who.path} reads ${uri}`, a, b);
    }
}

// ── Lists ──────────────────────────────────────────────────────────────────

/** Replaces references with what they point to. One to a definition that contains it becomes the
 * number of definitions to go back. */
function plainSchema(node: Json, defs: JsonObject, open: string[] = []): Json {
  if (Array.isArray(node))
    return (
      node
        .map((item) => plainSchema(item, defs, open))
        // A choice within a choice allows the same as one choice.
        .flatMap((item) => {
          const inner = item as { anyOf?: Json[] } | null;
          return inner &&
            typeof inner === "object" &&
            Object.keys(inner).join() === "anyOf"
            ? inner.anyOf!
            : [item];
        })
    );
  if (!node || typeof node !== "object") return node;
  const { $ref, $defs: _defs, ...own } = node;
  let target: JsonObject = {};
  if (typeof $ref === "string") {
    const name = $ref.slice($ref.lastIndexOf("/") + 1);
    assert(defs[name], `missing definition ${name}`);
    target = open.includes(name)
      ? { back: open.length - open.indexOf(name) }
      : (plainSchema(defs[name], defs, [...open, name]) as JsonObject);
  }
  return {
    ...target,
    ...Object.fromEntries(
      Object.entries(own).map(([key, value]) => [
        key,
        plainSchema(value, defs, open),
      ])
    ),
  };
}
/** Choices in a fixed order, because theirs means nothing. */
function sorted(node: Json): Json {
  if (Array.isArray(node)) return node.map(sorted);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      const inner = sorted(value);
      return [
        key,
        (key === "anyOf" || key === "oneOf") && Array.isArray(inner)
          ? inner.map((v) => stable(v)).sort()
          : inner,
      ];
    })
  );
}
const stable = (v: Json): string =>
  JSON.stringify(v, (_key, value: Json) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
        )
      : value
  );

async function compareLists(pair: Pair): Promise<void> {
  const MISSING = ["agent_goal", "embodied_agent"];
  for (const who of [ADMIN, TEAM, PLAYER]) {
    const [a, b] = await both(pair, (side) => ask(side, who, "tools/list", ""));
    const [theirs, ours] = [a, b].map(
      ({ body }) => (body["result"] as { tools: JsonObject[] }).tools
    );
    let wanted = theirs!.filter((t) => !MISSING.includes(t["name"] as string));
    if (wanted.length < theirs!.length) note("goalTools");
    if (who === PLAYER) {
      assert.equal(wanted.length, 21);
      note("playerTools");
      wanted = [];
    }
    const names = (list: JsonObject[]) =>
      list.map((t) => t["name"] as string).sort((a, b) => (a < b ? -1 : 1));
    same(`tools of ${who.path}`, names(wanted), names(ours!));
    // A restricted caller reads its few tools in the same order.
    if (who === TEAM)
      same(
        "order of tools",
        wanted.map((t) => t["name"]),
        ours!.map((t) => t["name"])
      );
    for (const other of wanted) {
      const mine = ours!.find((t) => t["name"] === other["name"])!;
      // Other scripts compare the remaining tools.
      const about = ["agent", "observe", "jobs", "look", "player", "sequence"];
      if (!about.includes(other["name"] as string)) continue;
      const { inputSchema: x, ...plainA } = other;
      const { inputSchema: y, ...plainB } = mine;
      same(
        `${who.path} ${other["name"] as string}: description`,
        sorted(plainA),
        sorted(plainB)
      );
      const [p, q] = [x, y].map((s) =>
        sorted(
          plainSchema(s!, ((s as JsonObject)["$defs"] ?? {}) as JsonObject)
        )
      );
      same(
        `${who.path} ${other["name"] as string}: schema`,
        stable(p!),
        stable(q!)
      );
    }
    for (const method of [
      "resources/list",
      "resources/templates/list",
      "server/discover",
    ]) {
      const [c, d] = await both(pair, (side) => ask(side, who, method, ""));
      const result = c.body["result"] as JsonObject;
      if (method === "resources/list") {
        const all = result["resources"] as JsonObject[];
        result["resources"] = all.filter(
          (r) => r["name"] !== "agent-goal-help"
        );
        if (all.length > (result["resources"] as Json[]).length)
          note("goalTools");
      }
      same(`${who.path} ${method}`, c, d);
    }
  }
}

// ── Generated calls ────────────────────────────────────────────────────────

const oddValues: Json[] = [
  null,
  true,
  "",
  "x",
  "Ann",
  "Tim",
  "agent_fake1_a",
  "agent_fake2_a",
  0,
  1,
  -1,
  1.5,
  // Also a wait, so not close to the 100 ms that most actions take.
  45,
  200,
  1e21,
  [],
  {},
  at,
  "jump",
  "status",
  "release",
];
const oddKeys = [
  "agent",
  "agent_id",
  "request_id",
  "wait_ms",
  "spawn",
  "guard",
  "position",
  "name",
  "steps",
  "access",
  "owner",
  "yaw",
  "slot",
];

/** Changes one to three members, here or further inside. */
function mutate(
  value: JsonObject,
  next: () => number,
  pick: <T>(list: readonly T[]) => T
): JsonObject {
  const out = structuredClone(value);
  for (let i = Math.ceil(next() * 3); i > 0; i--) {
    let target = out;
    for (;;) {
      const inner = Object.values(target)
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .filter(
          (v): v is JsonObject =>
            !!v && typeof v === "object" && !Array.isArray(v)
        );
      if (!inner.length || next() < 0.4) break;
      target = pick(inner);
    }
    const members = Object.keys(target);
    const change = next();
    if (change < 0.25 && members.length) delete target[pick(members)];
    else if (change < 0.7 && members.length)
      target[pick(members)] = structuredClone(pick(oddValues));
    else target[pick(oddKeys)] = structuredClone(pick(oddValues));
  }
  return out;
}

/** Calls of several callers about the same few players, some of them damaged, on a pack that refuses,
 * garbles or drops some. */
function randomCases(count: number, seed: number, drops: boolean): Case[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const upTo = (n: number) => Math.floor(next() * (n + 1));
  const names = ["Ann", "Tim", "Oda", "Zoe"];
  const whos = [A1, A1, A2, T1, T1, T2, O1];
  const selector = (): JsonObject =>
    next() < 0.75
      ? { agent: pick(names) }
      : { agent_id: `agent_fake${1 + upTo(5)}_a` };
  const brief = (input: JsonObject): JsonObject =>
    typeof input["duration_ms"] === "number"
      ? {
          ...input,
          duration_ms: pick([100, 130, 160]),
          ...(input["item_use"] === "bow" ? { duration_ms: 1200 } : {}),
        }
      : input;
  let made = 0;
  const action = (): JsonObject =>
    pick<() => JsonObject>([
      ...Array.from({ length: 6 }, () => () => ({
        ...brief(pick(physical)),
        ...selector(),
      })),
      () => ({
        action: "create",
        name: pick(names),
        ...(next() < 0.3 ? { request_id: `c${upTo(3)}` } : {}),
      }),
      () => ({
        action: "status",
        ...selector(),
        ...(next() < 0.4 ? { action_id: `r${upTo(9)}` } : {}),
      }),
      () => ({ action: "list" }),
      () => ({ action: "stop", ...selector() }),
      () => ({ action: "inventory", ...selector() }),
      () => ({ action: "join", ...selector() }),
      () => ({ action: "rename", ...selector(), name: pick(names) }),
      () => ({
        action: "batch",
        ...selector(),
        steps: Array.from({ length: 1 + upTo(3) }, () => brief(pick(physical))),
      }),
      () =>
        next() < 0.5
          ? { action: "release" }
          : { action: "leave", ...selector() },
      () => ({ action: "remove", ...selector() }),
    ])();
  const job = (): JsonObject => {
    const name = `r${seed}-${pick([made, made, ++made])}`;
    return pick<() => JsonObject>([
      () => jobOf("create", name, { kind: "agent", ...selector() }),
      () =>
        jobOf("append", name, {
          sequence: upTo(1),
          operations: [{ type: "agent", input: brief(pick(physical)) }],
        }),
      () =>
        jobOf("blueprint", name, {
          ...selector(),
          blocks: [cell(upTo(5)), cell(upTo(5))],
          wait_ms: pick([0, 300]),
        }),
      () => jobOf(pick(["seal", "cancel", "status", "results"]), name),
    ])();
  };
  const out: Case[] = [create(A1, "Ann"), create(T1, "Tim"), create(O1, "Oda")];
  while (out.length < count) {
    const who = pick(whos);
    const restricted = who.path !== "/mcp";
    const call = pick<() => [string, JsonObject]>([
      ...Array.from({ length: 7 }, () => (): [string, JsonObject] => [
        "agent",
        action(),
      ]),
      () => ["jobs", job()],
      () =>
        restricted
          ? [
              "observe",
              {
                ...selector(),
                ...pick([{ image: false }, { quality: "glance" }, {}]),
              },
            ]
          : ["look", { ...selector(), quality: "low" }],
      () =>
        restricted
          ? ["agent", action()]
          : [
              "player",
              {
                action: pick(["get_info", "get_tags", "get_location"]),
                ...selector(),
              },
            ],
      () =>
        restricted
          ? ["agent", action()]
          : [
              "sequence",
              seq(
                ...Array.from({ length: 1 + upTo(3) }, () =>
                  step(
                    "agent",
                    action(),
                    next() < 0.5 ? { on_error: "continue" } : {}
                  )
                )
              ),
            ],
    ])();
    const [name] = call;
    let [, args] = call;
    if (next() < 0.25) args = mutate(args, next, pick);
    const waits = name === "agent" && next() < 0.3 && !("steps" in args);
    if (
      waits &&
      !["list", "release", "status", "inventory"].includes(
        args["action"] as string
      )
    )
      args = {
        ...args,
        request_id: `r${upTo(9)}`,
        wait_ms: pick([0, 20, 900]),
      };
    const trouble = upTo(2 ** 31);
    const when = upTo(5);
    const script: Script = (_task, nth) => {
      if (drops) return nth === when ? { drop: true } : undefined;
      const luck = random(trouble + nth * 7919)();
      if (luck > 0.12) return undefined;
      return luck < 0.03
        ? { detailUnavailable: true }
        : luck < 0.06
          ? refuse("interrupted", { notStarted: true })
          : refuse(
              ["CONTROL_IN_USE", "é", "Unknown item"][
                Math.floor(luck * 1000) % 3
              ]!
            );
    };
    out.push({
      who,
      tool: name,
      args,
      expect: "same",
      ...(next() < 0.35 ? { script } : {}),
      ...pick<Partial<Case>>([
        { before: ({ pack }) => pack.world.expireLeases() },
        // Something else can still run when the call comes, or nothing.
        {},
        ...Array.from({ length: 5 }, () => ({
          before: ({ pack }: Side) => pack.world.calm(),
        })),
      ]),
    });
  }
  return out;
}

// ── Policies ───────────────────────────────────────────────────────────────

/** What a player token allows, near and beyond each limit. */
const playerInputs: JsonObject[] = [
  ...[
    "status",
    "stop",
    "respawn",
    "place",
    "jump",
    "mine",
    "shoot",
    "interact",
    "attack",
    "block",
    "turn",
    "move",
    "equip",
    "use",
    "wait",
    "craft",
    "chat",
    "batch",
    "create",
    "navigate",
    "list",
    "constructor",
  ].map((action) => ({ action })),
  { action: "status", action_id: "a" },
  ...[true, false, 1, null].map((jump) => ({ action: "place", jump })),
  ...[
    "minecraft:a",
    "minecraft:",
    "a",
    "minecraft:A",
    `minecraft:${"a".repeat(80)}`,
    `minecraft:${"a".repeat(81)}`,
    5,
  ].flatMap((if_block) => [
    { action: "interact", if_block },
    { action: "interact", if_block, if_open: true },
    { action: "interact", if_block, if_open: "yes" },
    { action: "interact", if_block, if_entity: "pig" },
  ]),
  ...["pig", "player", "minecraft:pig", "", "a".repeat(81)].flatMap(
    (if_entity) => [
      { action: "interact", if_entity },
      { action: "interact", if_entity, if_open: false },
    ]
  ),
  ...[...defensiveMobs, "pig", "", 1].map((if_mob) => ({
    action: "attack",
    if_mob,
  })),
  ...[49, 50, 50.5, 3000, 3001, 5000, 5001, 10_000, 10_001, "50"].flatMap(
    (duration_ms) => [
      { action: "block", duration_ms },
      { action: "use", duration_ms },
      { action: "wait", duration_ms },
      { action: "move", duration_ms, forward: 1, strafe: 0, gait: "walk" },
    ]
  ),
  ...[-1, 0, 1.5, 9007199254740991, 9007199254740992, "1"].map((after) => ({
    action: "wait",
    duration_ms: 50,
    after,
  })),
  ...[-181, -180, 0, 180, 180.1, "1"].flatMap((n) => [
    { action: "turn", yaw: n, pitch: 0 },
    { action: "turn", yaw: 0, pitch: n },
  ]),
  ...["walk", "sprint", "sneak", "fly", undefined].map((gait) => ({
    action: "move",
    duration_ms: 50,
    forward: 1,
    strafe: -1,
    ...(gait ? { gait } : {}),
  })),
  ...[
    [0, 0],
    [35, 8],
    [36, 0],
    [0, 9],
    [-1, 0],
    [1.5, 0],
  ].map(([slot, hotbar_slot]) => ({
    action: "equip",
    slot: slot!,
    hotbar_slot: hotbar_slot!,
  })),
  ...[...playerRecipes, "diamond_block", 1].map((recipe) => ({
    action: "craft",
    recipe,
  })),
  ...[
    "hi",
    "",
    " ",
    "\u3000",
    "/op",
    " \t/op",
    "\ufeff/op",
    "a/op",
    "§c",
    "a\nb",
    "x".repeat(160),
    "x".repeat(161),
    "😀".repeat(80),
    "😀".repeat(81),
    5,
  ].map((message) => ({ action: "chat", message })),
  ...[0, 1, 6, 7].map((n) => ({
    action: "batch",
    steps: Array.from({ length: n }, () => ({ action: "jump" })),
  })),
  ...(
    [
      { action: "wait", duration_ms: 50 },
      { action: "status" },
      { action: "jump", agent_id: "p" },
      { action: "jump", wait_ms: 1 },
      { action: "batch", steps: [{ action: "jump" }] },
      1,
      null,
    ] as Json[]
  ).map((step) => ({ action: "batch", steps: [step] })),
];

/** Compares the policies on written, changed and random actions, and on every kind of character. */
async function comparePolicies(): Promise<void> {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const asked: Array<{ player: string; op: string; input: JsonObject }> = [];
  const known = [
    ...playerInputs,
    ...physical,
    ...oddInputs.filter((i) => typeof i["action"] === "string"),
  ];
  const ops = [
    "command",
    "lease",
    "cancel",
    "release",
    "perception",
    "observe",
    "delegate",
    "protect",
    "hunt",
  ];
  for (const input of known) {
    asked.push({ player: "", op: "command", input });
    asked.push({
      player: "",
      op: "command",
      input: { action: "batch", steps: [{ action: "jump" }, input] },
    });
    for (const agent_id of ["p", "q", 5])
      asked.push({ player: "p", op: "command", input: { ...input, agent_id } });
    asked.push({ player: "p", op: "command", input });
  }
  for (const op of ops)
    for (const action of ["status", "jump"])
      asked.push({ player: "p", op, input: { action, agent_id: "p" } });
  for (let i = 0; i < 20_000; i++) {
    const input = {
      ...pick(known),
      ...(next() < 0.9 ? { agent_id: "p" } : {}),
    };
    asked.push({
      player: next() < 0.6 ? "p" : "",
      op: next() < 0.9 ? "command" : pick(ops),
      input: next() < 0.8 ? mutate(input, next, pick) : input,
    });
  }
  // Every character but halves of pairs, which no request can hold.
  for (let c = 0; c < 0x110000; c += c === 0xd7ff ? 0x801 : 1)
    if (
      c < 0x3100 ||
      (c > 0xf000 && c < 0x1e000) ||
      (c > 0xe0000 && c < 0xe0200) ||
      c % 97 === 0
    )
      asked.push({
        player: "p",
        op: "command",
        input: {
          action: "chat",
          agent_id: "p",
          message: `a${String.fromCodePoint(c)}`,
        },
      });
  // A schema lets no step pass that is no object, so there the policies need not agree on the reason.
  const odd = (steps: Json | undefined) =>
    steps !== undefined &&
    (!Array.isArray(steps) ||
      steps.some((s) => !s || typeof s !== "object" || Array.isArray(s)));
  const wanted = asked.map(({ player, op, input }) => {
    const action = input as unknown as AgentInput;
    try {
      const why = player
        ? playerPolicyError(action, player, op as AgentTask["op"])
        : gameplayPolicyError(action);
      return why && odd(input["steps"]) ? "refused" : (why ?? "");
    } catch {
      return "refused";
    }
  });
  const text = asked.map((one) => JSON.stringify(one)).join("\n");
  const got = await withDriver(
    "bridge.parity.agents.main",
    ["agents"],
    async (run) =>
      new TextDecoder()
        .decode(await run(new TextEncoder().encode(text)))
        .split("\n"),
    true
  );
  assert.equal(got.length, asked.length + 1);
  let refused = 0;
  for (const [i, why] of wanted.entries()) {
    if (why) refused++;
    if (why === "refused" && got[i]) continue;
    same(`policy for ${JSON.stringify(asked[i]).slice(0, 300)}`, why, got[i]);
  }
  assert(refused > 5000 && refused < asked.length - 5000);
  console.log(
    `policies: ${asked.length} actions, ${refused} refused by TypeScript`
  );
}

// ── Running ────────────────────────────────────────────────────────────────

const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

interface Lane {
  name: string;
  setup?: PairSetup;
  cases?: Case[];
  /** Runs once the pack is gone. */
  offline?: Case[];
  after?: (pair: Pair) => Promise<void>;
}
const old = (
  capabilities: Setup["capabilities"],
  legacy = false
): PairSetup => ({
  ...(capabilities ? { capabilities } : {}),
  legacy,
});
const lanesOf: Record<Part, () => Lane[]> = {
  access: () => [
    { name: "access", setup: { env: ACCESS_ENV }, after: compareAccess },
    { name: "resources", after: compareResources },
  ],
  actions: () => [
    { name: "actions of an administrator", cases: actionCases(ADMIN, "Ann") },
    { name: "actions of a restricted caller", cases: actionCases(TEAM, "Tim") },
  ],
  control: () => [
    { name: "control", cases: controlCases, after: compareRenewals },
    {
      name: "together",
      setup: {
        env: {
          MCP_AGENT_CREDENTIALS:
            '{"team":{"token":"parity-team","max_agents":64},"other":{"token":"parity-other"}}',
        },
      },
      after: compareTogether,
    },
  ],
  policies: () => [],
  views: () => [{ name: "views and selectors", cases: viewCases }],
  jobs: () => [
    { name: "jobs of an administrator", cases: jobCases(ADMIN, "Ann") },
    { name: "jobs of a restricted caller", cases: jobCases(TEAM, "Tim") },
    { name: "owners of jobs", cases: jobOwnerCases },
  ],
  lost: () => [
    ...silentCases.map((cases, i): Lane => ({
      name: `lost answer ${i + 1}`,
      cases,
    })),
    { name: "trouble for an administrator", cases: troubleCases(ADMIN) },
    { name: "trouble for a restricted caller", cases: troubleCases(TEAM) },
    { name: "clients that hang up", cases: hangUpCases },
    { name: "restricted clients that hang up", cases: teamHangUpCases },
    { name: "looks whose client hangs up", cases: lookHangUpCases },
    { name: "large tasks", cases: sizeCases() },
    {
      name: "a pack without reports",
      setup: old({ agentEvents: false }),
      cases: oldPackCases(ADMIN),
    },
    {
      name: "a pack without managed players",
      setup: old({ simulatedPlayer: false }),
      cases: noPlayersCases,
    },
    {
      name: "the oldest pack",
      setup: old(undefined, true),
      cases: noPlayersCases,
    },
    {
      name: "an old pack with managed players",
      setup: old({ simulatedPlayer: true }, true),
      cases: oldPackCases(TEAM),
    },
    { name: "no pack", cases: [create(ADMIN, "Ann")], offline: offlineCases },
  ],
  lists: () => [{ name: "lists", after: compareLists }],
  random: () =>
    [0, 1, 2, 3, 4, 5].map((i): Lane => ({
      name: `random calls ${i + 1}`,
      setup: i === 4 ? old({ agentEvents: false }) : {},
      cases: randomCases(i > 3 ? 100 : 160, seed * 100 + i, i === 5).map((c) =>
        // Without reports, a bridge asks as often as the time allows.
        i === 4 ? { ...c, manyLooks: true } : c
      ),
    })),
};

async function runPart(part: Part, executable: string): Promise<boolean> {
  // The TypeScript bridge logs every connection.
  const { error } = console;
  console.error = () => {};
  const lanes = lanesOf[part]().filter(
    ({ name }) => !only || name.includes(only)
  );
  // One at a time and before any call, because a free port that a bridge is about to use could go to
  // another bridge or to a call.
  const pairs: Pair[] = [];
  for (const lane of lanes) pairs.push(await startPair(executable, lane.setup));
  await Promise.all(
    lanes.map(async (lane, i) => {
      const pair = pairs[i]!;
      try {
        if (part === "random")
          for (const { pack } of [pair.ts, pair.blood]) {
            // Only a call may change who owns a player, not the time.
            pack.world.finishesJobs = true;
            pack.world.renewsAll = true;
            pack.world.leaseMs = Infinity;
          }
        if (lane.cases) await compare(pair, lane.name, lane.cases);
        await lane.after?.(pair);
        if (lane.offline) {
          for (const { pack } of [pair.ts, pair.blood]) {
            await pack.stop();
            pack.settle = () => Promise.resolve();
          }
          await compare(pair, `${lane.name}, afterwards`, lane.offline);
        }
      } catch (problem) {
        fail(
          `${lane.name}\n${String((problem as Error).stack).slice(0, 2500)}`
        );
      }
      await pair.stop();
    })
  );
  const alone = async (name: string, work: () => Promise<void>) => {
    if (only && !name.includes(only)) return;
    await work().catch((problem: unknown) =>
      fail(`${name}\n${String((problem as Error).stack).slice(0, 2500)}`)
    );
    console.log(`${name}: compared`);
  };
  if (part === "access") {
    await alone("settings", () => compareSettings(executable));
    await alone("profile names", () => compareProfileNames(executable));
  }
  if (part === "policies") await alone("policies", comparePolicies);
  if (part === "control")
    await alone("idle controllers", () => compareIdle(executable));
  if (part === "lost")
    await alone("restarts", () => compareRestarts(executable));
  console.error = error;
  console.log(`\nKnown differences in part ${part}:`);
  for (const [name, { reason, parts }] of Object.entries(KNOWN)) {
    const count = seenKnown.get(name) ?? 0;
    if (count) console.log(`- ${name} (${count}): ${reason}`);
    if (count && !parts.includes(part))
      fail(`Known difference ${name} is new in part ${part}`);
    // Which random calls come up depends on the seed.
    if (!count && parts.includes(part) && part !== "random" && !only)
      fail(`Known difference ${name} no longer occurs in ${part}`);
  }
  console.log(
    `\n${part}, seed ${seed}: ${checks} comparisons (${kinds.success} calls succeed, ${kinds.failure} fail, ${kinds.invalid} invalid, ${kinds.refused} refused on TypeScript), ${tasksCompared} tasks, ${failures} mismatches`
  );
  return failures === 0;
}

const executable = resolve(
  process.argv.slice(2).find((a) => !a.startsWith("--")) ??
    resolve(import.meta.dir, "../bridge")
);
const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
if (chosen) {
  const part = PARTS.find((p) => p === chosen);
  assert(part, `no part ${chosen}`);
  process.exit((await runPart(part, executable)) ? 0 : 1);
}
const codes = await Promise.all(
  PARTS.map(async (part) => {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        executable,
        `--part=${part}`,
        `--seed=${seed}`,
      ],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    console.log(`${out}${err}`.trimEnd());
    return code;
  })
);
for (const line of OTHER_DIFFERENCES) console.log(`- ${line}`);
process.exit(codes.every((code) => code === 0) ? 0 : 1);
