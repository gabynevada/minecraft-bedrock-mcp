/**
 * Compares the 21 tools of `/mcp/player` with the TypeScript bridge, without Minecraft, and proves
 * that they tell a player nothing that it cannot see.
 *
 *     blood build -o bridge && bun parity/player-mode.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * The same calls go to both bridges, each with its own simulated pack and world (player-world.ts). The
 * tasks, the text of every action, the text of every result with the order of its members, and the
 * pictures must be equal. Every answer to a player is also searched for coordinates, IDs, the name of
 * the world, tokens and receipts: see SECRETS. The parts run side by side without `--part`.
 *
 * Every accepted difference is in KNOWN with its reason. One that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Task } from "../../../src/transport/pack-bridge.js";
import { cameraBasis } from "../../../src/utils/render/first-person.js";
import {
  ADMIN,
  as,
  ask,
  both,
  named,
  type Pair,
  type PairSetup,
  PLAYER,
  type Side as AnySide,
  startPair,
  TEAM,
  UUID,
  type Who,
} from "./agent-bridges.js";
import { difference, keptResult } from "./delivery.js";
import { withExactTrig } from "./exact-trig.js";
import { decodePng, option } from "./harness.js";
import {
  type News,
  PlayerWorld,
  randomScene,
  type Scene,
  SECRETS,
} from "./player-world.js";
import {
  random,
  type Json,
  type JsonObject,
  type Script,
} from "./two-bridges.js";

const PARTS = [
  "calls",
  "scenes",
  "control",
  "lost",
  "packs",
  "crowd",
  "random",
] as const;
type Part = (typeof PARTS)[number];

const KNOWN: Record<string, { parts: readonly Part[]; reason: string }> = {
  refusedArguments: {
    parts: ["calls", "random"],
    reason:
      "TypeScript lists zod's problems with refused arguments, Blood names the first in its own words. Both must refuse the same ones and send nothing.",
  },
  lastDigit: {
    parts: ["scenes", "random"],
    reason:
      "Math.sin and Math.cos of this system are sometimes one bit off, and Blood's are exact, so the direction of a view can differ in its last digits. The pictures must be equal.",
  },
  inheritedNames: {
    parts: ["calls"],
    reason:
      'The MCP library of TypeScript looks for tools in an object that inherits "constructor" and the like, and calls those disabled. Blood says that there is no such tool. Nobody can use them.',
  },
};
const seenKnown = new Map<string, number>();
const note = (name: keyof typeof KNOWN) =>
  void seenKnown.set(name as string, (seenKnown.get(name as string) ?? 0) + 1);

const seed = option("seed", 1);
let failures = 0;
let checks = 0;
let tasksCompared = 0;
let searched = 0;
const kinds = { success: 0, failure: 0, invalid: 0, refused: 0, gone: 0 };
function fail(text: string): void {
  failures++;
  process.stderr.write(`\nMISMATCH ${text}\n`);
}
function same(what: string, ts: unknown, blood: unknown): void {
  checks++;
  if (!isDeepStrictEqual(ts, blood)) fail(`${what}${difference(ts, blood)}`);
}

// ── Callers ────────────────────────────────────────────────────────────────

const player = (token: string): Who => ({ path: "/mcp/player", token });
const PIP = PLAYER;
const QUIN = player("parity-quin");
const REX = player("parity-rex");
/** Its player is in creative mode, which no player token may use. */
const CRE = player("parity-cre");
/** Its player does not exist. */
const GONE = player("parity-gone");
const ID = new Map([
  [PIP.token, "agent_fake1_a"],
  [QUIN.token, "agent_fake2_a"],
  [REX.token, "agent_fake3_a"],
  [CRE.token, "agent_fake4_a"],
  [GONE.token, "agent_fake9_a"],
]);
const CREDENTIALS = {
  MCP_PLAYER_CREDENTIALS: JSON.stringify(
    Object.fromEntries([...ID].map(([token, id]) => [id, { token }]))
  ),
};

const world = (side: AnySide) => side.pack.world as PlayerWorld;

async function begin(executable: string, setup: PairSetup = {}): Promise<Pair> {
  const pair = await startPair(executable, {
    world: (generation) => new PlayerWorld(generation),
    ...setup,
    env: { ...CREDENTIALS, ...setup.env },
  });
  // The old protocol knows no managed players.
  if (!setup.legacy) await both(pair, populate);
  return pair;
}

const agentCall = (side: AnySide, who: Who, args: JsonObject) =>
  ask(
    side,
    who,
    "tools/call",
    `"name":"agent","arguments":${JSON.stringify(args)},`
  );

/** The administrator makes everybody, as the owner of a server does before giving out tokens. */
async function populate(side: AnySide): Promise<void> {
  const maker = as(ADMIN, "maker");
  for (const name of ["Pip", "Quin", "Rex"])
    await agentCall(side, maker, { action: "create", name });
  await agentCall(
    side,
    { ...ADMIN, controller: "god", profile: "builder" },
    { action: "create", name: "Cre" }
  );
  for (const who of [
    maker,
    { ...ADMIN, controller: "god", profile: "builder" },
  ])
    await agentCall(side, who, { action: "release" });
  assert.deepEqual(
    [...world(side).agents.keys()],
    [1, 2, 3, 4].map((n) => `agent_fake${n}_a`)
  );
  await side.pack.settle();
}

// ── Calls ──────────────────────────────────────────────────────────────────

interface Case {
  who: Who;
  tool: string;
  args?: JsonObject | string;
  /** What TypeScript makes of it. `same` only requires that both bridges agree. */
  expect?: "success" | "failure" | "invalid" | "refused" | "same";
  says?: string;
  sends?: number;
  script?: Script;
  before?: (side: AnySide) => unknown;
  /** Happens so many milliseconds after the call can get no further by itself. Until then the
   * player's action does not end. */
  during?: [number, (side: AnySide) => unknown];
  after?: (side: AnySide) => unknown;
  /** Hangs up so many milliseconds after that moment. */
  hangUp?: number;
  /** How often a bridge must look before an action can end. */
  looks?: number;
}

interface Result {
  kind: keyof typeof kinds;
  /** The whole result as it came, without what is random or a time. */
  text: string;
  images: string[];
  tasks: JsonObject[];
  waited: number[];
  elapsed: number;
}

const isRenewal = (task: Task) =>
  task.type === "agentOp" && task.op === "lease";

/** Fails if an answer to a player holds anything that is not the player's to know. */
function search(what: string, text: string): void {
  searched++;
  for (const [name, pattern] of SECRETS) {
    const found = pattern.exec(text);
    if (found)
      fail(
        `${what} holds ${name}: ${text.slice(Math.max(0, found.index - 80), found.index + 80)}`
      );
  }
  // The only random ID that a player gets is that of its own large result.
  const rest = text.replace(/minecraft:\/\/results\/[0-9a-f-]{36}/g, "");
  if (rest.match(UUID))
    fail(`${what} holds a random ID: ${rest.slice(0, 300)}`);
}

async function readKept(side: AnySide, who: Who, index: string) {
  const read = async (uri: string) => {
    const { body } = await ask(side, who, "resources/read", `"uri":"${uri}",`);
    search(`${side.name} resource`, JSON.stringify(body));
    return (
      body["result"] as unknown as {
        contents: Array<{ text?: string; blob?: string }>;
      }
    ).contents[0]!;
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
  return { text, count: about.imageCount };
}

/** A task as the pack gets it, without what is random or a time. */
function plainTask(side: AnySide, task: Task, started: number): JsonObject {
  const { id: _id, ...plain } = structuredClone(task) as unknown as JsonObject;
  if (typeof plain["expires"] === "number") {
    const left = plain["expires"] - started;
    assert(left >= 8990 && left <= 60_000, `odd expiry ${left}`);
    plain["expires"] = "LATER";
  }
  // The pack compares the text of an action, so its members must come in the same order.
  const text = JSON.stringify(plain["input"] ?? null);
  return named(side, { ...plain, text });
}

async function call(side: AnySide, c: Case): Promise<Result> {
  const { pack } = side;
  pack.seen.length = 0;
  pack.world.begin(c.script);
  await c.before?.(side);
  const isHeld = !!c.during || c.hangUp !== undefined;
  pack.world.pace = isHeld ? "held" : "waits";
  pack.world.looksNeeded = c.looks ?? 0;
  const started = Date.now();
  let isOver = false;
  const after = async (ms: number) => {
    await pack.stuck(() => isOver);
    await Bun.sleep(ms);
  };
  const during = c.during
    ? after(c.during[0])
        .then(() => c.during![1](side))
        .then(() => (pack.world.pace = "waits"))
    : undefined;
  const hangUp = new AbortController();
  if (c.hangUp !== undefined) void after(c.hangUp).then(() => hangUp.abort());
  const answer = await send(side, c, hangUp.signal);
  const elapsed = Date.now() - started;
  isOver = true;
  await during;
  if (!answer) await Bun.sleep(80);
  await pack.settle();
  await c.after?.(side);
  const seen = pack.seen.splice(0).filter(({ task }) => !isRenewal(task));
  pack.world.begin(undefined);
  const tasks = seen.map(({ task }) => plainTask(side, task, started));
  return { ...(await told(side, c, answer)), tasks, elapsed };
}

const send = (side: AnySide, c: Case, signal?: AbortSignal) =>
  ask(
    side,
    c.who,
    "tools/call",
    `"name":"${c.tool}","arguments":${typeof c.args === "string" ? c.args : JSON.stringify(c.args ?? {})},`,
    c.hangUp === undefined || !signal ? {} : { signal }
  ).catch((error: unknown) => {
    if (c.hangUp === undefined) throw error;
    return undefined;
  });

/** With the members of every object in one order, for what is no result of a tool. */
const sorted = (value: Json): Json =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, v]) => [key, sorted(v)])
        )
      : value;

/** What an answer says. */
async function told(
  side: AnySide,
  c: Case,
  answer: Awaited<ReturnType<typeof send>>
): Promise<Omit<Result, "tasks" | "elapsed">> {
  const none = { images: [], waited: [] };
  if (!answer) return { ...none, kind: "gone", text: "" };
  const isPlayer = c.who.path === "/mcp/player";
  const label = `${side.name} ${c.tool} ${JSON.stringify(c.args ?? {}).slice(0, 200)}`;
  if (isPlayer) search(label, JSON.stringify([answer.headers, answer.body]));
  if (answer.status !== 200 || answer.body["error"])
    return {
      ...none,
      kind: "refused",
      text: JSON.stringify([answer.status, sorted(named(side, answer.body))]),
    };
  const reply = answer.body["result"] as unknown as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ type: string; text?: string; data?: string }>;
  };
  const envelope = reply.structuredContent;
  const first = reply.content[0]!.text!;
  if (!envelope) {
    assert.equal(reply.isError, true, `${side.name} gave no result object`);
    const start = `Input validation error: Invalid arguments for tool ${c.tool}: `;
    assert(first.startsWith(start), first);
    note("refusedArguments");
    return { ...none, kind: "invalid", text: "" };
  }
  assert.equal(JSON.stringify(envelope), first, "the two forms differ");
  assert.equal(reply.isError, envelope["success"] !== true);
  let text = first;
  const kept = keptResult(envelope);
  if (kept) {
    const whole = await readKept(side, c.who, kept.uri);
    text = `${JSON.stringify(kept.short)} ${whole.count} ${whole.text}`;
  }
  const waited: number[] = [];
  text = text.replace(
    /("(?:observation_after_ms|server_time|elapsed_ms)":)(\d+)/g,
    (_, name: string, ms: string) => {
      waited.push(Number(ms));
      return `${name}0`;
    }
  );
  return {
    kind: envelope["success"] === true ? "success" : "failure",
    text: JSON.stringify(named(side, text)),
    images: reply.content
      .filter(({ type }) => type === "image")
      .map(({ data }) => data!),
    waited: isPlayer ? waited : [],
  };
}

/** A task whose direction of view has only 14 digits. */
const roundedView = (task: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(task).map(([key, value]) => {
      if (!["forward", "right", "up"].includes(key)) return [key, value];
      const digits = Object.entries(value as Record<string, number>).map(
        ([axis, n]) => [axis, Number(n.toFixed(14))]
      );
      return [key, Object.fromEntries(digits) as JsonObject];
    })
  );

/** The most that the same moment may differ between the bridges, in milliseconds. */
const LEEWAY = 400;

function assertSame(ts: Result, blood: Result): void {
  if (/Tool (?:toString|constructor|__proto__) disabled/.test(ts.text)) {
    ts.text = ts.text.replace("disabled", "not found");
    note("inheritedNames");
  }
  assert.equal(blood.kind, ts.kind, `kind: ${ts.text} ${blood.text}`);
  assert(ts.text === blood.text, `result${difference(ts.text, blood.text)}`);
  if (!isDeepStrictEqual(ts.tasks, blood.tasks)) {
    const [a, b] = [ts, blood].map(({ tasks }) => tasks.map(roundedView));
    if (isDeepStrictEqual(a, b)) {
      note("lastDigit");
      blood.tasks = ts.tasks;
    }
  }
  assert(
    isDeepStrictEqual(ts.tasks, blood.tasks),
    `tasks${difference(ts.tasks, blood.tasks)}`
  );
  assert.equal(blood.images.length, ts.images.length, "pictures");
  for (const [i, image] of blood.images.entries()) {
    const [a, b] = [ts.images[i]!, image].map((data) =>
      decodePng(Buffer.from(data, "base64"))
    );
    assert(isDeepStrictEqual(a, b), `picture ${i} differs`);
  }
  assert.equal(blood.waited.length, ts.waited.length, "times");
  for (const [i, ms] of blood.waited.entries())
    assert(Math.abs(ms - ts.waited[i]!) < LEEWAY, `${ms}, not ${ts.waited[i]}`);
  assert(
    Math.abs(blood.elapsed - ts.elapsed) < LEEWAY + ts.tasks.length * 10,
    `took ${blood.elapsed} ms, not ${ts.elapsed} ms`
  );
}

async function compare(pair: Pair, group: string, cases: Case[]) {
  let matched = 0;
  for (const c of cases) {
    const text =
      typeof c.args === "string" ? c.args : JSON.stringify(c.args ?? {});
    try {
      const [a, b] = await both(pair, (side) => call(side, c));
      const shown = () => `TypeScript: ${JSON.stringify(a).slice(0, 900)}`;
      const expect = c.expect ?? "success";
      if (expect !== "same" && c.hangUp === undefined)
        assert.equal(a.kind, expect, shown());
      if (c.says) assert(a.text.includes(c.says), shown());
      if (c.sends !== undefined) assert.equal(a.tasks.length, c.sends, shown());
      kinds[a.kind]++;
      tasksCompared += a.tasks.length;
      checks++;
      assertSame(a, b);
      matched++;
    } catch (error) {
      fail(
        `${group}: ${c.who.token} ${c.tool} ${text.slice(0, 300)}\n${String((error as Error).message).slice(0, 2500)}`
      );
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

const use = (
  who: Who,
  tool: string,
  args: JsonObject | string = {},
  more: Partial<Case> = {}
): Case => ({ who, tool, args, ...more });
const no = (
  who: Who,
  tool: string,
  args: JsonObject,
  says: string,
  more: Partial<Case> = {}
): Case => use(who, tool, args, { expect: "failure", says, ...more });

const tell = (who: Who, news: News) => (side: AnySide) =>
  world(side).tell(ID.get(who.token)!, news);
const CHAT: News = {
  kind: "chat",
  from: "Quin",
  message: 'hi "Pip" é😀 \u2028',
};
const HIT: News = {
  kind: "damage",
  amount: 2.5,
  cause: "entityAttack",
  push_yaw: -45,
};
const NOISE: News = { kind: "block_break", direction: "left" };

// ── Written calls ──────────────────────────────────────────────────────────

/** Every action once, some with their members in an order that is not the schema's. */
const actions: Array<[string, JsonObject]> = [
  ["move", {}],
  ["move", { duration_ms: 777, gait: "sprint", strafe: -0.5, forward: 1 }],
  ["move", { gait: "sneak", forward: -1e-7, duration_ms: 50 }],
  ["look", {}],
  ["look", { pitch: -20.25, yaw: 180 }],
  ["jump", {}],
  ["block", { duration_ms: 50 }],
  ["block", {}],
  ["shoot", {}],
  ["equip", { slot: 35 }],
  ["equip", { hotbar_slot: 8, slot: 0 }],
  ["mine", {}],
  ["place", {}],
  ["place", { jump: true }],
  ["place", { jump: false }],
  ["interact", {}],
  ["interact", { if_block: "minecraft:oak_door" }],
  ["interact", { if_open: false, if_block: "minecraft:oak_door" }],
  ["interact", { if_entity: "cow" }],
  ["use", {}],
  ["use", { duration_ms: 50 }],
  ["craft", { recipe: "oak_planks" }],
  ["chat", { message: '\u00a0 hé "you" 😀\ufeff\n' }],
  ["chat", { message: "x".repeat(160) }],
  ["wait", { duration_ms: 50 }],
  ["wait", { duration_ms: 60, after: 0 }],
  ["stop", {}],
  ["respawn", {}],
  [
    "act",
    {
      steps: [
        { yaw: 5, action: "look" },
        { action: "move", duration_ms: 60 },
        { slot: 1, action: "equip" },
        { action: "interact" },
        { action: "place", jump: true },
        { recipe: "stick", action: "craft" },
      ],
    },
  ],
  ["act", { steps: [{ action: "jump" }] }],
];

/** Arguments that a schema refuses, by tool. */
const refused: Array<[string, JsonObject | string]> = [
  ["observe", { image: "true" }],
  ["observe", { quality: "best" }],
  ["observe", { agent_id: "x" }],
  ["observe", { agent: "Quin" }],
  ["observe", { quality: null }],
  ["status", { agent: "Quin" }],
  ["inventory", { a: 1 }],
  ["release", { agent: "x" }],
  ["move", { forward: 1.01 }],
  ["move", { strafe: "1" }],
  ["move", { gait: "run" }],
  ["move", { duration_ms: 49 }],
  ["move", { duration_ms: 3001 }],
  ["move", { duration_ms: 60.5 }],
  ["move", { wait_ms: 5 }],
  ["move", { observe_after: 1 }],
  ["move", { position: { x: 1, y: 2, z: 3 } }],
  ["move", '{"forward":1e999}'],
  ["look", { yaw: 180.5 }],
  ["look", { entity_id: "-1" }],
  ["look", { pitch: null }],
  ["jump", { observe_after: true }],
  ["jump", { request_id: "" }],
  ["jump", { request_id: "a b" }],
  ["jump", { request_id: "x".repeat(81) }],
  ["jump", { request_id: 5 }],
  ["jump", { agent_id: "x" }],
  ["attack", { if_mob: "player" }],
  ["attack", { if_mob: "minecraft:zombie" }],
  ["attack", { entity_id: "-1" }],
  ["block", { duration_ms: 5001 }],
  ["shoot", { yaw: 1 }],
  ["equip", {}],
  ["equip", { slot: 36 }],
  ["equip", { slot: 1, hotbar_slot: 9 }],
  ["equip", { slot: -1 }],
  ["mine", { position: { x: 1, y: 2, z: 3 } }],
  ["place", { jump: "yes" }],
  ["place", { face: "Up" }],
  ["interact", { if_open: true }],
  ["interact", { if_block: "oak_door" }],
  ["interact", { if_block: "minecraft:Oak" }],
  ["interact", { if_block: "minecraft:" }],
  ["interact", { if_entity: "player" }],
  ["interact", { if_entity: "minecraft:cow" }],
  ["interact", { if_entity: "cow", if_block: "minecraft:dirt" }],
  ["interact", { if_entity: "cow", if_open: true }],
  ["interact", { if_entity: "" }],
  ["use", { duration_ms: 49 }],
  ["use", { item_use: "bow" }],
  ["craft", {}],
  ["craft", { recipe: "diamond_sword" }],
  ["chat", {}],
  ["chat", { message: " \t\u3000" }],
  ["chat", { message: "a".repeat(161) }],
  ["chat", { message: "😀".repeat(81) }],
  ["chat", { message: ["a"] }],
  ["wait", { duration_ms: 10_001 }],
  ["wait", { after: -1 }],
  ["wait", { after: 0.5 }],
  ["wait", { after: 9007199254740992 }],
  ["act", {}],
  ["act", { steps: [] }],
  ["act", { steps: Array.from({ length: 7 }, () => ({ action: "jump" })) }],
  ["act", { steps: [{ action: "jump" }], observe_after: true }],
  ["act", { steps: { action: "jump" } }],
  ...[
    { action: "wait" },
    { action: "chat", message: "hi" },
    { action: "stop" },
    { action: "turn", yaw: 1 },
    { action: "act", steps: [] },
    { action: "jump", request_id: "a" },
    { action: "interact", if_block: "minecraft:dirt" },
    { action: "look", observe_after: true },
    { action: "equip" },
    { yaw: 1 },
    "jump",
    null,
  ].map((bad): [string, JsonObject] => [
    "act",
    { steps: [{ action: "jump" }, bad] },
  ]),
  ["stop", { all: true }],
  ["respawn", { agent: "Quin" }],
];

const writtenCases = (): Case[] => [
  ...actions.map(([tool, args]) => use(PIP, tool, args, { expect: "same" })),
  ...actions.map(([tool, args], i) =>
    use(PIP, tool, { ...args, request_id: `Again_${i}-x` }, { expect: "same" })
  ),
  // The same request again, with its defaults written out, and another under its name.
  use(PIP, "look", { request_id: "r1" }),
  use(PIP, "look", { yaw: 0, pitch: 0.0, request_id: "r1" }),
  use(PIP, "look", { request_id: "r1", observe_after: true }),
  no(PIP, "look", { yaw: 1, request_id: "r1" }, "REQUEST_ID_CONFLICT"),
  // Another player's request of the same name is another one.
  use(QUIN, "look", { yaw: 1, request_id: "r1" }),
  // Looks after actions.
  use(PIP, "move", { observe_after: true, forward: 1, duration_ms: 200 }),
  use(PIP, "look", { observe_after: true, yaw: 30 }),
  use(PIP, "look", { observe_after: false, yaw: -30 }),
  use(PIP, "wait", { observe_after: true, duration_ms: 70 }),
  // An emoji is two of the 160 characters.
  use(PIP, "chat", { message: "😀".repeat(80) }),
  no(PIP, "chat", { message: " /kill" }, "PLAYER_ACTION_FORBIDDEN"),
  no(PIP, "chat", { message: "a§b" }, "PLAYER_ACTION_FORBIDDEN"),
  no(PIP, "attack", {}, "NO_TARGET"),
  no(PIP, "attack", { if_mob: "zombie" }, "NO_TARGET"),
  use(PIP, "status"),
  use(PIP, "inventory"),
  use(PIP, "observe", { image: false }),
  ...["glance", "low", "medium", "high"].map((quality) =>
    use(PIP, "observe", { quality })
  ),
  use(PIP, "observe"),
  ...refused.map(([tool, args]) =>
    use(PIP, tool, args, { expect: "invalid", sends: 0 })
  ),
  // Tools of others, and names that only look like tools.
  ...[
    "agent",
    "jobs",
    "agent_goal",
    "embodied_agent",
    "execute_command",
    "world",
    "turn",
    "batch",
    "Observe",
    "toString",
    "constructor",
    "__proto__",
    "",
  ].map((name) => use(PIP, name, {}, { expect: "refused", sends: 0 })),
  ...["act", "chat", "status", "wait"].flatMap((name) =>
    [ADMIN, TEAM].map((who) =>
      use(who, name, {}, { expect: "refused", sends: 0 })
    )
  ),
  // A player that is not in survival mode, and one that does not exist.
  ...["observe", "status", "inventory", "jump", "wait"].flatMap((name) => [
    no(CRE, name, {}, "PLAYER_MODE_UNAVAILABLE"),
    no(GONE, name, {}, "AGENT_NOT_FOUND"),
  ]),
  use(CRE, "release"),
  use(PIP, "release"),
  use(PIP, "release"),
  use(PIP, "jump"),
];

/** Events and the waits that they end. */
const waitCases = (): Case[] => [
  use(PIP, "wait", { duration_ms: 900 }, { during: [150, tell(PIP, CHAT)] }),
  use(PIP, "wait", { duration_ms: 900 }, { during: [150, tell(PIP, HIT)] }),
  use(
    PIP,
    "wait",
    { duration_ms: 900, observe_after: true },
    { during: [150, tell(PIP, NOISE)] }
  ),
  // Events of the time between two waits.
  use(
    PIP,
    "wait",
    { duration_ms: 900, after: 3 },
    {
      before: (side) => [CHAT, HIT, NOISE].forEach((n) => tell(PIP, n)(side)),
    }
  ),
  use(PIP, "wait", { duration_ms: 80, after: 6 }),
  use(PIP, "wait", { duration_ms: 80, after: 9e15 }),
  use(PIP, "wait", { duration_ms: 80, after: 0, observe_after: true }),
  use(PIP, "observe", { image: false }),
  // Nobody hears what another player hears.
  use(QUIN, "observe", { image: false }),
  use(QUIN, "wait", { duration_ms: 60, after: 0 }),
  // A chat reaches the others and wakes them.
  use(
    QUIN,
    "wait",
    { duration_ms: 900, observe_after: true },
    {
      during: [
        120,
        (side) => send(side, use(PIP, "chat", { message: "Come!" })),
      ],
    }
  ),
  use(PIP, "wait", { duration_ms: 60, after: 0 }),
  // Longer than the time after which a bridge asks again anyway.
  use(PIP, "wait", { duration_ms: 1500 }, { looks: 1 }),
  // A stop from the same player ends it, and what waits behind it.
  use(
    PIP,
    "wait",
    { duration_ms: 4000 },
    {
      expect: "failure",
      during: [200, (side) => send(side, use(PIP, "stop"))],
    }
  ),
];

// ── Scenes ─────────────────────────────────────────────────────────────────

const showing =
  (scene: Scene, odd: JsonObject = {}) =>
  (side: AnySide) => {
    world(side).scene = scene;
    world(side).oddView = odd;
  };
const settle = (side: AnySide) => {
  world(side).oddView = {};
  world(side).oddState = {};
  world(side).blind = false;
};

/** Many random views, through every tool that shows one. */
function sceneCases(): Case[] {
  const next = random(seed * 7919);
  const cases: Case[] = [];
  const ways: Array<[string, JsonObject]> = [
    ["observe", { image: false }],
    ["observe", { image: false }],
    ["look", { observe_after: true }],
    ["wait", { observe_after: true, duration_ms: 50 }],
    ["status", {}],
    ["inventory", {}],
  ];
  for (let i = 0; i < 260; i++) {
    const [tool, args] = ways[i % ways.length]!;
    // Some are too large for the reply and are kept as a resource.
    const scene = randomScene(next, i % 40 === 7 ? 900 : 24);
    cases.push(use(PIP, tool, args, { before: showing(scene) }));
  }
  for (const quality of ["glance", "low"])
    cases.push(
      use(
        PIP,
        "observe",
        { quality },
        { before: showing(randomScene(next, 900)) }
      )
    );
  // An angle at which this system's sine or cosine is not exact enough to give the same direction.
  let yaw = 1;
  const basis = () => JSON.stringify(cameraBasis(yaw, 10.123456789));
  while (basis() === withExactTrig(basis)) yaw++;
  const turned = (side: AnySide) =>
    void (world(side).agents.get("agent_fake1_a")!.yaw = yaw);
  cases.push(use(PIP, "observe", {}, { before: turned }));
  return cases;
}

/** Views and states that no pack sends. Nothing of them may get out by accident. */
function oddCases(): Case[] {
  const scene = randomScene(random(5));
  const cases: Case[] = [];
  const odd: JsonObject[] = [
    { blocks: null },
    { visible: null },
    { inventory: null },
    { inventory: { selected_slot: 1 } },
    { self: null },
    { camera: null },
    { camera: { eye: null, yaw: 1, pitch: 40 } },
    { camera: { yaw: 1, pitch: 40, eye: {} } },
    { senses: null },
    { senses: [] },
    { hunger: null, on_ground: null, effects: null },
    { crosshair: null, crosshair_entity: null },
    { blocks: [], visible: [], crosshair: null },
    {
      visible: [{ type: "pig", entity_id: "-77702", distance: 1, bearing: 2 }],
    },
    { visible: [{ entity_id: "-77702" }] },
    { generation: "next-world" },
    { blocks: [{ block: "minecraft:dirt", distance: 1 }] },
    {
      blocks: [
        { block: "minecraft:dirt", distance: 2, position: { x: 81235 } },
      ],
    },
  ];
  for (const more of odd)
    for (const [tool, args] of [
      ["observe", { image: false }],
      ["observe", { quality: "glance" }],
      ["status", {}],
      ["inventory", {}],
      ["look", { observe_after: true }],
      ["wait", { observe_after: true, duration_ms: 50, after: 0 }],
    ] as Array<[string, JsonObject]>)
      cases.push(
        use(PIP, tool, args, {
          expect: "same",
          before: showing(scene, more),
          after: settle,
        })
      );
  const states: JsonObject[] = [
    { agent_id: "agent_fake2_a" },
    { generation: "next-world" },
    { rotation: null },
    { name: null, health: null, selected_slot: null },
    { action: null },
    { action: { state: "completed" } },
    { action: { state: "completed", action: "move", evidence: null } },
    {
      action: {
        state: "completed",
        action: "move",
        elapsed_ticks: 3,
        evidence: { initial_position: { x: 1 }, final_position: {} },
      },
    },
    { action: { state: "completed", action: "wait", evidence: { wake: "x" } } },
    { action: { state: "failed", reason: "agent_fake2_a", evidence: {} } },
  ];
  for (const oddState of states)
    for (const [tool, args] of [
      ["status", {}],
      ["observe", { image: false }],
      ["look", { observe_after: true }],
      ["wait", { duration_ms: 50 }],
    ] as Array<[string, JsonObject]>)
      cases.push(
        use(PIP, tool, args, {
          expect: "same",
          before: (side) => {
            showing(scene)(side);
            world(side).oddState = oddState;
          },
          after: settle,
        })
      );
  // Looking around fails at the end of an action, which still counts.
  for (const [tool, args] of [
    ["move", {}],
    ["wait", { duration_ms: 50, after: 0 }],
  ] as Array<[string, JsonObject]>)
    cases.push(
      use(
        PIP,
        tool,
        { ...args, observe_after: true },
        {
          before: (side) => {
            world(side).blind = true;
          },
          after: settle,
        }
      )
    );
  return cases;
}

// ── Control ────────────────────────────────────────────────────────────────

const A1 = as(ADMIN, "one");
const byAdmin = (args: JsonObject, who = A1) => use(who, "agent", args);
const pip = { agent: "Pip" };

const controlCases = (): Case[] => [
  // An administrator holds the player. The player can look, but not act.
  byAdmin({ ...pip, action: "jump" }),
  no(PIP, "jump", {}, "CONTROL_IN_USE"),
  no(PIP, "act", { steps: [{ action: "jump" }] }, "CONTROL_IN_USE"),
  use(PIP, "observe", { image: false }),
  use(PIP, "observe"),
  use(PIP, "status"),
  byAdmin({ action: "release" }),
  // And the other way round.
  use(PIP, "jump"),
  use(
    A1,
    "agent",
    { ...pip, action: "jump" },
    { expect: "failure", says: "CONTROL_IN_USE" }
  ),
  byAdmin({ ...pip, action: "status" }),
  // Two clients with the same token are two controllers.
  no(as(PIP, "second"), "jump", {}, "CONTROL_IN_USE"),
  use(as(PIP, "second"), "status"),
  use(as(PIP, "second"), "release"),
  no(as(PIP, "second"), "look", {}, "CONTROL_IN_USE"),
  use(PIP, "release"),
  use(as(PIP, "second"), "look"),
  no(PIP, "look", {}, "CONTROL_IN_USE"),
  use(as(PIP, "second"), "release"),
  // The players of others go on.
  use(QUIN, "jump"),
  use(REX, "jump"),
  use(PIP, "release"),
  use(QUIN, "look"),
  // A release while an action runs.
  use(
    PIP,
    "wait",
    { duration_ms: 4000 },
    {
      expect: "failure",
      says: "SESSION_CLOSED",
      during: [250, (side) => send(side, use(PIP, "release"))],
    }
  ),
  // The pack takes a player from a silent controller, and an administrator takes over.
  use(
    PIP,
    "wait",
    { duration_ms: 4000 },
    {
      expect: "failure",
      during: [250, ({ pack }) => pack.world.expireLeases()],
    }
  ),
  use(
    PIP,
    "wait",
    { duration_ms: 700 },
    {
      expect: "same",
      during: [
        200,
        async (side) => {
          const answer = await send(side, byAdmin({ ...pip, action: "jump" }));
          assert(JSON.stringify(answer!.body).includes("CONTROL_IN_USE"));
        },
      ],
    }
  ),
  // The administrator changes the world while the player acts.
  use(
    PIP,
    "wait",
    { duration_ms: 900 },
    {
      expect: "same",
      during: [
        200,
        (side) =>
          send(side, use(ADMIN, "execute_command", { command: "say 1" })),
      ],
    }
  ),
  use(PIP, "release"),
  byAdmin({ ...pip, action: "leave" }),
  no(PIP, "observe", {}, "NOT_JOINED"),
  no(PIP, "inventory", {}, "NOT_JOINED"),
  use(PIP, "status"),
  no(PIP, "jump", {}, "CONTROL_IN_USE"),
  byAdmin({ action: "release" }),
  no(PIP, "jump", {}, "NOT_JOINED"),
  use(PIP, "release"),
  byAdmin({ ...pip, action: "join" }),
  byAdmin({ action: "release" }),
  use(PIP, "observe", { image: false }),
  // Dead players can look at themselves and respawn.
  no(PIP, "jump", {}, "DEAD", {
    before: (side) => {
      world(side).agents.get("agent_fake1_a")!.lifecycle = "dead";
    },
  }),
  use(PIP, "status"),
  // The simulated world has no bed to respawn in.
  no(PIP, "respawn", {}, "NOT_JOINED", {
    after: (side) => {
      world(side).agents.get("agent_fake1_a")!.lifecycle = "alive";
    },
  }),
  byAdmin({ action: "remove", agent: "Rex" }, as(ADMIN, "two")),
  use(REX, "release", {}, { expect: "same" }),
  no(REX, "status", {}, "", { expect: "same" }),
];

// ── Lost and late ──────────────────────────────────────────────────────────

const onTask =
  (n: number, reply: ReturnType<Script>): Script =>
  (_task, nth) =>
    nth === n ? reply : undefined;

/** Failures as a pack or the way to it causes them, on the first and on the second task. */
const lostCases = (): Case[] =>
  (
    [
      ["jump", {}],
      ["look", { observe_after: true }],
      ["wait", { duration_ms: 200 }],
      ["act", { steps: [{ action: "jump" }] }],
      ["status", {}],
      ["inventory", {}],
      ["observe", { image: false }],
      ["observe", { quality: "glance" }],
      ["observe", {}],
    ] as Array<[string, JsonObject]>
  ).flatMap(([tool, args]) => [
    ...[0, 1].flatMap((n) => [
      use(PIP, tool, args, {
        expect: "same",
        script: onTask(n, { drop: true }),
      }),
      use(PIP, tool, args, {
        expect: "same",
        script: onTask(n, {
          statusCode: -1,
          statusMessage: "agent_fake2_a holds it at 81235 71",
        }),
      }),
      use(PIP, tool, args, {
        expect: "same",
        script: onTask(n, {
          statusCode: -1,
          statusMessage: "AGENT_BUSY: agent_fake2_a -77701",
        }),
      }),
      use(PIP, tool, args, {
        expect: "same",
        script: onTask(n, { statusCode: 0, data: null as never }),
      }),
      use(PIP, tool, args, {
        expect: "same",
        script: onTask(n, { statusCode: 0, data: { x: 81235 } }),
      }),
      use(PIP, tool, args, {
        expect: "same",
        script: onTask(n, {
          notStarted: true,
          statusCode: -1,
          statusMessage: "81235",
        } as never),
      }),
    ]),
    ...[0, 1].map((n) =>
      use(PIP, tool, args, {
        expect: "same",
        hangUp: 60,
        script: onTask(n, { silent: true }),
      })
    ),
    use(PIP, "release"),
  ]);

/** A client that hangs up has its action cancelled, and the player is free for the next one. */
const hangUpCases = (): Case[] =>
  [30, 120, 400].flatMap((hangUp) => [
    use(PIP, "wait", { duration_ms: 5000 }, { hangUp }),
    use(PIP, "status"),
    use(
      PIP,
      "act",
      { steps: [{ action: "jump" }, { action: "jump" }] },
      { hangUp }
    ),
    use(PIP, "jump"),
  ]);

async function compareRestarts(executable: string): Promise<void> {
  const pair = await begin(executable);
  // The world starts again during a wait.
  await compare(pair, "world restarts", [
    use(PIP, "jump"),
    use(
      PIP,
      "wait",
      { duration_ms: 3000 },
      {
        expect: "failure",
        during: [
          200,
          async ({ pack }) => {
            pack.world.restart("next-world");
            pack.generation = "next-world";
            await pack.drop();
          },
        ],
      }
    ),
    no(PIP, "observe", {}, "NOT_JOINED"),
    use(PIP, "status"),
    no(PIP, "jump", {}, "NOT_JOINED"),
  ]);
  // The bridge starts again. The pack still leaves the player to the old controller.
  await both(pair, async (side) => {
    await side.stop();
    await side.start();
    await side.pack.settle();
  });
  await compare(pair, "bridge restarts", [
    byAdmin({ ...pip, action: "join" }),
    byAdmin({ action: "release" }),
    use(PIP, "observe", { image: false }),
    use(PIP, "jump"),
  ]);
  // No pack at all.
  await both(pair, ({ pack }) => pack.stop());
  for (const [tool, args] of actions.slice(0, 6).concat([
    ["observe", {}],
    ["status", {}],
    ["inventory", {}],
    ["release", {}],
  ])) {
    const [a, b] = await both(pair, async (side) =>
      told(side, use(PIP, tool, args), await send(side, use(PIP, tool, args)))
    );
    same(`${tool} without a pack`, a, b);
  }
  await both(pair, (side) => side.stop());
}

// ── Lists and resources ────────────────────────────────────────────────────

async function compareLists(pair: Pair): Promise<void> {
  for (const method of [
    "tools/list",
    "resources/list",
    "resources/templates/list",
    "prompts/list",
    "server/discover",
    "nope",
  ]) {
    const [a, b] = await both(pair, (side) => ask(side, PIP, method, ""));
    // The schemas name their own members.
    search(
      `Blood ${method}`,
      JSON.stringify(b.body).replaceAll('"request_id":', "")
    );
    if (method === "tools/list") {
      const tools = (answer: typeof a) =>
        (answer.body["result"] as { tools: JsonObject[] }).tools;
      assert.equal(tools(a).length, 21);
      // The model reads the list in this order.
      same(
        "order of tools",
        tools(a).map((t) => t["name"]),
        tools(b).map((t) => t["name"])
      );
      for (const [i, theirs] of tools(a).entries())
        same(`tool ${theirs["name"] as string}`, theirs, tools(b)[i]);
    } else if (method !== "server/discover") same(method, a, b);
  }
}

/** A player reads its own large results, and nobody reads another's. */
async function compareResources(pair: Pair): Promise<void> {
  const scene = randomScene(random(9), 900);
  const got = await both(pair, async (side) => {
    showing(scene)(side);
    const { body } = (await send(
      side,
      use(PIP, "observe", { image: false })
    )) as { body: JsonObject };
    const uri = /minecraft:\/\/results\/[\w-]+/.exec(JSON.stringify(body))![0];
    const out: Array<{
      token: string;
      page: string;
      status: number;
      text: string;
      found: boolean;
    }> = [];
    for (const who of [PIP, as(PIP, "second"), QUIN, CRE, ADMIN, TEAM])
      for (const page of ["index", "data-0", "image-0", "../index", "nope"]) {
        const { status, body } = await ask(
          side,
          who,
          "resources/read",
          `"uri":"${uri}/${page}",`
        );
        const text = JSON.stringify(sorted(body))
          .replace(/(createdAt|expiresAt)(\\*":)\d{13}/g, "$1$20")
          .replaceAll(uri, "RESULT");
        if (who.path === "/mcp/player") search("resource", text);
        out.push({
          token: who.token,
          page,
          status,
          text,
          found: !text.includes('"error"'),
        });
      }
    return out;
  });
  assert.equal(got[0].filter(({ found }) => found).length, 4);
  assert(got[0].every(({ found, token }) => !found || token === PIP.token));
  same("kept results", ...got);
  // What only administrators or teams may read, receipts and diagnostics above all.
  for (const uri of [
    "minecraft://diagnostics/tools",
    "minecraft://diagnostics",
    "minecraft://operations/x",
    "minecraft://blocks/a",
    "minecraft://goals/help",
    "minecraft://results/",
    "minecraft://results/x/index",
    "file:///etc/hosts",
    "",
  ]) {
    const [a, b] = await both(pair, (side) =>
      ask(side, PIP, "resources/read", `"uri":"${uri}",`)
    );
    assert(a.body["error"], uri);
    // It repeats the address that was asked for.
    if (uri)
      search(`resource ${uri}`, JSON.stringify(b.body).replaceAll(uri, ""));
    same(`resource ${uri}`, a, b);
  }
  // A lost answer names a receipt to administrators, never to the player. Its ID opens nothing.
  const receipts = await both(pair, async (side) => {
    side.pack.seen.length = 0;
    side.pack.world.begin(onTask(0, { drop: true }));
    const answer = await send(side, use(PIP, "jump"));
    const { id } = side.pack.seen.find(({ task }) => !isRenewal(task))!.task;
    await side.pack.settle();
    side.pack.world.begin(undefined);
    const out = [JSON.stringify(answer!.body)];
    search("lost answer", out[0]!);
    for (const who of [PIP, QUIN]) {
      const { body } = await ask(
        side,
        who,
        "resources/read",
        `"uri":"minecraft://operations/${id}",`
      );
      out.push(JSON.stringify(body).replaceAll(id, "TASK"));
      assert(body["error"], "a player read a receipt");
    }
    return out;
  });
  same("receipts", ...receipts);
}

// ── Many players at once ───────────────────────────────────────────────────

/** Three players and two administrators act at the same time, each in its own order. */
async function compareCrowd(pair: Pair, rounds: number): Promise<void> {
  const next = random(seed * 104_729);
  const lanes: Case[][] = [PIP, QUIN, REX].map((who) =>
    Array.from({ length: rounds }, (_, i) => ({
      ...randomCase(next, who),
      ...(i % 9 === 8 ? { tool: "observe", args: { quality: "low" } } : {}),
    }))
  );
  lanes.push(
    Array.from({ length: rounds }, (_, i) =>
      i % 3
        ? use(as(ADMIN, "crowd"), "agent", {
            agent: "Cre",
            action: i % 2 ? "jump" : "status",
          })
        : use(as(ADMIN, "watch"), "agent", { action: "status", agent: "Pip" })
    )
  );
  const results = await both(pair, async (side) => {
    side.pack.seen.length = 0;
    const started = Date.now();
    const answers = await Promise.all(
      lanes.map(async (cases) => {
        const out: string[] = [];
        for (const c of cases) {
          const { kind, text, images } = await told(
            side,
            c,
            await send(side, c)
          );
          // Who hears a chat first, and what the administrator finds running, is a matter of luck.
          const events = /"(?:events|cursor)\\*":|"status"/.test(text);
          out.push(
            c.who.path === "/mcp" || events
              ? kind
              : JSON.stringify([
                  kind,
                  text,
                  images.length,
                  images.map((i) =>
                    Bun.hash(
                      decodePng(Buffer.from(i, "base64")).pixels
                    ).toString()
                  ),
                ])
          );
        }
        return out;
      })
    );
    await side.pack.settle();
    // Every player's actions in the order in which its pack got them.
    const sent = [PIP, QUIN, REX].map((who) =>
      side.pack.seen
        .filter(
          ({ task }) =>
            task.type === "agentOp" &&
            task.access?.playerId === ID.get(who.token) &&
            !isRenewal(task)
        )
        .map(({ task }) => plainTask(side, task, started))
        .filter((task) => (task["input"] as JsonObject)["action"] !== "status")
        .map((task) => JSON.stringify(task).replace(/ID\d+/g, "ID"))
    );
    return { answers, sent };
  });
  for (const [i, answers] of results[0].answers.entries())
    for (const [j, answer] of answers.entries()) {
      const c = lanes[i]![j]!;
      same(
        `crowd: ${c.who.token} ${c.tool} ${JSON.stringify(c.args)}`,
        answer,
        results[1].answers[i]![j]
      );
    }
  same("tasks of the crowd", results[0].sent, results[1].sent);
}

// ── Random calls ───────────────────────────────────────────────────────────

/** A random call, mostly a good one. */
function randomCase(next: () => number, who: Who): Case {
  const chance = (percent: number) => next() * 100 < percent;
  const of = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const [tool, usual] = of(actions);
  const args = structuredClone(usual);
  if (tool === "move") args["duration_ms"] = 50 + Math.floor(next() * 300);
  if (tool === "wait") args["duration_ms"] = 50 + Math.floor(next() * 200);
  if (tool === "look" && chance(70))
    args["yaw"] = Math.round(next() * 360_000 - 180_000) / 1000;
  if (["move", "look", "wait"].includes(tool) && chance(50))
    args["observe_after"] = chance(80);
  if (chance(25)) args["request_id"] = `q${Math.floor(next() * 12)}`;
  return use(who, tool, args, { expect: "same" });
}

/** Changes one thing about good arguments. */
function mutate(next: () => number, args: JsonObject): JsonObject | string {
  const of = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const odd = of([
    null,
    true,
    "",
    "a",
    "é😀",
    -1,
    0,
    0.5,
    1e21,
    50,
    3000,
    [],
    {},
    [1],
    { action: "jump" },
    "minecraft:dirt",
    "player",
  ]);
  const keys = Object.keys(args);
  const more = [
    "request_id",
    "observe_after",
    "duration_ms",
    "after",
    "steps",
    "jump",
    "if_mob",
    "if_block",
    "if_open",
    "if_entity",
    "slot",
    "hotbar_slot",
    "gait",
    "agent",
    "agent_id",
    "wait_ms",
    "guard",
    "action",
    "constructor",
  ];
  const steps = args["steps"];
  if (Array.isArray(steps) && next() < 0.6) {
    const at = Math.floor(next() * steps.length);
    const step = steps[at] as JsonObject;
    const changed = [...steps];
    const other = mutate(next, step);
    changed[at] = typeof other === "string" ? odd : other;
    return { ...args, steps: changed };
  }
  const pick = next();
  if (pick < 0.15 && keys.length) {
    const { [of(keys)]: _, ...rest } = args;
    return rest;
  }
  if (pick < 0.55 && keys.length) return { ...args, [of(keys)]: odd };
  // Twice the same member: the last one counts.
  if (pick < 0.65 && keys.length)
    return `${JSON.stringify(args).slice(0, -1)},"${of(keys)}":${JSON.stringify(odd)}}`;
  return { ...args, [of(more)]: odd };
}

function randomCases(count: number): Case[] {
  const next = random(seed);
  const of = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const good = Array.from({ length: count }, (): Case => {
    const who = of([PIP, PIP, PIP, QUIN, REX, as(PIP, "second"), CRE]);
    const pick = next();
    if (pick < 0.12)
      return use(
        who,
        of(["status", "inventory", "observe"]),
        {},
        { expect: "same", before: showing(randomScene(next)) }
      );
    if (pick < 0.16) return use(who, "release");
    if (pick < 0.22)
      return {
        ...byAdmin({
          agent: of(["Pip", "Quin", "Rex"]),
          action: of(["jump", "status", "stop"]),
        }),
        expect: "same",
      };
    if (pick < 0.26) return byAdmin({ action: "release" });
    const c = randomCase(next, who);
    const event = of([CHAT, HIT, NOISE]);
    if (pick < 0.36)
      c.during = [20 + Math.floor(next() * 60), tell(of([PIP, QUIN]), event)];
    else if (pick < 0.42)
      c.script = onTask(Math.floor(next() * 2), { drop: true });
    else if (pick < 0.7) c.args = mutate(next, c.args as JsonObject);
    if (next() < 0.3) c.before = showing(randomScene(next));
    return c;
  });
  return good;
}

// ── Running ────────────────────────────────────────────────────────────────

const PACKS: Array<[string, PairSetup, ((side: AnySide) => void)?]> = [
  ["no reports", { capabilities: { agentEvents: false } }],
  ["an old protocol", { legacy: true }],
  [
    "a pack without player tokens",
    {},
    (side) => void (world(side).knowsPlayers = false),
  ],
  [
    "a pack without views in receipts",
    {},
    (side) => void (world(side).addsViews = false),
  ],
];

async function runPart(part: Part, executable: string): Promise<boolean> {
  const started = Date.now();
  // Only a call may change who owns a player. When a bridge notices a loss by
  // itself depends on its timer of 3 seconds; agents.ts compares that.
  const holdLeases = (pair: Pair) => {
    for (const { pack } of [pair.ts, pair.blood]) {
      pack.world.renewsAll = true;
      pack.world.leaseMs = Infinity;
    }
  };
  const withPair = async (
    setup: PairSetup,
    work: (pair: Pair) => Promise<void>
  ) => {
    const pair = await begin(executable, setup);
    try {
      await work(pair);
    } finally {
      await pair.stop();
    }
    // A log is for the owner of the server, but tokens are for nobody.
    if (
      /parity-(?:admin|team|other|player|quin|rex|cre|gone)/.test(
        pair.log.join("")
      )
    )
      fail("a log holds a token");
  };
  switch (part) {
    case "calls":
      await withPair({}, async (pair) => {
        await compareLists(pair);
        await compare(pair, "written calls", writtenCases());
        await compare(pair, "waits", waitCases());
      });
      break;
    case "scenes":
      await withPair({}, async (pair) => {
        await compare(pair, "random views", sceneCases());
        await compare(pair, "odd views", oddCases());
        await compareResources(pair);
      });
      break;
    case "control":
      await withPair({}, async (pair) => {
        holdLeases(pair);
        await compare(pair, "control", controlCases());
      });
      break;
    case "lost":
      await withPair({}, async (pair) => {
        await compare(pair, "lost answers", lostCases());
        await compare(pair, "hang-ups", hangUpCases());
      });
      await compareRestarts(executable);
      break;
    case "packs":
      for (const [name, setup, change] of PACKS)
        await withPair(setup, async (pair) => {
          for (const side of [pair.ts, pair.blood]) change?.(side);
          await compare(pair, name, [
            ...actions.map(([tool, args]) =>
              use(PIP, tool, args, { expect: "same" })
            ),
            ...["status", "inventory", "observe"].map((tool) =>
              use(PIP, tool, {}, { expect: "same" })
            ),
            use(
              PIP,
              "wait",
              { duration_ms: 60, after: 0, observe_after: true },
              { expect: "same" }
            ),
            use(PIP, "observe", { image: false }, { expect: "same" }),
            // The bridge asks again before the action has ended.
            use(
              PIP,
              "move",
              { observe_after: true },
              { expect: "same", looks: 2 }
            ),
            use(PIP, "release"),
          ]);
        });
      break;
    case "crowd":
      await withPair({}, (pair) => compareCrowd(pair, 60));
      break;
    case "random":
      await withPair({}, async (pair) => {
        holdLeases(pair);
        await compare(pair, "random calls", randomCases(400));
      });
      break;
  }
  for (const [name, { reason, parts }] of Object.entries(KNOWN)) {
    const count = seenKnown.get(name) ?? 0;
    if (count) console.log(`known difference ${name} (${count}): ${reason}`);
    if (count && !parts.includes(part))
      fail(`Known difference ${name} is new in part ${part}`);
    // Which random calls come up depends on the seed.
    if (!count && parts.includes(part) && part !== "random")
      fail(`Known difference ${name} no longer occurs in ${part}`);
  }
  console.log(
    `${part}, seed ${seed}: ${checks} comparisons (${kinds.success} calls succeed, ${kinds.failure} fail, ${kinds.invalid} invalid, ${kinds.refused} refused, ${kinds.gone} hung up on TypeScript), ${tasksCompared} tasks, ${searched} answers searched, ${failures} mismatches, ${Math.round((Date.now() - started) / 1000)} s`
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
process.exit(codes.every((code) => code === 0) ? 0 : 1);
