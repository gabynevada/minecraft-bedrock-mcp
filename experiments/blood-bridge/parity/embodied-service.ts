/**
 * Compares the tool `embodied_agent` with the TypeScript bridge, without Minecraft and without the
 * real decision service.
 *
 *     bun parity/embodied-service.ts [--part=NAME] [--seed=1] [--only=TEXT] [--bridge=PATH] [--verbose]
 *
 * Both bridges play the same scenes (embodied-plays.ts), each with a simulated pack and world of its
 * own (embodied-stage.ts), a fake decision service and a directory for memories. Every result, every
 * task for the pack, every question to the service with its picture, and every memory file must be
 * equal, character by character and in the same order. embodied.ts compares the decisions; this is
 * about threads, calls that exclude each other, stops, lost connections and what else a run survives.
 *
 * What happens goes by the number of looks and actions. Only times differ between two runs. Each is
 * checked for being plausible and then replaced.
 *
 * Every accepted difference is in KNOWN with its reason. One that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTask } from "../../../src/agent/protocol.js";
import type { Task } from "../../../src/transport/pack-bridge.js";
import {
  ADMIN,
  as,
  ask,
  both,
  type Pair,
  type Side,
  startPair,
  TEAM,
  type Who,
} from "./agent-bridges.js";
import { difference, hideReceipts, keptResult } from "./delivery.js";
import {
  type Actor,
  calls,
  type EmbodiedScene,
  losses,
  randomRun,
  timeOver,
  troubles,
  usual,
} from "./embodied-plays.js";
import { EmbodiedWorld, type Stage } from "./embodied-stage.js";
import { decodePng, option, withExecutable } from "./harness.js";
import { FakeJev, type Question, reply } from "./jev-service.js";
import type { Json, JsonObject } from "./two-bridges.js";

const PARTS = [
  "usual",
  "troubles",
  "calls",
  "losses",
  "random",
  "many",
  "home",
];
const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const verbose = process.argv.includes("--verbose");

const KNOWN: Record<string, { parts: string[]; reason: string }> = {
  lastQuestion: {
    parts: ["many"],
    reason:
      "When the time of a run ends during a question, the timers of the run and of the question ring within the same millisecond, in either order. If that of the question comes first, the question counts as stale. This is a matter of luck in both languages, and changes nothing but that number.",
  },
};
const seenKnown = new Map<string, number>();
const note = (name: string) =>
  void seenKnown.set(name, (seenKnown.get(name) ?? 0) + 1);

/** How much of a mismatch is shown. */
const LONGEST = verbose ? 4000 : 1200;

let failures = 0;
const totals = { scenes: 0, tasks: 0, questions: 0, results: 0, files: 0 };
function fail(text: string): void {
  failures++;
  process.stderr.write(`\nMISMATCH ${text}\n`);
}

// ── The fake service ───────────────────────────────────────────────────────

/** For each key, where its questions go. */
const services = new Map<string, FakeJev>();
const plainFetch = globalThis.fetch;
/**
 * The ports of bridges that started again. TypeScript does so in this process, where the old bridge
 * still answers on connections that were kept. The end of a real process ends them.
 */
const restarted = new Set<string>();
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith("https://api.typesafe.ai/"))
      return plainFetch(
        input as string,
        restarted.has(new URL(url).port) ? { ...init, keepalive: false } : init
      );
    const key = new Headers(init?.headers).get("authorization")!.slice(7);
    const { port } = services.get(key)!;
    return plainFetch(`http://127.0.0.1:${port}/v1/systemone`, init);
  },
  plainFetch
);

/** The name of the character that a question is about. Goals ask in other words. */
const GOAL = "a goal";
const askerOf = (state: JsonObject): string =>
  (state["observed"] as { view: { name: string } } | undefined)?.view.name ??
  GOAL;

// ── Comparable records ─────────────────────────────────────────────────────

const SECRETS = /parity-key|parity-admin|parity-team|SECRET-IN-BODY/;
const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
const MOMENTS = new Set([
  "started_at",
  "observed_at",
  "strategy_started_at",
  "at",
  "now",
]);
const SPANS = new Set(["elapsed_ms", "decision_ms", "durationMs"]);

/** Replaces what differs from run to run: times, once they are checked, and random names. */
class Cleaner {
  private readonly ids = new Map<string, string>();
  constructor(private readonly since: number) {}

  private time(key: string, v: number): Json {
    const now = Date.now();
    if (SPANS.has(key)) {
      assert(v >= 0 && v <= 60_000, `odd ${key} ${v}`);
      return "SPAN";
    }
    if (MOMENTS.has(key) && v > 1e12) {
      assert(v >= this.since - 2 && v <= now + 2, `odd ${key} ${v}`);
      return "NOW";
    }
    if (key === "expires") {
      assert(v >= this.since + 8990 && v <= now + 9002, `odd expiry ${v}`);
      return "LATER";
    }
    return v;
  }

  plain(value: Json): Json {
    if (Array.isArray(value)) return value.map((v) => this.plain(v));
    if (typeof value === "string" && value.startsWith("iVBOR")) {
      // The two encoders pack the same picture differently.
      const { width, height, pixels } = decodePng(Buffer.from(value, "base64"));
      return `PNG ${width}x${height} ${Bun.hash(pixels)}`;
    }
    if (typeof value !== "object" || !value) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [
        key,
        typeof v === "number" ? this.time(key, v) : this.plain(v),
      ])
    );
  }

  text(value: Json): string {
    return JSON.stringify(this.plain(value)).replace(UUID, (id) => {
      if (!this.ids.has(id)) this.ids.set(id, `ID${this.ids.size}`);
      return this.ids.get(id)!;
    });
  }
}

const byName = (value: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(value).sort(([x], [y]) => (x < y ? -1 : 1))
  );

interface Told {
  results: string[];
  tasks: string[];
  questions: string[];
  files: string[];
  took: number;
}

/** A renewal of a lease comes from a timer, and how often an action is looked after is luck. */
const isCounted = (task: Task): task is AgentTask =>
  task.type === "agentOp" &&
  task.op !== "lease" &&
  !(task.input.action === "status" && task.input.action_id !== undefined);

const worldOf = (side: Side) => side.pack.world as EmbodiedWorld;

// ── Calls ──────────────────────────────────────────────────────────────────

async function readKept(side: Side, who: Who, index: string) {
  const read = async (uri: string) => {
    const { body } = await ask(side, who, "resources/read", `"uri":"${uri}",`);
    const { contents } = body["result"] as unknown as {
      contents: Array<{ text: string }>;
    };
    return contents[0]!.text;
  };
  let text = "";
  const { first } = JSON.parse(await read(index)) as { first: string };
  for (let next: string | null = first; next;) {
    const page = JSON.parse(await read(next)) as {
      chunk: string;
      next: string | null;
    };
    text += page.chunk;
    next = page.next;
  }
  return JSON.parse(text) as JsonObject;
}

/** Calls a tool and returns its whole result object, or what refused it. */
async function call(
  side: Side,
  who: Who,
  name: string,
  args: JsonObject,
  signal?: AbortSignal
): Promise<JsonObject> {
  const { status, body } = await ask(
    side,
    who,
    "tools/call",
    `"name":"${name}","arguments":${JSON.stringify(args)},`,
    signal ? { signal } : {}
  );
  const result = body["result"] as unknown as
    | { structuredContent?: JsonObject; content: Array<{ text: string }> }
    | undefined;
  if (!result) return { refused: status, body };
  if (!result.structuredContent) {
    // The wording differs. Both must refuse the same arguments, and send nothing.
    const start = `Input validation error: Invalid arguments for tool ${name}: `;
    assert(result.content[0]!.text.startsWith(start), result.content[0]!.text);
    return { invalid: true };
  }
  const envelope = result.structuredContent;
  assert.equal(result.content[0]!.text, JSON.stringify(envelope));
  const kept = keptResult(envelope);
  return kept ? readKept(side, who, kept.uri) : envelope;
}

// ── Playing a scene ────────────────────────────────────────────────────────

interface Lane {
  pair: Pair;
  jevs: [FakeJev, FakeJev];
  dirs: [string, string];
}
const sideOf = (lane: Lane, side: Side): 0 | 1 =>
  side === lane.pair.ts ? 0 : 1;
/** The questions that a side heard about a character, by its name. */
const heard = new WeakMap<FakeJev, Map<string, JsonObject[]>>();

const desksOf = new WeakMap<FakeJev, Map<string, EmbodiedScene>>();

/** Lets a service answer the questions of scenes that run at once. */
function serve(jev: FakeJev, desks: Map<string, EmbodiedScene>): void {
  const all = new Map<string, JsonObject[]>();
  heard.set(jev, all);
  desksOf.set(jev, desks);
  jev.answer = async ({ body }) => {
    const parsed = JSON.parse(body) as JsonObject;
    const { questions } = parsed as unknown as {
      questions: Record<string, Question>;
    };
    const state = stateOf(parsed);
    const name = askerOf(state);
    const own = all.get(name) ?? [];
    all.set(name, own);
    own.push(parsed);
    const service = desks.get(name)?.service;
    if (!service) return reply({ status: 500 }, questions);
    const answer = service({
      n: own.length,
      options: Object.keys(Object.values(questions)[0]!.criteria),
      state,
    });
    if (answer.late) await Bun.sleep(answer.late);
    return reply(answer, questions);
  };
}
/** The state in a question. Beside a picture it has a name of its own. */
function stateOf(body: JsonObject): JsonObject {
  const state = body["state"] as JsonObject;
  return (state["observation"] as JsonObject | undefined) ?? state;
}

class Player implements Actor {
  readonly results: JsonObject[] = [];
  readonly stage: Stage;
  agent = "";
  /** Milliseconds that a bridge took to stop and start. */
  restarting = 0;
  constructor(
    private readonly lane: Lane,
    private readonly side: Side,
    private readonly scene: EmbodiedScene,
    readonly name: string
  ) {
    this.stage = worldOf(side).begins(name, scene.play ?? {});
    for (const m of worldOf(side).agents.values())
      if (m.name === name) this.agent = m.identity;
  }
  private get at(): 0 | 1 {
    return sideOf(this.lane, this.side);
  }
  private named(args: JsonObject): JsonObject {
    const plain = JSON.stringify(args).replaceAll("AGENT", this.agent);
    const named = JSON.parse(plain) as JsonObject;
    // Requests of all scenes of a bridge share their names.
    const id = named["request_id"];
    return typeof id === "string" && /^\w+$/.test(id)
      ? { ...named, request_id: `${this.name}-${id}` }
      : named;
  }
  async tool(args: JsonObject, who?: "team"): Promise<JsonObject> {
    const place = this.results.push({}) - 1;
    const got = await call(
      this.side,
      who === "team" ? TEAM : ADMIN,
      "embodied_agent",
      this.named(args)
    );
    const { agents } = (got["data"] ?? {}) as { agents?: JsonObject[] };
    // Other scenes play too.
    if (agents)
      got["data"] = {
        agents: agents.filter((a) => a["agent_id"] === this.agent),
      };
    // Calls that wait at the same time are told in the order in which they began.
    this.results[place] = { args, got };
    return got;
  }
  start(more: JsonObject = {}): Promise<JsonObject> {
    return this.tool({
      action: "start",
      agent_id: "AGENT",
      ...this.scene.plan,
      ...more,
    });
  }
  async ended(): Promise<JsonObject> {
    for (let i = 0; i < 4000; i++) {
      const got = await call(this.side, ADMIN, "embodied_agent", {
        action: "status",
        agent_id: this.agent,
      });
      const data = got["data"] as JsonObject | undefined;
      if (got["success"] !== true || (data && "result" in data)) {
        this.results.push({ name: "ended", got });
        return got;
      }
      await Bun.sleep(10);
    }
    throw new Error(
      `the run did not end on ${this.side.name}: ${this.asked()} questions, ${this.stage.looks} looks, ${this.stage.acts} actions`
    );
  }
  async leave(args: JsonObject, when: () => boolean, ms = 0): Promise<void> {
    const client = new AbortController();
    const pending = call(
      this.side,
      ADMIN,
      "embodied_agent",
      this.named(args),
      client.signal
    ).then(
      () => "answered",
      () => "left"
    );
    await this.until(when);
    await Bun.sleep(ms);
    client.abort();
    this.results.push({ name: "leave", how: await pending });
  }
  async until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 5000; i++) {
      if (done()) return;
      await Bun.sleep(2);
    }
    throw new Error(
      `waited in vain after ${this.stage.looks} looks, ${this.stage.acts} actions and ${this.asked()} questions`
    );
  }
  async sleep(ms: number): Promise<void> {
    await Bun.sleep(ms);
  }
  asked(): number {
    return heard.get(this.lane.jevs[this.at])!.get(this.name)?.length ?? 0;
  }
  drop(): Promise<void> {
    return this.side.pack.drop().then(() => this.side.pack.settle());
  }
  async restartWorld(): Promise<void> {
    await this.side.pack.restartWorld("next-world");
    await this.side.pack.settle();
  }
  async restartBridge(): Promise<void> {
    const begun = Date.now();
    await this.side.stop();
    // The TypeScript bridge reads this setting when it is made.
    process.env["JEV_MEMORY_DIR"] = this.lane.dirs[0];
    restarted.add(`${this.side.packPort}`).add(`${this.side.port}`);
    await this.side.start();
    await this.side.pack.settle();
    this.restarting += Date.now() - begun;
  }
  async other(args: JsonObject): Promise<JsonObject> {
    const got = await call(this.side, as(ADMIN, "somebody"), "agent", args);
    this.results.push({ name: "agent", args, got });
    return got;
  }
  get file(): string {
    const hash = new Bun.CryptoHasher("sha256")
      .update(this.agent)
      .digest("hex");
    return join(this.lane.dirs[this.at], `hosted-${hash}.json`);
  }
  memory(text: string): void {
    mkdirSync(this.lane.dirs[this.at], { recursive: true });
    writeFileSync(this.file, text);
  }
}

const running = async (a: Actor) => {
  await a.start();
  await a.ended();
};

/** Plays scenes at once and collects what the side did. */
async function play(
  lane: Lane,
  side: Side,
  scenes: EmbodiedScene[],
  round: string
): Promise<Told[]> {
  const names = scenes.map((_, i) => `E${round}x${i}`);
  for (const [i, scene] of scenes.entries()) {
    if (scene.isNew) continue;
    const made = await call(side, ADMIN, "agent", {
      action: "create",
      name: names[i]!,
    });
    assert.equal(made["success"], true, JSON.stringify(made));
  }
  await call(side, ADMIN, "agent", { action: "release" });
  const jev = lane.jevs[sideOf(lane, side)];
  serve(jev, new Map(scenes.map((s, i) => [names[i]!, s])));
  const players = scenes.map((s, i) => new Player(lane, side, s, names[i]!));
  await side.pack.settle();
  side.pack.seen.length = 0;
  const since = Date.now();
  const took: number[] = [];
  await Promise.all(
    players.map(async (p, i) => {
      await (scenes[i]!.drive ?? running)(p);
      took[i] = Date.now() - since - p.restarting;
    })
  );
  await side.pack.settle();
  const seen = side.pack.seen.splice(0).filter(({ task }) => isCounted(task));
  const ids = seen.map(({ task }) => task.id);
  const told = players.map((p, i): Told => {
    const clean = new Cleaner(since);
    const plain = (value: Json) =>
      clean.text(value).replaceAll(names[i]!, "PIP");
    assert.doesNotMatch(
      JSON.stringify(p.results),
      SECRETS,
      `${side.name} shows a secret`
    );
    const files = readFiles(lane.dirs[sideOf(lane, side)], p.file);
    return {
      results: p.results.map((r) => plain(hideReceipts(r, ids))),
      tasks: seen
        .filter(
          ({ task }) =>
            players.length === 1 ||
            [p.agent, names[i]!].includes((task as AgentTask).identity)
        )
        .map(({ task }) => {
          const { id: _id, ...rest } = structuredClone(
            task
          ) as unknown as JsonObject;
          // The pack reads these by name, but compares the text of an action.
          rest["access"] = byName(rest["access"] as JsonObject);
          return plain(byName(rest));
        }),
      questions: (heard.get(jev)!.get(names[i]!) ?? []).map(plain),
      files: files.map(([mode, text]) => {
        assert.doesNotMatch(text, SECRETS);
        // A damaged file stays as it is.
        const read = text.endsWith("}") ? (JSON.parse(text) as Json) : text;
        return `${mode} ${plain(read)}`;
      }),
      took: took[i]!,
    };
  });
  // Later scenes need room for characters of their own.
  for (const p of players)
    if (p.agent)
      await call(side, ADMIN, "agent", { action: "remove", agent_id: p.agent });
  return told;
}

/** The memory of a character, and anything that was left beside it. */
function readFiles(dir: string, file: string): Array<[string, string]> {
  const names = (() => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  })();
  return names
    .map((name) => join(dir, name))
    .filter((path) => path.startsWith(file))
    .map((path) => [
      (statSync(path).mode & 0o777).toString(8),
      readFileSync(path, "utf8"),
    ]);
}

const LEEWAY = 500;
const SHARE = 0.15;
function compareTold(scene: EmbodiedScene, ts: Told, blood: Told): void {
  const all = [...ts.results, ...ts.tasks].join("\n");
  if (verbose)
    console.log(
      [...ts.tasks, ...ts.questions].map((t) => t.slice(0, 700)).join("\n")
    );
  assert(
    all.includes(scene.says),
    `TypeScript never says ${scene.says}\n  ${ts.results.join("\n  ").slice(-LONGEST)}`
  );
  if (scene === timeOver) {
    const stale = /"stale":[01]/;
    const [a, b] = [ts, blood].map(
      ({ results }) => stale.exec(results[1]!)?.[0]
    );
    assert(a && b, `odd numbers of stale questions: ${a} and ${b}`);
    if (a !== b) note("lastQuestion");
    blood.results[1] = blood.results[1]!.replace(stale, a);
  }
  for (const part of ["results", "questions", "tasks", "files"] as const) {
    const [a, b] = [ts[part], blood[part]];
    const i = a.findIndex((text, at) => text !== b[at]);
    if (i >= 0 || a.length !== b.length) {
      const at = i < 0 ? a.length : i;
      throw new Error(
        `${part} ${at} of ${a.length} and ${b.length}${difference(a[at], b[at])}`
      );
    }
  }
  const most = LEEWAY + SHARE * ts.took;
  assert(
    Math.abs(ts.took - blood.took) < most,
    `took ${blood.took} ms, not ${ts.took} ms`
  );
}

let rounds = 0;
/** Plays scenes at once on both sides. */
async function compareScenes(
  lane: Lane,
  scenes: EmbodiedScene[]
): Promise<void> {
  const label = scenes.map((s) => s.name).join(" + ");
  const round = `${++rounds}`;
  if (verbose) console.log(`${label}..`);
  try {
    const [ts, blood] = await both(lane.pair, (side) =>
      play(lane, side, scenes, round)
    );
    for (const [i, scene] of scenes.entries()) {
      const a = ts![i]!;
      totals.scenes++;
      totals.tasks += a.tasks.length;
      totals.questions += a.questions.length;
      totals.results += a.results.length;
      totals.files += a.files.length;
      try {
        compareTold(scene, a, blood![i]!);
      } catch (error) {
        fail(
          `${label}: ${scene.name}\n${(error as Error).message.slice(0, LONGEST)}`
        );
      }
    }
  } catch (error) {
    fail(`${label}\n${String((error as Error).stack).slice(0, LONGEST)}`);
  }
}

// ── Lanes ──────────────────────────────────────────────────────────────────

let lanesMade = 0;
const temp = mkdtempSync(join(tmpdir(), "embodied-service-"));

/** Starts both bridges with a fake service and a directory each. */
interface LaneSettings {
  hasKey?: boolean;
  env?: Record<string, string>;
  bloodEnv?: Record<string, string>;
}
async function openLane(
  executable: string,
  { hasKey = true, env, bloodEnv }: LaneSettings = {}
): Promise<Lane> {
  const jevs: Lane["jevs"] = [await FakeJev.start(), await FakeJev.start()];
  const n = lanesMade++;
  const key = `parity-key-${n}`;
  services.set(`${key}-ts`, jevs[0]);
  services.set(`${key}-blood`, jevs[1]);
  // One directory above does not exist yet either.
  const dirs: Lane["dirs"] = [
    join(temp, `ts${n}`, "players"),
    join(temp, `blood${n}`, "players"),
  ];
  const pair = await startPair(executable, {
    env: {
      TYPESAFE_API_KEY: hasKey ? `${key}-ts` : "",
      TYPESAFE_MODEL: "",
      JEV_MEMORY_DIR: dirs[0],
      ...env,
    },
    bloodEnv: {
      TYPESAFE_API_KEY: hasKey ? `${key}-blood` : "",
      JEV_MEMORY_DIR: dirs[1],
      PARITY_JEV_URL: `http://127.0.0.1:${jevs[1].port}/v1/systemone`,
      ...bloodEnv,
    },
    world: (generation) => new EmbodiedWorld(generation),
  });
  return { pair, jevs, dirs };
}

async function closeLane({ pair, jevs }: Lane): Promise<void> {
  await pair.stop();
  assert.doesNotMatch(pair.log.join(""), SECRETS, "Blood prints a secret");
  for (const jev of jevs) jev.stop();
}

async function inLanes(
  executable: string,
  plan: EmbodiedScene[][][]
): Promise<void> {
  const lanes: Lane[] = [];
  for (const _ of plan) lanes.push(await openLane(executable));
  // A bridge that stops while it still reads the certificates waits for them.
  await Bun.sleep(1000);
  await Promise.all(
    lanes.map(async (lane, i) => {
      for (const scenes of plan[i]!) await compareScenes(lane, scenes);
      await closeLane(lane);
    })
  );
}

/** Spreads scenes over some lanes, in which they run one after the other. */
function spread(scenes: EmbodiedScene[], lanes: number): EmbodiedScene[][][] {
  const wanted = scenes.filter(({ name }) => !only || name.includes(only));
  const out: EmbodiedScene[][][] = Array.from({ length: lanes }, () => []);
  wanted.forEach((scene, i) => out[i % lanes]!.push([scene]));
  return out.filter((lane) => lane.length);
}

// ── Many at once, and the ends of a bridge ─────────────────────────────────

/** Runs a check of its own, and reports what goes wrong. */
async function check(name: string, work: () => Promise<void>): Promise<void> {
  if (only && !name.includes(only)) return;
  if (verbose) console.log(`${name}..`);
  await work().catch((error: unknown) =>
    fail(`${name}\n${String((error as Error).stack).slice(0, LONGEST)}`)
  );
}

async function withLane(
  executable: string,
  settings: LaneSettings,
  work: (lane: Lane) => Promise<void>
): Promise<void> {
  const lane = await openLane(executable, settings);
  await Bun.sleep(500);
  await work(lane);
  await closeLane(lane);
}

/** Makes characters that nobody owns, and gives them their scenes. */
async function cast(lane: Lane, side: Side, scenes: EmbodiedScene[]) {
  const names = scenes.map((_, i) => `Many${i}`);
  for (const name of names)
    await call(side, ADMIN, "agent", { action: "create", name });
  await call(side, ADMIN, "agent", { action: "release" });
  const jev = lane.jevs[sideOf(lane, side)];
  serve(jev, new Map(scenes.map((s, i) => [names[i]!, s])));
  return scenes.map((s, i) => new Player(lane, side, s, names[i]!));
}

const slowly = (plan: JsonObject, ms: number): EmbodiedScene => ({
  name: "asks a slow service",
  plan: { self_defense: false, objective: "explore", ...plan },
  service: () => ({ pick: { action: "scan_left" }, late: ms }),
  says: "",
});

async function compareMany(executable: string): Promise<void> {
  await check("runs at once", async () => {
    // More would only wait for each other's turn, and then time decides.
    const round = (n: number) =>
      Array.from({ length: 4 }, (_, i) => {
        const run = randomRun(seed * 1000 + 500 + n + i);
        // They would hear each other, sooner or later.
        return { ...run, plan: { ...run.plan, cooperate: false } };
      });
    await inLanes(
      executable,
      [0, 1].map((lane) => [0, 1, 2].map((n) => round(lane * 40 + n * 10)))
    );
  });
  await check("time that ends in a question", () =>
    withLane(executable, {}, async (lane) => {
      for (let i = 0; i < 12 && !seenKnown.has("lastQuestion"); i++)
        await compareScenes(
          lane,
          Array.from({ length: 4 }, () => timeOver)
        );
    })
  );
  await check("goals and runs share four turns", () =>
    withLane(executable, {}, async (lane) => {
      const told = await both(lane.pair, async (side) => {
        const jev = lane.jevs[sideOf(lane, side)];
        const players = await cast(
          lane,
          side,
          Array.from({ length: 6 }, () => slowly({ max_actions: 2 }, 250))
        );
        await call(side, ADMIN, "agent", { action: "create", name: "Goal" });
        // The service answers to the goal as slowly.
        desksOf.get(jev)!.set(GOAL, {
          ...slowly({}, 0),
          service: () => ({ pick: {}, late: 250 }),
        });
        const since = Date.now();
        const clean = new Cleaner(since);
        const begun = await call(side, ADMIN, "agent_goal", {
          action: "start",
          request_id: "beside",
          agent: "Goal",
          decision: "jev",
          goal: { type: "follow", entity_id: "-1" },
        });
        await Promise.all(players.map((p) => p.start()));
        await Promise.all(players.map((p) => p.ended()));
        const id = (begun["data"] as JsonObject)["goal_id"] as string;
        const end = await call(side, ADMIN, "agent_goal", {
          action: "wait",
          goal_id: id,
        });
        const { state, reason } = end["data"] as {
          state: string;
          reason: string;
        };
        return {
          most: Math.max(...[...jev.open.values()].map((o) => o.most)),
          text: clean.text([
            { state, reason },
            ...players.map(({ results }, i) =>
              JSON.parse(JSON.stringify(results).replaceAll(`Many${i}`, "PIP"))
            ),
          ] as Json),
          asked: players.map((p) => p.asked()),
        };
      });
      const [ts, blood] = told;
      assert.equal(ts!.most, 4, "TypeScript does not use its four turns");
      assert.equal(blood!.most, 4);
      assert.deepEqual(blood!.asked, ts!.asked);
      assert.equal(blood!.text, ts!.text, difference(ts!.text, blood!.text));
    })
  );
  await check("no key", () =>
    withLane(executable, { hasKey: false }, async (lane) => {
      const plan = { self_defense: false, objective: "explore" };
      await compareScenes(lane, [
        {
          name: "begins without a key",
          plan,
          drive: async (a) => {
            await a.start();
            await a.tool({ ...plan, action: "create", name: a.name });
            await a.start({ max_model_calls: 0 });
            await a.ended();
          },
          says: "TYPESAFE_API_KEY_REQUIRED",
        },
      ]);
    })
  );
  await check("profiles that cannot be played", () =>
    withLane(executable, {}, async (lane) => {
      const told = await both(lane.pair, async (side) => {
        const out: JsonObject[] = [];
        for (const profile of ["builder", "idle"])
          out.push(
            await call(
              side,
              { ...as(ADMIN, profile), profile },
              "embodied_agent",
              { action: "create", name: "Nobody", max_model_calls: 0 }
            )
          );
        return JSON.stringify(out);
      });
      assert.match(told[0]!, /PLAYER_MODE_UNAVAILABLE.*AGENT_DISABLED/);
      assert.equal(told[1], told[0]);
    })
  );
  await check("the service cannot be reached", () =>
    withLane(executable, {}, async (lane) => {
      for (const jev of lane.jevs) jev.stop();
      await compareScenes(lane, [
        {
          name: "asks nobody",
          plan: { self_defense: false, objective: "explore" },
          says: "JEV_TRANSPORT_ERROR",
        },
      ]);
    })
  );
  await check("a full list", () => compareFull(executable));
  await check("as many runs as there may be", () => compareCrowd(executable));
  await check("stops during runs", () => compareStops(executable));
}

/** So many runs that are stuck in a look must not hold up anything else. */
async function compareCrowd(executable: string): Promise<void> {
  await withLane(executable, {}, async (lane) => {
    const told = await both(lane.pair, async (side) => {
      const players = await cast(
        lane,
        side,
        Array.from({ length: 62 }, () => ({
          ...slowly({}, 0),
          play: {
            // The first look belongs to the call that begins the run.
            reply: (kind, n) =>
              kind === "look" && n === 2 ? { silent: true } : undefined,
          },
        }))
      );
      await Promise.all(players.map((p) => p.start()));
      await Promise.all(players.map((p) => p.until(() => p.stage.looks === 2)));
      let slowest = 0;
      for (let i = 0; i < 20; i++) {
        const begun = performance.now();
        await call(side, ADMIN, "agent", { action: "status", agent: "Many7" });
        slowest = Math.max(slowest, performance.now() - begun);
      }
      const begun = performance.now();
      await Promise.all(
        players.map((p) => p.tool({ action: "stop", agent_id: "AGENT" }))
      );
      const took = performance.now() - begun;
      await side.pack.settle();
      return {
        slowest,
        took,
        states: players.map(({ results }) =>
          results.map(({ got }) => {
            const { state } = (got as JsonObject)["data"] as JsonObject;
            return state;
          })
        ),
        owners: [...worldOf(side).agents.values()].map(({ owner }) => owner),
      };
    });
    const [ts, blood] = told;
    assert.deepEqual(
      ts!.states,
      ts!.states.map(() => ["running", "stopped"])
    );
    assert.deepEqual(blood!.states, ts!.states);
    assert.deepEqual(blood!.owners, ts!.owners);
    for (const { slowest, took } of told) {
      assert(slowest < 400, `a call took ${slowest} ms beside stuck runs`);
      assert(took < 3000, `stopping took ${took} ms`);
    }
  });
}

/** The oldest player without a run makes room for a new one. */
async function compareFull(executable: string): Promise<void> {
  await withLane(executable, {}, async (lane) => {
    const told = await both(lane.pair, async (side) => {
      const players = await cast(
        lane,
        side,
        Array.from({ length: 66 }, () => slowly({ max_model_calls: 0 }, 0))
      );
      // This one goes on, so it stays.
      const [first, ...rest] = players;
      await first!.tool({
        ...slowly({}, 0).plan,
        action: "start",
        agent_id: "AGENT",
        max_model_calls: 5,
        max_actions: 1000,
      });
      serve(
        lane.jevs[sideOf(lane, side)],
        new Map([[first!.name, slowly({}, 30_000)]])
      );
      for (const p of rest) {
        await p.start();
        await p.ended();
      }
      const list = await call(side, ADMIN, "embodied_agent", {
        action: "list",
      });
      const { agents } = list["data"] as { agents: JsonObject[] };
      return agents.map((a) => a["name"] as string);
    });
    assert.equal(told[0]!.length, 64);
    assert.deepEqual(told[1], told[0]);
    assert(told[0]!.includes("Many0") && !told[0]!.includes("Many1"));
  });
}

/**
 * Without a setting, memories go to the home directory. `main` starts this part with another one, which
 * JavaScript only reads when a process begins.
 */
async function compareHome(executable: string): Promise<void> {
  const homes = [homedir(), join(temp, "blood-home")] as const;
  assert(homes[0].startsWith(tmpdir()), "this must not write to a real home");
  const settings = {
    env: { JEV_MEMORY_DIR: "" },
    bloodEnv: { JEV_MEMORY_DIR: "", HOME: homes[1] },
  };
  await withLane(executable, settings, async (lane) => {
    const told = await both(lane.pair, async (side) => {
      const [p] = await cast(lane, side, [slowly({ max_actions: 1 }, 0)]);
      await p!.start();
      await p!.ended();
      const dir = join(homes[sideOf(lane, side)], ".bedrock-mcp", "players");
      return readdirSync(dir).map((name) => [
        name,
        (statSync(dir).mode & 0o777).toString(8),
        (statSync(join(dir, name)).mode & 0o777).toString(8),
      ]);
    });
    assert.equal(told[0]!.length, 1);
    assert.deepEqual(told[1], told[0]);
  });
}

/** The bridge stops while runs look, act, ask and pause. Actions still get their ends written down. */
async function compareStops(executable: string): Promise<void> {
  const lane = await openLane(executable);
  await Bun.sleep(1000);
  const by = (name: string) => calls.find((s) => s.name === name)!;
  const scenes = [
    by("pauses during a question"),
    by("stops during an action"),
    by("stops during a look"),
    by("its time ends in a pause"),
  ];
  const told = await both(lane.pair, async (side) => {
    const since = Date.now();
    const players = await cast(lane, side, scenes);
    for (const p of players) await p.start({ duration_ms: 60_000 });
    await players[0]!.until(() => players[0]!.asked() === 1);
    await players[1]!.until(() => players[1]!.stage.acts === 1);
    await players[2]!.until(() => players[2]!.stage.looks === 4);
    await players[3]!.tool({ action: "pause", agent_id: "AGENT" });
    const begun = performance.now();
    await side.stop();
    const took = performance.now() - begun;
    const clean = new Cleaner(since);
    return {
      took,
      left: [...worldOf(side).agents.values()].map(({ name, owner }) => [
        name,
        owner,
      ]),
      files: players.map(({ file }) =>
        readFiles(lane.dirs[sideOf(lane, side)], file).map(([mode, text]) => [
          mode,
          clean.text(JSON.parse(text) as Json),
        ])
      ),
    };
  });
  const [ts, blood] = told;
  assert.match(JSON.stringify(ts!.files[1]), /listen.*completed/);
  assert.deepEqual(blood!.files, ts!.files);
  assert.deepEqual(blood!.left, ts!.left);
  assert(ts!.left.every(([, owner]) => owner === ""));
  assert(
    blood!.took < ts!.took + 1000,
    `Blood took ${blood!.took} ms to stop, TypeScript ${ts!.took} ms`
  );
  for (const side of [lane.pair.ts, lane.pair.blood]) await side.pack.stop();
  for (const jev of lane.jevs) jev.stop();
}

async function runPart(part: string, executable: string): Promise<boolean> {
  // The TypeScript bridge logs every connection.
  const { error } = console;
  console.error = () => {};
  const lists: Record<string, EmbodiedScene[]> = {
    usual,
    troubles,
    calls,
    losses,
    random: Array.from({ length: 60 }, (_, i) => randomRun(seed * 1000 + i)),
  };
  if (part === "many") await compareMany(executable);
  else if (part === "home")
    await check("the home directory", () => compareHome(executable));
  else await inLanes(executable, spread(lists[part]!, 3));
  console.error = error;
  for (const [name, { reason, parts }] of Object.entries(KNOWN)) {
    const count = seenKnown.get(name) ?? 0;
    if (count) console.log(`- ${name} (${count}): ${reason}`);
    if (count && !parts.includes(part))
      fail(`Known difference ${name} is new in part ${part}`);
    if (!count && parts.includes(part) && !only)
      fail(`Known difference ${name} no longer occurs in ${part}`);
  }
  console.log(
    `${part}, seed ${seed}: ${totals.scenes} scenes with ${totals.results} results, ${totals.tasks} tasks, ${totals.questions} questions and ${totals.files} files, ${failures} mismatches`
  );
  return failures === 0;
}

async function main(executable: string): Promise<boolean> {
  const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
  if (chosen) {
    assert(PARTS.includes(chosen), `no part ${chosen}`);
    return runPart(chosen, executable);
  }
  let fine = true;
  for (const part of PARTS) {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        `--bridge=${executable}`,
        `--part=${part}`,
        `--seed=${seed}`,
      ],
      {
        env: {
          ...process.env,
          ...(part === "home" ? { HOME: join(temp, "home") } : {}),
        },
        stdout: "inherit",
        stderr: "inherit",
      }
    );
    fine = (await child.exited) === 0 && fine;
  }
  return fine;
}

const built = process.argv.find((a) => a.startsWith("--bridge="))?.slice(9);
const fine = await (
  built
    ? main(built)
    : withExecutable("bridge.parity.goals.main", ["goals"], main, true)
).finally(() => rmSync(temp, { recursive: true, force: true }));
process.exit(fine ? 0 : 1);
