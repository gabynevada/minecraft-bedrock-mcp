/**
 * Compares the goals of `agent_goal` with the TypeScript bridge, without Minecraft and without the
 * real decision service.
 *
 *     bun parity/goals.ts [--part=NAME] [--seed=1] [--only=TEXT] [--bridge=PATH]
 *
 * The same goals run on both bridges, each with its own simulated pack and world (goal-world.ts) and
 * its own fake decision service. goal-scenes.ts says what happens in them. Every task that a bridge
 * sends, every question to the service, every result and the last state must be equal, character by
 * character and in the same order.
 *
 * What happens goes by the number of looks and actions, not by the clock. Only the times themselves
 * differ between two runs: each is checked for being plausible, or for the distance to another one,
 * and then replaced. `both` builds the bridge with `goals.blood`, whose service is the fake one.
 *
 * Every accepted difference is in KNOWN with its reason. One that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TlsOptions } from "node:tls";
import type { AgentTask } from "../../src/agent/protocol.js";
import type { Task } from "../../src/transport/pack-bridge.js";
import {
  ADMIN,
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
  absent,
  type Actor,
  control,
  guarding,
  hunting,
  leaving,
  lost,
  persistent,
  randomScene,
  type Scene,
  type Service,
  simple,
  stalled,
  stuck,
  timeOver,
} from "./goal-scenes.js";
import { FOREVER, GoalWorld, LONG_AGO, type Stage } from "./goal-world.js";
import { bridgeWithFakeService, option, withExecutable } from "./harness.js";
import {
  certificates,
  FakeJev,
  type Heard,
  http,
  type Question,
  reply,
} from "./jev-service.js";
import type { Json, JsonObject } from "./two-bridges.js";

const PARTS = [
  "simple",
  "guarding",
  "persistent",
  "hunting",
  "control",
  "lost",
  "many",
  "random",
] as const;
type Part = (typeof PARTS)[number];

const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

const KNOWN: Record<string, { parts: readonly Part[]; reason: string }> = {
  stepWording: {
    parts: ["control"],
    reason:
      "TypeScript shows zod's list of problems with a step of a sequence, Blood one sentence. Both must name the same tool, and nothing may have run.",
  },
  lastLook: {
    parts: ["many"],
    reason:
      "When the time of a protect or hunt goal ends during a look, two timers race in TypeScript. The goal ends the same way, but its last look is recorded as OBSERVATION_TIMEOUT or as REQUEST_CANCELLED, by chance, and in the first case its order may be ended once instead of twice. Blood always records REQUEST_CANCELLED and ends the order twice.",
  },
};
const seenKnown = new Map<string, number>();
const note = (name: string) =>
  void seenKnown.set(name, (seenKnown.get(name) ?? 0) + 1);

/** Differences outside single results. */
const OTHER_DIFFERENCES = [
  "The IDs of goals, tasks, events and orders are random. The script checks that each is used throughout.",
  "Renewals of leases come from a timer. agents.ts compares them.",
];

let failures = 0;
let checks = 0;
const totals = { scenes: 0, tasks: 0, questions: 0, results: 0 };
function fail(text: string): void {
  failures++;
  process.stderr.write(`\nMISMATCH ${text}\n`);
}

// ── The fake service ───────────────────────────────────────────────────────

/** For each key, where its questions go. */
const services = new Map<string, FakeJev>();
const plainFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith("https://api.typesafe.ai/"))
      return plainFetch(input as string, init);
    const key = new Headers(init?.headers).get("authorization")!.slice(7);
    const { port } = services.get(key)!;
    return plainFetch(`http://127.0.0.1:${port}/v1/systemone`, init);
  },
  plainFetch
);

/** Whether a question belongs to one of several scenes. */
const isAbout = (body: string, scene: Scene, all: Scene[]) =>
  all.length === 1 || (!!scene.mark && body.includes(scene.mark));

/** Lets a service answer the questions of scenes that run at once. */
function serve(jev: FakeJev, scenes: Scene[]): void {
  jev.heard.length = 0;
  const desks = scenes.map((scene) => ({
    scene,
    service: scene.service?.() as Service | undefined,
    n: 0,
  }));
  jev.answer = async ({ body }: Heard) => {
    const { state, questions } = JSON.parse(body) as {
      state: JsonObject;
      questions: Record<string, Question>;
    };
    const desk = desks.find(({ scene }) => isAbout(body, scene, scenes))!;
    if (!desk.service) return http(500, "nobody should ask");
    const answer = desk.service({ n: ++desk.n, state, questions });
    if ("late" in answer && answer.late) await Bun.sleep(answer.late);
    return reply(answer, questions);
  };
}

// ── Comparable records ─────────────────────────────────────────────────────

/** Keys, tokens and what the service says in its failures. */
const SECRETS = /parity-key|parity-admin|parity-team|SECRET-IN-BODY/;
const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;

const MOMENTS = new Set([
  "created_at",
  "captured_at",
  "native_captured_at",
  "bridge_wall_ms",
  "started_at",
  "last_at",
  "last_contact_at",
  "server_time",
]);
const SPANS = new Set([
  "elapsed_ms",
  "decision_latency_ms",
  "remaining_window_ms",
  "durationMs",
]);

/** Replaces what differs from run to run: times, once they are checked, and random names. */
class Cleaner {
  private readonly ids = new Map<string, string>();
  /** When goals began and end. Other times are told as distances to that. */
  readonly births: number[] = [];
  readonly ends = new Map<number, string>();
  constructor(private readonly since: number) {}

  private time(key: string, v: number, beside: JsonObject): Json {
    const now = Date.now();
    // First, because a span can happen to be as long as LONG_AGO.
    if (SPANS.has(key)) {
      assert(v >= 0 && v <= 60_000, `odd ${key} ${v}`);
      return "SPAN";
    }
    if (v === FOREVER || v === LONG_AGO) return v;
    if (MOMENTS.has(key)) {
      assert(v >= this.since - 2 && v <= now + 2, `odd ${key} ${v}`);
      return "NOW";
    }
    if (key === "bridge_monotonic_ms") {
      assert(v > 0);
      return "MONO";
    }
    if (key === "deadline") {
      // JavaScript asks for the time twice, and may get the next millisecond.
      const span = v - (beside["started_at"] as number);
      const wanted = [1500, 2500, 5000].find((s) => span >= s && span <= s + 3);
      assert(wanted, `odd deadline after ${span} ms`);
      return `+${wanted}`;
    }
    if (key === "expires") {
      assert(
        v >= this.since + 8990 && v <= now + 9002,
        `odd expiry: ${v - now} ms from now, ${v - this.since} from the start`
      );
      return "LATER";
    }
    if (key === "next_resupply_at") {
      assert(v >= this.since + 179_990 && v <= now + 180_002, "odd chest");
      return "IN THREE MINUTES";
    }
    if (this.ends.has(v)) return this.ends.get(v)!;
    if (key === "expires_at" || key === "hunting_from") {
      const birth = this.births.findLast((b) => b <= v);
      assert(birth, `odd ${key} ${v}`);
      return `BIRTH+${v - birth}`;
    }
    return v;
  }

  plain(value: Json): Json {
    if (Array.isArray(value)) return value.map((v) => this.plain(v));
    if (typeof value !== "object" || !value) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [
        key,
        typeof v === "number"
          ? this.time(key, v, value)
          : this.plain(v as Json),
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

/** Everything that one side did in a scene. */
interface Told {
  results: string[];
  tasks: string[];
  questions: string[];
  left: string;
  took: number;
}

const isGoalTask = (task: Task): task is AgentTask =>
  task.type !== "agentOp" || task.op !== "lease";
/** A look at an action that still runs. How many there are is a matter of luck. */
const isPoll = (task: Task) =>
  task.type === "agentOp" &&
  task.op === "command" &&
  task.input.action === "status" &&
  task.input.action_id !== undefined;

const worldOf = (side: Side) => side.pack.world as GoalWorld;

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

// ── Playing a scene ────────────────────────────────────────────────────────

/** Calls a tool and returns its whole result object, or what refused it. */
async function call(
  side: Side,
  who: Who,
  name: string,
  args: JsonObject
): Promise<JsonObject> {
  const { status, body } = await ask(
    side,
    who,
    "tools/call",
    `"name":"${name}","arguments":${JSON.stringify(args)},`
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

let requests = 0;

class Player implements Actor {
  readonly results: JsonObject[] = [];
  readonly stage: Stage;
  /** The ID of its character. */
  readonly agent: string;
  constructor(
    private readonly side: Side,
    private readonly scene: Scene,
    private readonly name: string,
    private readonly request: string
  ) {
    const world = worldOf(side);
    this.stage = world.begins(name, scene.play());
    this.agent = [...world.agents.values()].find(
      (a) => a.name === name
    )!.identity;
  }
  private get who(): Who {
    return this.scene.who ?? TEAM;
  }
  /** Scenes speak of Ann, whatever the character of this run is called. */
  private named(args: JsonObject): JsonObject {
    return JSON.parse(
      JSON.stringify(args).replaceAll('"agent":"Ann"', `"agent":"${this.name}"`)
    ) as JsonObject;
  }
  async tool(name: string, args: JsonObject, who = this.who) {
    const place = this.results.push({}) - 1;
    const got = await call(this.side, who, name, this.named(args));
    const { goals } = (got["data"] ?? {}) as { goals?: JsonObject[] };
    // Earlier scenes left goals too.
    if (goals)
      got["data"] = {
        goals: goals.filter((g) => g["agent_id"] === this.agent),
      };
    // Calls that wait at the same time are told in the order in which they began.
    this.results[place] = { name, args, got };
    return got;
  }
  goal(args: JsonObject, who?: Who) {
    return this.tool("agent_goal", args, who);
  }
  private starting(more: JsonObject): JsonObject {
    return {
      action: "start",
      agent: "Ann",
      request_id: this.request,
      goal: this.scene.goal,
      ...this.scene.more,
      ...more,
    };
  }
  async start(more: JsonObject = {}, who?: Who) {
    const got = await this.goal(this.starting(more), who);
    return ((got["data"] as JsonObject | undefined)?.["goal_id"] ??
      "") as string;
  }
  async ended(id: string) {
    for (let i = 0; i < 12; i++) {
      const got = await call(this.side, this.who, "agent_goal", {
        action: "wait",
        goal_id: id,
        wait_ms: 10_000,
      });
      const { state } = (got["data"] ?? {}) as { state?: string };
      // A lost connection ends the wait, but not the goal.
      if (got["message"] === "REQUEST_CANCELLED") continue;
      if (["running", "pausing", "cancelling"].includes(state!)) continue;
      this.results.push({ name: "ended", got });
      return got;
    }
    throw new Error("the goal did not end");
  }
  async leave(
    work: "start" | JsonObject,
    done: (s: Stage) => boolean,
    ms: number
  ) {
    const args = this.named(work === "start" ? this.starting({}) : work);
    const client = new AbortController();
    const pending = ask(
      this.side,
      this.who,
      "tools/call",
      `"name":"agent_goal","arguments":${JSON.stringify(args)},`,
      { signal: client.signal }
    ).then(
      () => "answered",
      () => "left"
    );
    await this.until(done);
    await Bun.sleep(ms);
    client.abort();
    this.results.push({ name: "leave", how: await pending });
  }
  async until(done: (s: Stage) => boolean) {
    for (let i = 0; i < 5000; i++) {
      if (done(this.stage)) return;
      await Bun.sleep(2);
    }
    throw new Error(
      `waited in vain after ${this.stage.looks} looks and ${this.stage.acts} actions`
    );
  }
  drop() {
    return this.side.pack.drop();
  }
  async restartWorld() {
    await this.side.pack.restartWorld("next-world");
    await this.side.pack.settle();
  }
  /** Milliseconds that a bridge took to stop and start. `compareStops` limits them. */
  restarting = 0;
  async restartBridge() {
    const begun = Date.now();
    await this.side.stop();
    await this.side.start();
    await this.side.pack.settle();
    this.restarting += Date.now() - begun;
  }
  tell(kind: "damage" | "threat" | "navigation") {
    worldOf(this.side).tell(this.agent, kind);
  }
  expireLeases() {
    worldOf(this.side).expireLeases();
  }
}

const finishing = async (a: Actor) => {
  const id = await a.start();
  if (id) await a.ended(id);
};

/** Makes characters, plays scenes with them at once and collects what the side did. */
async function play(
  side: Side,
  jev: FakeJev,
  scenes: Scene[],
  request: string
): Promise<{ told: Told[]; raw: JsonObject[][] }> {
  const names = scenes.map((_, i) => `P${request}x${i}`);
  for (const [i, scene] of scenes.entries()) {
    const who = scene.who ?? TEAM;
    const made = await call(side, who, "agent", {
      action: "create",
      name: names[i]!,
    });
    assert.equal(made["success"], true, JSON.stringify(made));
  }
  serve(jev, scenes);
  const players = scenes.map(
    (scene, i) => new Player(side, scene, names[i]!, `${request}-${i}`)
  );
  for (const who of [ADMIN, TEAM])
    await call(side, who, "agent", { action: "release" });
  await side.pack.settle();
  side.pack.seen.length = 0;
  const since = Date.now();
  const took: number[] = [];
  await Promise.all(
    players.map(async (p, i) => {
      await (scenes[i]!.drive ?? finishing)(p);
      took[i] = Date.now() - since - p.restarting;
    })
  );
  await side.pack.settle();
  const seen = side.pack.seen.splice(0).filter(({ task }) => isGoalTask(task));
  const ids = seen.map(({ task }) => task.id);
  const told = players.map((p, i): Told => {
    const clean = new Cleaner(since);
    const own = seen.filter(({ task }) =>
      players.length === 1
        ? true
        : [p.agent, names[i]!].includes((task as AgentTask).identity)
    );
    const raw = JSON.stringify(p.results);
    assert.doesNotMatch(raw, SECRETS, `${side.name} shows a secret`);
    for (const [, from, to] of raw.matchAll(
      /"created_at":(\d{13}),"expires_at":(\d{13})/g
    )) {
      if (!clean.births.includes(Number(from))) clean.births.push(Number(from));
      clean.ends.set(Number(to), `BIRTH+${Number(to) - Number(from)}`);
    }
    clean.births.sort((a, b) => a - b);
    const plainNames = (text: string) => text.replaceAll(names[i]!, "Ann");
    return {
      results: p.results.map((r) =>
        plainNames(clean.text(hideReceipts(r, ids)))
      ),
      tasks: own
        .filter(({ task }) => !(scenes[i]!.manyLooks && isPoll(task)))
        .map(({ task }) => {
          const { id: _id, ...plain } = structuredClone(
            task
          ) as unknown as JsonObject;
          // The pack reads the task by name, but compares the text of an action.
          if (plain["actor"])
            plain["actor"] = byName(plain["actor"] as JsonObject);
          return plainNames(clean.text(byName(plain)));
        }),
      questions: jev.heard
        .filter(({ body }) => isAbout(body, scenes[i]!, scenes))
        .map(({ headers, body }) => {
          assert.equal(headers["authorization"], `Bearer ${keyOf(jev)}`);
          return plainNames(clean.text(JSON.parse(body) as Json));
        }),
      left: plainNames(
        clean.text(
          [...worldOf(side).agents.values()]
            .filter((m) => m.identity === p.agent)
            .map(({ owner, lifecycle, queue }) => ({
              owned: owner !== "",
              lifecycle,
              queue: queue.length,
            }))
        )
      ),
      took: took[i]!,
    };
  });
  // Later scenes need room for characters of their own.
  for (const i of scenes.keys()) {
    await call(side, ADMIN, "agent", { action: "remove", agent: names[i]! });
  }
  return { told, raw: players.map((p) => p.results) };
}

const keyOf = (jev: FakeJev) =>
  [...services].find(([, service]) => service === jev)![0];

/** The most that the length of a scene may differ, in milliseconds and as a share. */
const LEEWAY = 500;
const SHARE = 0.15;

function compareTold(scene: Scene, ts: Told, blood: Told): void {
  const shown = () => `\n  TypeScript: ${ts.results.join("\n").slice(-900)}`;
  const all = `${ts.results.join()}${ts.tasks.join()}`;
  assert(
    all.includes(scene.says),
    `TypeScript never says ${scene.says}${shown()}`
  );
  for (const [i, text] of ts.results.entries()) {
    const start = /"message":"Invalid agent_goal step: (?=\[)/.exec(text)?.[0];
    if (!start || !blood.results[i]?.includes(start)) continue;
    ts.results[i] = blood.results[i] = start;
    note("stepWording");
  }
  if (/time is over in a look/.test(scene.name)) {
    const end = '"state":"limit","reason":"CONTROL_LIMIT"';
    for (const { results } of [ts, blood]) assert(results[1]!.includes(end));
    assert(!blood.results[1]!.includes("OBSERVATION_TIMEOUT"));
    if (ts.results[1]!.includes("OBSERVATION_TIMEOUT")) {
      ts.results[1] = ts.results[1]!.replaceAll(
        "OBSERVATION_TIMEOUT",
        "REQUEST_CANCELLED"
      );
      // If it ends before the timer of the goal, nobody halts it, and its order is ended only once.
      const again = blood.tasks.findIndex(
        (text, i) =>
          text.includes('"protection":null') && text === blood.tasks[i - 1]
      );
      if (again > 0 && blood.tasks.length === ts.tasks.length + 1)
        blood.tasks.splice(again, 1);
      note("lastLook");
    }
  }
  for (const part of ["results", "questions", "tasks"] as const) {
    const [a, b] = [ts[part], blood[part]];
    const i = a.findIndex((text, at) => text !== b[at]);
    if (i >= 0 || a.length !== b.length) {
      const at = i < 0 ? a.length : i;
      throw new Error(
        `${part} ${at} of ${a.length} and ${b.length}${difference(a[at], b[at])}`
      );
    }
  }
  assert.equal(blood.left, ts.left);
  const most = LEEWAY + SHARE * ts.took;
  assert(
    Math.abs(ts.took - blood.took) < most,
    `took ${blood.took} ms, not ${ts.took} ms`
  );
}

/** Plays scenes at once on both sides. */
async function compareScenes(
  { pair, jevs }: Lane,
  scenes: Scene[]
): Promise<void> {
  const label = scenes.map((s) => s.name).join(" + ");
  const request = `${++requests}`;
  if (process.argv.includes("--verbose")) console.log(`${label}..`);
  try {
    const [ts, blood] = await both(pair, (side) =>
      play(side, side === pair.ts ? jevs[0] : jevs[1], scenes, request)
    );
    for (const [i, scene] of scenes.entries()) {
      checks++;
      const [a, b] = [ts!.told[i]!, blood!.told[i]!];
      totals.scenes++;
      totals.tasks += a.tasks.length;
      totals.questions += a.questions.length;
      totals.results += a.results.length;
      try {
        compareTold(scene, a, b);
      } catch (error) {
        fail(
          `${label}: ${scene.name}\n${String((error as Error).message).slice(0, 2500)}`
        );
      }
    }
  } catch (error) {
    checks++;
    fail(`${label}\n${String((error as Error).stack).slice(0, 2500)}`);
  }
}

// ── Parts ──────────────────────────────────────────────────────────────────

/** Scenes that need a bridge of their own, because they stop it or its world. */
const upsets = (scene: Scene) =>
  /restart|started again|starts again|another world|lose|lost|connection/.test(
    scene.name
  );

interface Lane {
  pair: Pair;
  jevs: [FakeJev, FakeJev];
}

interface LaneOptions {
  /** What the fake service of Blood shows of itself, for a secure connection. */
  tls?: TlsOptions;
  hasKey?: boolean;
  /** How long the packs stay away after a lost connection. */
  away?: number;
}
let lanesMade = 0;
/** Starts both bridges with a fake service each. */
async function openLane(
  executable: string,
  { tls, hasKey = true, away }: LaneOptions = {}
): Promise<Lane> {
  const jevs = [await FakeJev.start(), await FakeJev.start(tls)] as [
    FakeJev,
    FakeJev,
  ];
  // Each side has a key of its own, which shows who asks.
  const key = `parity-key-${lanesMade++}`;
  services.set(`${key}-ts`, jevs[0]);
  services.set(`${key}-blood`, jevs[1]);
  const where = tls ? "https://localhost" : "http://127.0.0.1";
  const pair = await startPair(executable, {
    env: { TYPESAFE_API_KEY: hasKey ? `${key}-ts` : "", TYPESAFE_MODEL: "" },
    bloodEnv: {
      TYPESAFE_API_KEY: hasKey ? `${key}-blood` : "",
      PARITY_JEV_URL: `${where}:${jevs[1].port}/v1/systemone`,
    },
    ...(away ? { away } : {}),
    world: (generation) => new GoalWorld(generation),
  });
  return { pair, jevs };
}

async function closeLane({ pair, jevs }: Lane): Promise<void> {
  await pair.stop();
  assert.doesNotMatch(pair.log.join(""), SECRETS, "Blood prints a secret");
  for (const jev of jevs) jev.stop();
}

async function inLanes(executable: string, plan: Scene[][][]): Promise<void> {
  // One after the other, because a free port could go to another bridge.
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
function spread(scenes: Scene[], lanes: number): Scene[][][] {
  const wanted = scenes.filter(({ name }) => !only || name.includes(only));
  const out: Scene[][][] = Array.from({ length: lanes }, () => []);
  wanted.forEach((scene, i) => out[i % lanes]!.push([scene]));
  return out.filter((lane) => lane.length);
}

const LANES = 5;
async function runPart(part: Part, executable: string): Promise<boolean> {
  // The TypeScript bridge logs every connection.
  const { error } = console;
  console.error = () => {};
  const lists: Partial<Record<Part, Scene[]>> = {
    simple,
    guarding,
    persistent,
    hunting,
    control: [...control, ...leaving],
    lost,
    random: Array.from({ length: 100 }, (_, i) => randomScene(seed * 1000 + i)),
  };
  if (part === "many") await compareMany(executable);
  else {
    const scenes = lists[part]!;
    const calm = scenes.filter((s) => !upsets(s));
    await inLanes(executable, [
      ...spread(calm, LANES),
      ...spread(scenes.filter(upsets), 4),
    ]);
  }
  console.error = error;
  for (const [name, { reason, parts }] of Object.entries(KNOWN)) {
    const count = seenKnown.get(name) ?? 0;
    if (count) console.log(`- ${name} (${count}): ${reason}`);
    if (count && !parts.includes(part))
      fail(`Known difference ${name} is new in part ${part}`);
    // Which random scenes come up depends on the seed.
    if (!count && parts.includes(part) && part !== "random" && !only)
      fail(`Known difference ${name} no longer occurs in ${part}`);
  }
  console.log(
    `${part}, seed ${seed}: ${checks} comparisons of ${totals.scenes} goals with ${totals.tasks} tasks, ${totals.questions} questions and ${totals.results} results, ${failures} mismatches`
  );
  return failures === 0;
}

/** Runs a check of its own, and reports what goes wrong. */
async function check(name: string, work: () => Promise<void>): Promise<void> {
  if (only && !name.includes(only)) return;
  checks++;
  await work().catch((error: unknown) =>
    fail(`${name}\n${String((error as Error).stack).slice(0, 2500)}`)
  );
}

/** Several goals at once, some of them stuck. */
async function compareMany(executable: string): Promise<void> {
  await check("fights at once", async () => {
    const plan = [0, 1, 2].map((lane) =>
      [0, 1].map((round) =>
        Array.from({ length: 8 }, (_, i) => ({
          ...randomScene(
            seed * 1000 + 500 + lane * 20 + round * 10 + i,
            `Ward${i}x`
          ),
          // The quota of the other token is too small.
          who: ADMIN,
        }))
      )
    );
    await inLanes(executable, plan);
  });
  await check("stuck goals beside others", async () => {
    const lane = await openLane(executable);
    const others = Array.from({ length: 4 }, (_, i) => ({
      ...randomScene(seed * 1000 + 700 + i, `Ward${i}x`),
      who: ADMIN,
    }));
    await compareScenes(lane, [
      ...(["service", "pack", "service"] as const).map((by, i) => ({
        ...stalled(`Stall${i}x`, by),
        who: ADMIN,
      })),
      ...others,
    ]);
    await closeLane(lane);
  });
  await check("time that ends in a look", async () => {
    const lane = await openLane(executable);
    // Under load, one timer can win for all of them. Then they try again.
    for (let i = 0; i < 5 && !seenKnown.has("lastLook"); i++)
      await compareScenes(
        lane,
        Array.from({ length: 40 }, (_, n) => timeOver(n))
      );
    await closeLane(lane);
  });
  await check("a long absence", async () => {
    const lane = await openLane(executable, { away: 1000 });
    for (const scene of absent) await compareScenes(lane, [scene]);
    await closeLane(lane);
  });
  await check("no key", () => compareKeyless(executable));
  await check("as many goals as there may be", () => compareFull(executable));
  await check("stop during actions", () => compareStops(executable));
  await check("certificates are read early", () => checkRoots(executable));
}

/** Without a key, only goals that rules can decide begin. */
async function compareKeyless(executable: string): Promise<void> {
  const lane = await openLane(executable, { hasKey: false });
  const { goal, play } = simple[0]!;
  const start = (more: JsonObject): JsonObject => ({
    action: "start",
    agent: "Ann",
    request_id: JSON.stringify(more),
    goal,
    ...more,
  });
  await compareScenes(lane, [
    {
      name: "starts without a key",
      goal,
      play,
      drive: async (a) => {
        await a.goal(start({ goal: { type: "protect", player: "Gaby" } }));
        await a.goal(start({ goal: { type: "hunt", players: ["Gaby"] } }));
        await a.goal(start({ decision: "jev" }));
        await a.ended(await a.start());
      },
      says: "JEV_NOT_CONFIGURED",
    },
  ]);
  await closeLane(lane);
}

const ACTIVE = 64;
/** The limits on goals and on calls that wait, and whether stuck goals hold up anything else. */
async function compareFull(executable: string): Promise<void> {
  const lane = await openLane(executable);
  const told = await both(lane.pair, async (side) => {
    const clean = new Cleaner(Date.now());
    const names = Array.from({ length: ACTIVE + 1 }, (_, i) => `Full${i}`);
    const players: Player[] = [];
    for (const name of names) {
      await call(side, ADMIN, "agent", { action: "create", name });
      players.push(new Player(side, stuck(name), name, name));
    }
    await call(side, ADMIN, "agent", { action: "release" });
    const said: unknown[] = [];
    const ids: string[] = [];
    for (const p of players) ids.push(await p.start());
    said.push(players.at(-1)!.results);
    // Stuck goals must not slow down the rest.
    const slowest = { ms: 0 };
    for (let i = 0; i < 20; i++) {
      const begun = performance.now();
      await call(side, ADMIN, "agent", { action: "status", agent: "Full64" });
      slowest.ms = Math.max(slowest.ms, performance.now() - begun);
    }
    const waits = Array.from({ length: 70 }, () =>
      call(side, ADMIN, "agent_goal", {
        action: "wait",
        goal_id: ids[0]!,
        wait_ms: 1500,
      })
    );
    const messages = (await Promise.all(waits)).map((w) => w["message"] ?? "");
    said.push(messages.map(String).sort((a, b) => (a < b ? -1 : 1)));
    const begun = performance.now();
    const ends = await Promise.all(
      ids
        .slice(0, ACTIVE)
        .map((goal_id) =>
          call(side, ADMIN, "agent_goal", { action: "cancel", goal_id })
        )
    );
    const cancelled = performance.now() - begun;
    said.push(ends.map((e) => (e["data"] as JsonObject)["state"]));
    await side.pack.settle();
    said.push([...worldOf(side).agents.values()].map((m) => m.owner));
    const all = JSON.stringify(said);
    for (const [, from, to] of all.matchAll(
      /"created_at":(\d+),"expires_at":(\d+)/g
    ))
      clean.ends.set(Number(to), `BIRTH+${Number(to) - Number(from)}`);
    return { text: clean.text(said as Json), slowest: slowest.ms, cancelled };
  });
  const [ts, blood] = told;
  assert(
    ts!.text.includes("GOAL_CAPACITY") &&
      ts!.text.includes("GOAL_WAITER_CAPACITY")
  );
  assert.equal(blood!.text, ts!.text, difference(ts!.text, blood!.text));
  for (const { slowest, cancelled } of told) {
    assert(slowest < 400, `a call took ${slowest} ms beside stuck goals`);
    assert(cancelled < 3000, `cancelling took ${cancelled} ms`);
  }
  await closeLane(lane);
}

/** The bridge stops while goals look, act, ask and wait. Every player must be free afterwards. */
async function compareStops(executable: string): Promise<void> {
  const lane = await openLane(executable);
  const scenes = [
    stuck("looks"),
    stalled("Stall0x", "service"),
    stalled("Stall1x", "pack"),
    ...control.filter(({ name }) => name.startsWith("pauses")),
  ].map((scene) => ({ ...scene, who: ADMIN }));
  const told = await both(lane.pair, async (side) => {
    serve(side === lane.pair.ts ? lane.jevs[0] : lane.jevs[1], scenes);
    for (const [i, scene] of scenes.entries()) {
      const name = `Stop${i}`;
      await call(side, ADMIN, "agent", { action: "create", name });
      await call(side, ADMIN, "agent", { action: "release" });
      assert(await new Player(side, scene, name, name).start());
    }
    await Bun.sleep(700);
    const begun = performance.now();
    await side.stop();
    const took = performance.now() - begun;
    const world = worldOf(side);
    return {
      took,
      left: [...world.agents.values()].map(({ name, owner }) => [name, owner]),
      orders: [...world.stages.values()].map(({ op }) => op ?? "none"),
    };
  });
  const [ts, blood] = told;
  assert.deepEqual(
    ts!.left.map(([, owner]) => owner),
    scenes.map(() => "")
  );
  assert.deepEqual([blood!.left, blood!.orders], [ts!.left, ts!.orders]);
  assert(blood!.took < 1500, `Blood took ${blood!.took} ms to stop`);
  for (const side of [lane.pair.ts, lane.pair.blood]) await side.pack.stop();
  for (const jev of lane.jevs) jev.stop();
}

/** The first secure question must not wait for the certificates of the system. Only of Blood. */
async function checkRoots(executable: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "goals-tls-"));
  try {
    const lane = await openLane(executable, {
      tls: certificates(dir).leaves.get("none")!,
    });
    const { blood } = lane.pair;
    await Bun.sleep(1500);
    await call(blood, ADMIN, "agent", { action: "create", name: "Ann" });
    await call(blood, ADMIN, "agent", { action: "release" });
    const scene = guarding.find(({ name }) => name.startsWith("strikes back"))!;
    const player = new Player(blood, { ...scene, who: ADMIN }, "Ann", "roots");
    const end = await player.ended(await player.start());
    const { protection } = end["data"] as unknown as {
      protection: {
        recent_events: Array<{
          kind: string;
          reason?: string;
          elapsed_ms: number;
        }>;
      };
    };
    const tries = protection.recent_events.filter(
      (e) => e.kind === "decision_failed"
    );
    // Nobody signed for the fake service, so every question fails after the certificates were read.
    assert.deepEqual(
      tries.map((e) => e.reason),
      Array(3).fill("JEV_TRANSPORT_ERROR")
    );
    const [first, second] = tries.map((e) => e.elapsed_ms) as [number, number];
    console.log(
      `first secure question ${Math.round(first)} ms, second ${Math.round(second)} ms`
    );
    assert(first < 300, `the first secure question took ${first} ms`);
    await closeLane(lane);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(executable: string): Promise<boolean> {
  const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
  if (chosen) {
    const part = PARTS.find((p) => p === chosen);
    assert(part, `no part ${chosen}`);
    return runPart(part, executable);
  }
  // Two parts at a time, and the one about many goals alone: more would make the times differ.
  const left: Part[] = PARTS.filter((part) => part !== "many");
  let fine = true;
  const run = async (part: Part) => {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        `--bridge=${executable}`,
        `--part=${part}`,
        `--seed=${seed}`,
      ],
      { stdout: "inherit", stderr: "inherit" }
    );
    const code = await child.exited;
    fine &&= code === 0;
  };
  const work = async () => {
    for (let part = left.pop(); part; part = left.pop()) await run(part);
  };
  await Promise.all([work(), work()]);
  await run("many");
  for (const line of OTHER_DIFFERENCES) console.log(`- ${line}`);
  return fine;
}

const built = process.argv.find((a) => a.startsWith("--bridge="))?.slice(9);
const fine = built
  ? await main(bridgeWithFakeService(built))
  : await withExecutable("bridge.parity.goals.main", ["goals"], main, true);
process.exit(fine ? 0 : 1);
