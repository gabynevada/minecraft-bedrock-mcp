/**
 * Sends the same tool calls to the TypeScript bridge and to the Blood bridge, each with its own
 * simulated pack and world, and requires the same tasks and the same results.
 *
 *     blood build -o bridge && bun parity/tools.ts [path/to/bridge]
 *
 * Every accepted difference is in KNOWN_DIFFERENCES with its reason. A difference that no longer
 * shows up fails the run too, so the list cannot go stale.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { FakePack } from "../../../tests/helpers/fake-pack.js";
import { FakeWorld, makePlayer } from "../../../tests/helpers/fake-world.js";
import { startHarness } from "../../../tests/helpers/harness.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** What the pack answers instead of its usual reply. "silence" never answers the call. */
type Script = (task: Task) => Partial<TaskResult> | "silence" | undefined;

interface Case {
  tool: string;
  /** A string is sent as it is, for JSON that `JSON.stringify` cannot write. */
  args: JsonObject | string;
  /** `same` only requires that both bridges agree; generated cases use it. */
  expect: "success" | "failure" | "invalid" | "same";
  script?: Script;
  known?: keyof typeof KNOWN_DIFFERENCES;
}

interface Outcome {
  /** Set when the arguments were refused. */
  invalid?: string;
  envelope?: JsonObject;
  tasks: JsonObject[];
}

interface Side {
  name: string;
  url: string;
  token: string;
  pack: FakePack;
  world: ScriptedWorld;
}

/** Changes both outcomes so that the rest compares strictly, after checking the difference. */
type Settle = (ts: Outcome, blood: Outcome, side: Side) => Promise<void> | void;

const KNOWN_DIFFERENCES = {
  noPlayerNames: {
    reason:
      "hub.blood does not keep the names of registered players yet, so Blood reports none.",
    settle: (ts, blood) => {
      assert.equal(ts.envelope?.["message"], "Found 2 players online");
      assert.deepEqual(dataOf(ts)["result"], [
        { name: "Gaby", isLocal: true },
        { name: "Ann Lee", isLocal: false },
      ]);
      assert.equal(blood.envelope?.["message"], "Found 0 players online");
      assert.deepEqual(dataOf(blood)["result"], []);
      for (const side of [ts, blood]) {
        delete side.envelope!["message"];
        delete dataOf(side)["result"];
      }
    },
  },
  noConnectTime: {
    reason:
      "hub.blood does not record when the pack connected yet, so Blood reports null.",
    settle: (ts, blood) => {
      const [a, b] = [ts, blood].map((o) => dataOf(o)["result"] as JsonObject);
      assert.match(words(a!["connectedAt"]), /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
      assert.equal(b!["connectedAt"], null);
      delete a!["connectedAt"];
      delete b!["connectedAt"];
    },
  },
  largeResultInline: {
    reason:
      "Blood has no MCP resources, so it sends results over 32 KB inline. The retained TypeScript result must hold the same data.",
    settle: async (ts, _blood, side) => {
      const delivery = ts.envelope?.["delivery"] as JsonObject | undefined;
      assert.equal(delivery?.["data"], "resource");
      assert.equal(ts.envelope?.["data"], undefined);
      ts.envelope = await readRetained(side, words(delivery["uri"]));
      hideTimestamp(side, ts.envelope, Date.now() - 60_000);
    },
  },
  noReceipt: {
    reason:
      "Blood keeps no operation receipts and cannot name one, so only the wording of a timeout differs.",
    settle: (ts, blood) => {
      const before = /^((?:\w+ )*error: )?/;
      const [a, b] = [ts, blood].map((o) => words(o.envelope?.["message"]));
      assert.match(
        a!,
        /Task timed out \(10000ms\); outcome unknown: \w+\. Reconcile receipt: minecraft:\/\/operations\//
      );
      assert.match(
        b!,
        /The pack did not answer in time\. The effect is unknown\.$/
      );
      assert.equal(before.exec(a!)![0], before.exec(b!)![0]);
      delete ts.envelope!["message"];
      delete blood.envelope!["message"];
    },
  },
  noPortInMessage: {
    reason:
      "Blood's tools do not know the pack port, so execute_command says 'this bridge' instead.",
    settle: (ts, blood) => {
      const a = words(ts.envelope?.["message"]);
      const b = words(blood.envelope?.["message"]);
      assert.match(a, /port \d+\.$/);
      assert.equal(a.replace(/port \d+\.$/, "this bridge."), b);
      blood.envelope!["message"] = a;
    },
  },
  unsupported: {
    reason:
      "`sequence` and block_query `read` are out of scope. Blood neither advertises nor accepts them.",
    settle: (ts, blood) => {
      assert(ts.envelope, "TypeScript accepts this call");
      assert(blood.invalid, "Blood refuses this call");
      assert.deepEqual(blood.tasks, []);
      Object.assign(ts, { invalid: blood.invalid, tasks: [] });
      delete ts.envelope;
    },
  },
} satisfies Record<string, { reason: string; settle: Settle }>;

/** Differences outside the results of calls. */
const OTHER_DIFFERENCES = [
  "TypeScript greets the world when a pack connects. That happens before the first compared call.",
  "Tool descriptions leave out what Blood does not support; DESCRIPTION_EDITS lists the changes.",
  "The advertised result schema leaves out `error` and `delivery`, which Blood never sends.",
  "Ticking-area names differ. The script checks that each bridge adds and removes the same name.",
];

const DESCRIPTION_EDITS: Record<string, Array<[string, string]>> = {
  execute_command: [["Use batch for many commands; use", "Use"]],
  world: [
    [" (all players, or target), sequence.", " (all players, or target)."],
  ],
  effects: [],
  sounds: [],
  blocks: [
    ["use block_query or scan.", "use block_query."],
    [" sequence accepts 1-100 typed steps, preflighted before edits.", ""],
  ],
  block_query: [
    [
      ", read(exact inclusive bounds {min,max}, volume ≤32768; returns state-preserving grouped cells and RLE under data.result). read automatically retries unknown cells with temporary chunk loading; unknown stays skip, known air is explicit. Optional palette filters read output. Use format:rle to omit advisory cells and regions. For spatial summaries and building-site checks use scan.",
      ".",
    ],
  ],
};

class ScriptedWorld extends FakeWorld {
  script: Script | undefined;

  override executeTask(task: Task): TaskResult {
    const reply = this.script?.(task);
    if (!reply) return super.executeTask(task);
    // A reply for an unknown task is ignored, so the caller waits until it gives up.
    if (reply === "silence")
      return { id: "nobody", statusCode: 0, statusMessage: "" };
    return { id: task.id, statusCode: 0, statusMessage: "", ...reply };
  }
}

function newWorld(): ScriptedWorld {
  const world = new ScriptedWorld({
    players: [makePlayer("Gaby"), makePlayer("Ann Lee")],
  });
  world.time = { absoluteTime: 54321, timeOfDay: 6321, day: 2 };
  world.setBlockDirect(3, 70, 4, "minecraft:oak_log", {
    pillar_axis: "x",
    lit: true,
    age: 3,
  });
  world.setBlockDirect(0, 64, 0, "minecraft:stone");
  return world;
}

function words(value: Json | undefined): string {
  assert(typeof value === "string", `expected text: ${JSON.stringify(value)}`);
  return value;
}

function dataOf(outcome: Outcome): JsonObject {
  return outcome.envelope!["data"] as JsonObject;
}

async function rpc(side: Side, method: string, params: string): Promise<Json> {
  const name = /^"(?:name|uri)":("(?:[^"\\]|\\.)*"),/.exec(params)?.[1];
  const response = await fetch(side.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${side.token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": JSON.parse(name) as string } : {}),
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
  const reply = JSON.parse(line) as { result?: Json; error?: Json };
  assert(reply.result, `${side.name}: ${line}`);
  return reply.result;
}

/** Joins the pages of a result that the TypeScript bridge kept as a resource. */
async function readRetained(side: Side, index: string): Promise<JsonObject> {
  const read = async (uri: string) => {
    const result = (await rpc(
      side,
      "resources/read",
      `"uri":${JSON.stringify(uri)},`
    )) as { contents: Array<{ text: string }> };
    return JSON.parse(result.contents[0]!.text) as JsonObject;
  };
  let text = "";
  let next: Json = (await read(index))["first"]!;
  while (typeof next === "string") {
    const page = await read(next);
    text += words(page["chunk"]);
    next = page["next"]!;
  }
  return JSON.parse(text) as JsonObject;
}

async function call(side: Side, c: Case): Promise<Outcome> {
  side.pack.clearLog();
  side.world.script = c.script;
  const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
  const started = Date.now();
  const result = (await rpc(
    side,
    "tools/call",
    `"name":"${c.tool}","arguments":${args},`
  )) as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ text: string }>;
  };
  const tasks = side.pack.tasksSeen.map(
    (task) => structuredClone(task) as unknown as JsonObject
  );
  const ids = tasks.map((task) => task["id"]);
  for (const task of tasks) delete task["id"];
  hideAreaNames(tasks);

  const envelope = result.structuredContent;
  if (!envelope) {
    assert.equal(result.isError, true, `${side.name} gave no result object`);
    const text = result.content[0]!.text;
    const start = `Input validation error: Invalid arguments for tool ${c.tool}: `;
    assert(text.startsWith(start), `${side.name}: ${text}`);
    return { invalid: text, tasks };
  }
  assert.deepEqual(JSON.parse(result.content[0]!.text), envelope);
  assert.equal(result.isError, envelope["success"] !== true);
  hideTimestamp(side, envelope, started);
  const data = envelope["data"] as JsonObject | undefined;
  if (typeof data?.["id"] === "string") {
    assert.equal(
      data["id"],
      ids[ids.length - 1],
      `${side.name}: wrong task ID`
    );
    data["id"] = "TASK";
  }
  return { envelope, tasks };
}

/** Checks that a result's timestamp, if it has one, is from this call. Then hides it. */
function hideTimestamp(side: Side, envelope: JsonObject, since: number): void {
  const data = envelope["data"] as JsonObject | undefined;
  const stamp = data?.["timestamp"];
  if (!data || stamp === undefined) return;
  assert(
    typeof stamp === "number" && stamp >= since - 2 && stamp <= Date.now() + 2,
    `${side.name}: timestamp ${JSON.stringify(stamp)} is not from this call`
  );
  data["timestamp"] = "NOW";
}

/** Replaces generated ticking-area names with their order of appearance. */
function hideAreaNames(tasks: JsonObject[]): void {
  const names: string[] = [];
  for (const task of tasks) {
    if (typeof task["cmd"] !== "string") continue;
    task["cmd"] = task["cmd"].replace(/\bmcpld_[a-z0-9]+_[a-z0-9]+$/, (n) => {
      if (!names.includes(n)) names.push(n);
      return `AREA_${names.indexOf(n)}`;
    });
  }
}

/** Replaces references with what they point to, and drops branches Blood does not support. */
function plainSchema(node: Json, defs: JsonObject): Json {
  if (Array.isArray(node))
    return node
      .map((item) => plainSchema(item, defs))
      .flatMap((item) => {
        const branch = item as { anyOf?: Json[] } | null;
        const nested =
          branch && typeof branch === "object" && "anyOf" in branch
            ? branch.anyOf!
            : [item];
        return nested.filter((b) => {
          const p = (b as { properties?: Record<string, JsonObject> } | null)
            ?.properties;
          const op = (p?.["action"] ?? p?.["op"])?.["const"];
          return op !== "sequence" && op !== "read";
        });
      });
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

async function compareTools(ts: Side, blood: Side): Promise<number> {
  const list = async (side: Side) =>
    ((await rpc(side, "tools/list", "")) as { tools: JsonObject[] }).tools;
  const [theirs, ours] = await Promise.all([list(ts), list(blood)]);
  assert.deepEqual(
    new Set(ours.map((tool) => tool["name"])),
    new Set(Object.keys(DESCRIPTION_EDITS))
  );
  assert.equal(ours.length, Object.keys(DESCRIPTION_EDITS).length);
  for (const tool of ours) {
    const name = words(tool["name"]);
    const other = theirs.find((t) => t["name"] === name)!;
    let description = words(other["description"]);
    for (const [from, to] of DESCRIPTION_EDITS[name]!) {
      assert(description.includes(from), `${name}: stale description edit`);
      description = description.replace(from, to);
    }
    assert.equal(tool["description"], description, name);
    assert.equal(tool["title"], other["title"], name);
    assert.deepEqual(tool["annotations"], other["annotations"], name);
    const [a, b] = [other, tool].map((t) => {
      const schema = t["inputSchema"] as JsonObject;
      return plainSchema(schema, (schema["$defs"] ?? {}) as JsonObject);
    });
    assert.deepEqual(b, a, `${name}: input schema`);
    const [full, part] = [other, tool].map(
      (t) => (t["outputSchema"] as { properties: JsonObject }).properties
    );
    const { error: _error, delivery: _delivery, ...rest } = full!;
    assert.deepEqual(part, rest, `${name}: result schema`);
  }
  return ours.length;
}

// ── Written cases ──────────────────────────────────────────────────────────

const at = { x: 1, y: 70, z: 2 };
const corner = { x: 4, y: 72, z: 6 };
const only =
  (type: Task["type"], reply: Partial<TaskResult> | "silence"): Script =>
  (task) =>
    task.type === type ? reply : undefined;
const refuse = (statusMessage: string): Partial<TaskResult> => ({
  statusCode: -1,
  statusMessage,
});

const ok = (tool: string, args: Case["args"], more: Partial<Case> = {}) =>
  ({ tool, args, expect: "success", ...more }) as Case;
const fails = (tool: string, args: Case["args"], more: Partial<Case> = {}) =>
  ({ tool, args, expect: "failure", ...more }) as Case;
const invalid = (tool: string, ...list: Case["args"][]) =>
  list.map((args): Case => ({ tool, args, expect: "invalid" }));

const worldCases: Case[] = [
  ...[
    0, 999, 1000, 4999, 5000, 6999.5, 7000, 11000, 13000, 17000, 19000, 24000,
  ].map((time) => ok("world", { action: "set_time", time })),
  ok("world", '{"action":"set_time","time":-0}'),
  ok("world", '{"action":"set_time","time":6000.0}'),
  ok("world", '{"action":"set_time","time":1.2e4}'),
  ok("world", '{"action":"set_time","time":1,"time":2}'),
  ok("world", { action: "get_time" }),
  ...[0, 999, 24000, 1234567, 18000].map((absoluteTime) =>
    ok(
      "world",
      { action: "get_time" },
      {
        script: only("worldOp", {
          data: { absoluteTime, timeOfDay: 0, day: 0 },
        }),
      }
    )
  ),
  fails(
    "world",
    { action: "get_time" },
    { script: only("worldOp", refuse("No clock")) }
  ),
  fails("world", { action: "get_time" }, { script: only("worldOp", {}) }),
  fails(
    "world",
    { action: "get_day" },
    { script: only("worldOp", { statusMessage: "Odd", data: null }) }
  ),
  ok("world", { action: "get_day" }),
  ok("world", { action: "set_weather", weather: "rain" }),
  ok("world", { action: "set_weather", weather: "clear", duration: 0 }),
  ok("world", { action: "set_weather", weather: "thunder", duration: 600 }),
  ok("world", { action: "set_weather", weather: "thunder", duration: 1e21 }),
  fails(
    "world",
    { action: "set_weather", weather: "rain" },
    { script: only("cmd", refuse("Syntax error: unexpected rain")) }
  ),
  ok("world", { action: "get_weather" }),
  ok("world", { action: "get_players" }, { known: "noPlayerNames" }),
  ok("world", { action: "get_world_info" }, { known: "noConnectTime" }),
  ok("world", { action: "get_connection_info" }, { known: "noConnectTime" }),
  ok("world", { action: "send_message", message: "hello there" }),
  ok("world", { action: "send_message", message: "hi", target: "" }),
  ok("world", { action: "send_message", message: "hi", target: "Ann Lee" }),
  ok("world", {
    action: "send_message",
    message: 'quote " slash \\ tab \t line \n é 😀 \u2028 \u0001 \u007f',
    target: 'a"b\\c\n\u0007é',
  }),
  ok(
    "world",
    { action: "send_message", message: "hi" },
    { script: only("cmd", { data: null }) }
  ),
  fails(
    "world",
    { action: "send_message", message: "hi", target: "Nobody" },
    { script: only("cmd", refuse("No targets matched selector")) }
  ),
  fails(
    "world",
    { action: "send_message", message: "hi" },
    { script: only("cmd", { data: { successCount: 0 }, executionMs: 3 }) }
  ),
  fails(
    "world",
    { action: "send_message", message: "hi" },
    { script: only("cmd", "silence"), known: "noReceipt" }
  ),
  ok(
    "world",
    { action: "sequence", steps: [{ type: "get_day" }] },
    { known: "unsupported" }
  ),
  ...invalid(
    "world",
    {},
    { action: "nope" },
    { action: null },
    { action: 5 },
    { action: "get_time", time: 5 },
    { action: "get_time", extra: true },
    { action: "get_players", target: "x" },
    { action: "set_time" },
    { action: "set_time", time: null },
    { action: "set_time", time: "6000" },
    { action: "set_time", time: -1 },
    { action: "set_time", time: 24000.5 },
    { action: "set_time", time: 5, weather: "rain" },
    '{"action":"set_time","time":1e999}',
    '{"action":"set_time","time":2,"time":-2}',
    { action: "set_weather" },
    { action: "set_weather", weather: "Rain" },
    { action: "set_weather", weather: "snow" },
    { action: "set_weather", weather: "rain", duration: -1 },
    { action: "set_weather", weather: "rain", duration: "5" },
    { action: "send_message" },
    { action: "send_message", message: "" },
    { action: "send_message", message: 5 },
    { action: "send_message", message: "hi", target: null },
    { action: "send_message", message: "hi", player: "Gaby" }
  ),
];

const effectsCases: Case[] = [
  ok("effects", { op: "list", player: "Gaby" }),
  ok("effects", { op: "add", player: "Gaby", effect: "speed" }),
  ok("effects", {
    op: "add",
    player: "Gaby",
    effect: "minecraft:night_vision",
    duration: 12.5,
    amplifier: 255,
    particles: false,
  }),
  ok("effects", {
    op: "add",
    player: "Ann Lee",
    effect: "haste",
    duration: 0,
    amplifier: 1.5,
    particles: true,
  }),
  ok("effects", { op: "list", player: "Gaby" }),
  ok("effects", { op: "remove", player: "Gaby", effect: "speed" }),
  ok("effects", { op: "remove", player: "Gaby", effect: "minecraft:speed" }),
  ok("effects", { op: "clear", player: "Gaby" }),
  ok("effects", { op: "clear", player: "Gaby" }),
  ok(
    "effects",
    { op: "list", player: "Gaby" },
    { script: only("effectOp", { data: null }) }
  ),
  ok(
    "effects",
    { op: "list", player: "Gaby" },
    {
      script: only("effectOp", {
        data: { effects: [], op: "from pack", note: 1.0 },
      }),
    }
  ),
  fails("effects", { op: "add", player: "Gaby", effect: "flying" }),
  fails("effects", { op: "add", player: "Gaby", effect: "Speed" }),
  fails("effects", {
    op: "remove",
    player: "Gaby",
    effect: "minecraft:minecraft:speed",
  }),
  fails("effects", { op: "list", player: "Nobody" }),
  fails("effects", { op: "clear", player: 'no player "x"' }),
  fails(
    "effects",
    { op: "clear", player: "Gaby" },
    { script: only("effectOp", refuse("")) }
  ),
  fails(
    "effects",
    { op: "clear", player: "Gaby" },
    { script: only("effectOp", "silence"), known: "noReceipt" }
  ),
  ...invalid(
    "effects",
    {},
    { op: "sequence", steps: [] },
    { op: "add", player: "Gaby" },
    { op: "add", effect: "speed" },
    { op: "add", player: "", effect: "speed" },
    { op: "add", player: "Gaby", effect: "" },
    { op: "add", player: "Gaby", effect: "speed", duration: -1 },
    { op: "add", player: "Gaby", effect: "speed", duration: null },
    { op: "add", player: "Gaby", effect: "speed", amplifier: 256 },
    { op: "add", player: "Gaby", effect: "speed", amplifier: -0.5 },
    { op: "add", player: "Gaby", effect: "speed", particles: "yes" },
    { op: "add", player: "Gaby", effect: "speed", particles: 1 },
    { op: "remove", player: "Gaby" },
    { op: "remove", player: "Gaby", effect: "speed", duration: 5 },
    { op: "list" },
    { op: "list", player: "Gaby", effect: "speed" },
    { op: "clear", player: ["Gaby"] }
  ),
];

const soundsCases: Case[] = [
  ok("sounds", { op: "play_player", player: "Gaby", sound: "random.levelup" }),
  ok("sounds", {
    op: "play_player",
    player: "Ann Lee",
    sound: "it's",
    volume: 0,
    pitch: 0.5,
  }),
  ok("sounds", { op: "play_world", sound: "mob.ghast.scream", ...at }),
  ok("sounds", {
    op: "play_world",
    sound: "a",
    x: 0.1,
    y: -1e-7,
    z: 1e21,
    volume: 1e300,
    pitch: 5e-324,
  }),
  ok(
    "sounds",
    '{"op":"play_world","sound":"a","x":-0.0,"y":1.50,"z":123456789012345680000}'
  ),
  fails("sounds", { op: "play_player", player: "Nobody", sound: "a" }),
  fails("sounds", { op: "play_player", player: "No player", sound: "a" }),
  fails(
    "sounds",
    { op: "play_world", sound: "a", ...at },
    { script: only("soundOp", refuse("")) }
  ),
  ...invalid(
    "sounds",
    {},
    { op: "stop", sound: "a" },
    { op: "play_player", sound: "a" },
    { op: "play_player", player: "Gaby" },
    { op: "play_player", player: "", sound: "a" },
    { op: "play_player", player: "Gaby", sound: "" },
    { op: "play_player", player: "Gaby", sound: "a", x: 1 },
    { op: "play_player", player: "Gaby", sound: "a", volume: -1 },
    { op: "play_world", sound: "a", x: 1, y: 2 },
    { op: "play_world", sound: "a", x: 1, y: 2, z: "3" },
    { op: "play_world", sound: "a", ...at, player: "Gaby" },
    { op: "play_world", sound: "a", ...at, pitch: -0.1 },
    '{"op":"play_world","sound":"a","x":1e400,"y":0,"z":0}'
  ),
];

const blocksCases: Case[] = [
  ok("blocks", { action: "set_block", ...at, block_id: "stone" }),
  ok("blocks", {
    action: "set_block",
    ...at,
    block_id: "minecraft:oak_stairs",
    states: { weirdo_direction: 2, upside_down_bit: true, half: "top", f: 0.5 },
    mode: "replace",
  }),
  ok("blocks", {
    action: "set_block",
    ...at,
    block_id: "my-pack.v2:a/b_c",
    states: {},
    mode: "keep",
  }),
  ok("blocks", {
    action: "set_block",
    x: -30,
    y: -64,
    z: -9007199254740991,
    block_id: "dirt",
    mode: "destroy",
  }),
  ok(
    "blocks",
    '{"action":"set_block","x":1.0,"y":7e1,"z":-0,"block_id":"dirt","states":{"a":1,"a":2.0}}'
  ),
  ok("blocks", {
    action: "fill_area",
    ...corner,
    x2: 1,
    y2: 70,
    z2: 2,
    block_id: "glass",
  }),
  ...["replace", "keep", "destroy", "hollow", "outline"].map((mode) =>
    ok("blocks", {
      action: "fill_area",
      x: -5,
      y: 80,
      z: -5,
      x2: 0,
      y2: 84,
      z2: 0,
      block_id: "air",
      mode,
    })
  ),
  ok("blocks", {
    action: "fill_area",
    x: 100,
    y: 0,
    z: 100,
    x2: 131,
    y2: 31,
    z2: 131,
    block_id: "stone",
  }),
  ok("blocks", { action: "get_top_solid_block" }),
  ok("blocks", { action: "get_top_solid_block", x: 3, z: 4 }),
  ok("blocks", { action: "get_top_solid_block", x: 3, z: 4, y: 69 }),
  // The pack refuses the ticking area: one unguarded write and no removal.
  ok(
    "blocks",
    { action: "set_block", ...at, block_id: "stone" },
    { script: only("cmd", refuse("Too many ticking areas")) }
  ),
  fails(
    "blocks",
    { action: "set_block", ...at, block_id: "stone" },
    {
      script: (task) =>
        task.type === "cmd" || task.type === "blockWriteOp"
          ? refuse("Unknown block: nope")
          : undefined,
    }
  ),
  // Chunks that never report ready: settle, then write.
  ok(
    "blocks",
    { action: "set_block", ...at, block_id: "stone" },
    { script: only("blockQueryOp", { data: { loaded: false } }) }
  ),
  ok(
    "blocks",
    { action: "set_block", ...at, block_id: "stone" },
    { script: only("blockQueryOp", refuse("Unknown op")) }
  ),
  fails(
    "blocks",
    { action: "get_top_solid_block" },
    { script: only("dimQuery", refuse("Unloaded")) }
  ),
  fails(
    "blocks",
    { action: "get_top_solid_block" },
    { script: only("dimQuery", { data: null }) }
  ),
  ok(
    "blocks",
    { action: "sequence", steps: [{ type: "get_top_solid_block" }] },
    { known: "unsupported" }
  ),
  ...invalid(
    "blocks",
    {},
    { action: "set_block", ...at },
    { action: "set_block", x: 1, y: 2, block_id: "stone" },
    { action: "set_block", ...at, x: 1.5, block_id: "stone" },
    { action: "set_block", ...at, x: "1", block_id: "stone" },
    { action: "set_block", ...at, y: 320, block_id: "stone" },
    { action: "set_block", ...at, y: -65, block_id: "stone" },
    { action: "set_block", ...at, z: 9007199254740992, block_id: "stone" },
    { action: "set_block", ...at, block_id: "" },
    { action: "set_block", ...at, block_id: "Stone" },
    { action: "set_block", ...at, block_id: "a:b:c" },
    { action: "set_block", ...at, block_id: "a/b:c" },
    { action: "set_block", ...at, block_id: ":stone" },
    { action: "set_block", ...at, block_id: "minecraft:" },
    { action: "set_block", ...at, block_id: "stone\n" },
    { action: "set_block", ...at, block_id: "stone[a=1]" },
    { action: "set_block", ...at, block_id: "stone", mode: "hollow" },
    { action: "set_block", ...at, block_id: "stone", mode: null },
    { action: "set_block", ...at, block_id: "stone", x2: 5 },
    { action: "set_block", ...at, block_id: "stone", states: null },
    { action: "set_block", ...at, block_id: "stone", states: [] },
    { action: "set_block", ...at, block_id: "stone", states: "a=1" },
    { action: "set_block", ...at, block_id: "stone", states: { a: null } },
    { action: "set_block", ...at, block_id: "stone", states: { a: { b: 1 } } },
    { action: "set_block", ...at, block_id: "stone", states: { "": 1 } },
    { action: "fill_area", ...at, x2: 1, y2: 70, block_id: "stone" },
    {
      action: "fill_area",
      ...at,
      x2: 1,
      y2: 70,
      z2: 2,
      block_id: "a",
      mode: "x",
    },
    {
      action: "fill_area",
      x: 0,
      y: 0,
      z: 0,
      x2: 32,
      y2: 31,
      z2: 31,
      block_id: "stone",
    },
    {
      action: "fill_area",
      x: -9007199254740991,
      y: -64,
      z: -9007199254740991,
      x2: 9007199254740991,
      y2: 319,
      z2: 9007199254740991,
      block_id: "stone",
    },
    { action: "get_top_solid_block", x: 1 },
    { action: "get_top_solid_block", z: 1 },
    { action: "get_top_solid_block", y: 1 },
    { action: "get_top_solid_block", x: 1, z: 1, y: 400 },
    { action: "get_top_solid_block", x: 1, z: 1, block_id: "stone" }
  ),
];

/** These wait for retries or for the ten-second task timeout, so they run beside the others. */
const slowCases: Case[] = [
  // A refused write is tried five times while the area is held.
  fails(
    "blocks",
    { action: "set_block", ...at, block_id: "stone" },
    { script: only("blockWriteOp", refuse("Out of world bounds")) }
  ),
  fails(
    "blocks",
    { action: "fill_area", ...at, x2: 2, y2: 70, z2: 2, block_id: "stone" },
    { script: only("blockWriteOp", { data: null }) }
  ),
  // An unanswered write is never repeated, but its area is still removed.
  fails(
    "blocks",
    { action: "set_block", ...at, block_id: "stone" },
    { script: only("blockWriteOp", "silence"), known: "noReceipt" }
  ),
];

const line = (count: number, x = 0): JsonObject[] =>
  Array.from({ length: count }, (_, i) => ({ x: x + i, y: 64, z: 0 }));
const sample = (place: JsonObject, more: JsonObject = {}): JsonObject => ({
  ...place,
  block: "minecraft:stone",
  states: {},
  loaded: true,
  ...more,
});
const [p0, p1, p2] = line(3) as [JsonObject, JsonObject, JsonObject];
const manyWith = (blocks: Json, expect: Case["expect"] = "failure"): Case => ({
  tool: "block_query",
  args: { op: "get_many", locations: [p0, p1, p2] },
  expect,
  script: only("blockQueryOp", { data: { blocks } }),
});
const getWith = (data: Json, expect: Case["expect"] = "failure"): Case => ({
  tool: "block_query",
  args: { op: "get", ...at },
  expect,
  script: only("blockQueryOp", { data }),
});

const queryCases: Case[] = [
  ok("block_query", { op: "get", x: 3, y: 70, z: 4 }),
  ok("block_query", { op: "get", x: 9007199254740991, y: 319, z: -7 }),
  ok("block_query", '{"op":"get","x":3.0,"y":70,"z":4e0}'),
  getWith(null),
  getWith({ block: null, loaded: false }),
  getWith({ block: "minecraft:stone", loaded: false, states: {} }),
  getWith({ block: "minecraft:stone", unloaded: true }),
  getWith({ block: 5 }),
  getWith({ block: "minecraft:stone", extra: [1, { a: "b" }] }, "success"),
  fails(
    "block_query",
    { op: "get", ...at },
    { script: only("blockQueryOp", refuse("Block type not found")) }
  ),
  fails(
    "block_query",
    { op: "get", ...at },
    { script: only("blockQueryOp", refuse("")) }
  ),
  ok("block_query", { op: "get_many", locations: [p0] }),
  ok("block_query", {
    op: "get_many",
    locations: [{ x: 3, y: 70, z: 4 }, p1, p0, p1, { x: 3, y: 70, z: 4 }],
  }),
  ok("block_query", {
    op: "get_many",
    locations: [{ x: -30000000, y: -64, z: 30000000 }],
  }),
  ok(
    "block_query",
    { op: "get_many", locations: line(512) },
    { known: "largeResultInline" }
  ),
  manyWith([sample(p2), sample(p0), sample(p1)], "success"),
  manyWith([sample(p0)]),
  manyWith([]),
  manyWith(null),
  manyWith("nonsense"),
  manyWith([
    sample(p0),
    sample(p0),
    sample(p1),
    sample(p1, { block: "a:b" }),
    7,
  ]),
  manyWith([
    sample(p0, { block: "a:b" }),
    sample(p0),
    sample(p0),
    sample({ x: 99, y: 64, z: 0 }),
  ]),
  manyWith([
    sample(p0, { states: { b: 1, a: true } }),
    sample(p0, { states: { a: true, b: 1.0 } }),
    sample(p1, { states: { a: null } }),
    sample(p2, { loaded: false }),
  ]),
  manyWith([
    sample(p0, { unloaded: true }),
    sample(p1, { block: "stone" }),
    sample(p2, { block: null }),
  ]),
  manyWith([
    { ...p0, block: "minecraft:air" },
    { ...p1, block: "minecraft:stone" },
    { ...p2, block: "minecraft:cave_air", unloaded: false },
  ]),
  fails(
    "block_query",
    { op: "get_many", locations: [p0] },
    { script: only("blockQueryOp", refuse("Invalid position")) }
  ),
  fails(
    "block_query",
    { op: "get_many", locations: [p0] },
    { script: only("blockQueryOp", refuse("")) }
  ),
  ok("block_query", {
    op: "find",
    from: { x: 5, y: 72, z: 5 },
    to: { x: 0, y: 64, z: 0 },
    blockType: "oak_log",
  }),
  ok("block_query", {
    op: "find",
    from: { x: 0, y: 64, z: 0 },
    to: { x: 3, y: 65, z: 3 },
    blockType: "minecraft:diamond_block",
  }),
  ok(
    "block_query",
    {
      op: "find",
      from: { x: 200, y: 0, z: 200 },
      to: { x: 215, y: 15, z: 215 },
      blockType: "air",
    },
    { known: "largeResultInline" }
  ),
  fails(
    "block_query",
    { op: "find", from: at, to: at, blockType: "stone" },
    {
      script: only("blockQueryOp", {
        data: { matches: [], count: 0, unknown: 1, complete: false },
      }),
    }
  ),
  ok(
    "block_query",
    { op: "find", from: at, to: at, blockType: "stone" },
    { script: only("blockQueryOp", { data: null }) }
  ),
  fails(
    "block_query",
    { op: "find", from: at, to: at, blockType: "stone" },
    { script: only("blockQueryOp", refuse("")) }
  ),
  ok(
    "block_query",
    { op: "read", bounds: { min: at, max: at } },
    { known: "unsupported" }
  ),
  ...invalid(
    "block_query",
    {},
    { op: "scan" },
    { op: "get", x: 1, y: 2 },
    { op: "get", ...at, y: 320 },
    { op: "get", ...at, x: 0.5 },
    { op: "get", ...at, extra: 1 },
    { op: "get_many" },
    { op: "get_many", locations: [] },
    { op: "get_many", locations: line(513) },
    { op: "get_many", locations: p0 },
    { op: "get_many", locations: [[0, 64, 0]] },
    { op: "get_many", locations: [{ x: 1, y: 2 }] },
    { op: "get_many", locations: [{ ...p0, w: 1 }] },
    { op: "get_many", locations: [p0, { ...p0, x: 30000001 }] },
    { op: "get_many", locations: [p0, null] },
    { op: "get_many", locations: [p0], x: 1 },
    { op: "find", from: at, to: at },
    { op: "find", from: at, blockType: "stone" },
    { op: "find", from: at, to: { x: 1, y: 2 }, blockType: "stone" },
    { op: "find", from: at, to: { ...at, w: 1 }, blockType: "stone" },
    { op: "find", from: at, to: { ...at, y: 400 }, blockType: "stone" },
    { op: "find", from: at, to: at, blockType: "Stone!" },
    {
      op: "find",
      from: { x: 0, y: 0, z: 0 },
      to: { x: 16, y: 15, z: 15 },
      blockType: "a",
    },
    {
      op: "find",
      from: { x: -9007199254740991, y: 0, z: 0 },
      to: { x: 9007199254740991, y: 0, z: 0 },
      blockType: "a",
    }
  ),
];

const commandCases: Case[] = [
  ok("execute_command", { command: "say hi" }),
  ok("execute_command", { command: "/give Gaby stone 5", ignored: true }),
  fails("execute_command", { command: "" }),
  fails(
    "execute_command",
    { command: "x" },
    {
      script: only("cmd", refuse("Syntax error: Unexpected argument")),
    }
  ),
  fails(
    "execute_command",
    { command: "x" },
    { script: only("cmd", refuse("")) }
  ),
  ...invalid("execute_command", {}, { command: 5 }, { command: null }),
];

/** Every line of the hint table, reached through a tool. */
const hintCases: Case[] = [
  "Unknown block x",
  "invalid BLOCK",
  "Block id not found",
  "Cannot find block",
  "item type not found",
  "Invalid typeId",
  "Unknown entity",
  "Player not found",
  "player Gaby is not connected",
  "player Gaby\nis not connected",
  "target selector @q failed",
  "Out of bounds",
  "Invalid coordinates",
  "Unknown dimension",
  "Parse error",
  "Unexpected third argument",
  "too few arguments",
  "Insufficient privileges",
  "Cannot fly in survival mode",
  "Cannot fly in creative mode",
  "Nothing to add",
].map((message) =>
  fails(
    "sounds",
    { op: "play_player", player: "Gaby", sound: "a" },
    { script: only("soundOp", refuse(message)) }
  )
);

// ── Generated cases ────────────────────────────────────────────────────────

/** A small seeded generator (mulberry32), so that every run sends the same calls. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Numbers of every size, echoed by `play_world`, to compare how each bridge prints them. */
function numberCases(count: number): Case[] {
  const next = random(1);
  const number = () => {
    const digits = Math.floor(next() * 10 ** (1 + Math.floor(next() * 15)));
    const value = digits * 10 ** Math.floor(next() * 50 - 30);
    return (next() < 0.5 ? -1 : 1) * (next() < 0.3 ? next() : value);
  };
  return Array.from({ length: count }, () =>
    ok("sounds", {
      op: "play_world",
      sound: "a",
      x: number(),
      y: number(),
      z: number(),
      volume: Math.abs(number()),
    })
  );
}

/** Valid calls with one to three random changes. Both bridges must accept or refuse alike. */
function mutatedCases(count: number): Case[] {
  const next = random(2);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const templates: Array<[string, JsonObject]> = [
    ["world", { action: "set_time", time: 100 }],
    ["world", { action: "set_weather", weather: "rain", duration: 5 }],
    ["world", { action: "send_message", message: "hi", target: "Gaby" }],
    ["world", { action: "get_day" }],
    [
      "effects",
      {
        op: "add",
        player: "Gaby",
        effect: "speed",
        duration: 5,
        amplifier: 1,
        particles: true,
      },
    ],
    ["effects", { op: "remove", player: "Gaby", effect: "speed" }],
    ["effects", { op: "list", player: "Gaby" }],
    [
      "sounds",
      { op: "play_player", player: "Gaby", sound: "a", volume: 1, pitch: 1 },
    ],
    ["sounds", { op: "play_world", sound: "a", ...at, volume: 1 }],
    [
      "blocks",
      {
        action: "set_block",
        ...at,
        block_id: "stone",
        states: { a: 1 },
        mode: "keep",
      },
    ],
    [
      "blocks",
      {
        action: "fill_area",
        ...at,
        x2: 3,
        y2: 71,
        z2: 3,
        block_id: "stone",
        mode: "outline",
      },
    ],
    ["blocks", { action: "get_top_solid_block", ...at }],
    ["block_query", { op: "get", ...at }],
    ["block_query", { op: "get_many", locations: [p0, p1] }],
    ["block_query", { op: "find", from: at, to: corner, blockType: "stone" }],
  ];
  const values: readonly Json[] = [
    null,
    true,
    false,
    "",
    "x",
    "stone",
    "a:b",
    "speed",
    "rain",
    "keep",
    "hollow",
    "0",
    0,
    1,
    -1,
    1.5,
    255,
    256,
    319,
    320,
    -64,
    -65,
    24000,
    24001,
    30000001,
    1e21,
    [],
    [1],
    {},
    { a: 1 },
    { x: 1, y: 2, z: 3 },
    { x: 1, y: 2.5, z: 3 },
    [{ x: 1, y: 2, z: 3 }],
  ];
  const keys = [
    "x",
    "y",
    "z",
    "x2",
    "mode",
    "states",
    "player",
    "effect",
    "time",
    "message",
    "target",
    "volume",
    "bounds",
    "type",
  ];
  return Array.from({ length: count }, (): Case => {
    const [tool, template] = pick(templates);
    const args = structuredClone(template);
    for (let i = Math.ceil(next() * 3); i > 0; i--) {
      const names = Object.keys(args);
      const change = next();
      if (change < 0.25) delete args[pick(names)];
      else if (change < 0.75 && names.length) args[pick(names)] = pick(values);
      else args[pick(keys)] = pick(values);
    }
    return { tool, args, expect: "same" };
  });
}

/** The same calls once the pack has disconnected. */
const offlineCases: Case[] = [
  fails("world", { action: "get_connection_info" }),
  fails("world", { action: "get_time" }),
  fails("world", { action: "get_players" }),
  fails("world", { action: "send_message", message: "hi" }),
  fails("effects", { op: "list", player: "Gaby" }),
  fails("effects", { op: "add", player: "Gaby", effect: "nope" }),
  fails("sounds", { op: "play_world", sound: "a", ...at }),
  fails("blocks", { action: "set_block", ...at, block_id: "stone" }),
  fails("blocks", { action: "get_top_solid_block" }),
  fails("block_query", { op: "get", ...at }),
  fails("block_query", { op: "get_many", locations: [p0] }),
  fails("block_query", { op: "find", from: at, to: at, blockType: "stone" }),
  fails("execute_command", { command: "say hi" }, { known: "noPortInMessage" }),
  ...invalid("world", { action: "set_time", time: -1 }),
];

// ── Running ────────────────────────────────────────────────────────────────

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

async function startBlood(executable: string) {
  const [packPort, mcpPort] = await freePorts();
  const token = "parity-token";
  const server = Bun.spawn(
    [executable, `--port=${packPort}`, `--mcp-port=${mcpPort}`],
    {
      env: { ...process.env, MCP_BRIDGE_TOKEN: token },
      stdout: "ignore",
      stderr: "inherit",
    }
  );
  const baseUrl = `http://127.0.0.1:${packPort}`;
  for (let i = 0; ; i++) {
    const ready = await fetch(`${baseUrl}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    if (ready) break;
    assert(i < 200 && server.exitCode === null, "Blood did not start");
    await Bun.sleep(25);
  }
  const world = newWorld();
  const pack = new FakePack({ baseUrl, world });
  await pack.start();
  const url = `http://127.0.0.1:${mcpPort}/mcp`;
  return { side: { name: "Blood", url, token, pack, world }, server };
}

/** One bridge of each kind, with its own pack and world. */
async function startPair(executable: string) {
  const harness = await startHarness({ pollIntervalMs: 5 });
  await harness.pack.stop();
  const world = newWorld();
  const pack = new FakePack({
    baseUrl: `http://127.0.0.1:${harness.packPort}`,
    world,
  });
  await pack.start();
  const ts: Side = {
    name: "TypeScript",
    url: `http://127.0.0.1:${harness.mcpPort}/mcp`,
    // startHarness puts its token here.
    token: process.env["MCP_BRIDGE_TOKEN"]!,
    pack,
    world,
  };
  const { side: blood, server } = await startBlood(executable);
  const disconnect = () => Promise.all([ts.pack.stop(), blood.pack.stop()]);
  const stop = async () => {
    await disconnect();
    await harness.stop();
    server.kill("SIGTERM");
    assert.equal(await server.exited, 0, "Blood did not shut down cleanly");
  };
  return { ts, blood, disconnect, stop };
}

type Pair = Awaited<ReturnType<typeof startPair>>;

const failures: string[] = [];
const kinds = { success: 0, failure: 0, invalid: 0 };
const seenDifferences = new Map<string, number>();
let total = 0;

async function compare(
  { ts, blood }: Pair,
  group: string,
  cases: Case[]
): Promise<void> {
  let matched = 0;
  for (const c of cases) {
    total++;
    const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
    try {
      const [a, b] = await Promise.all([call(ts, c), call(blood, c)]);
      const kind = a.invalid
        ? "invalid"
        : a.envelope!["success"] === true
          ? "success"
          : "failure";
      if (c.expect !== "same")
        assert.equal(kind, c.expect, `TypeScript: ${JSON.stringify(a)}`);
      kinds[kind]++;
      if (c.known) {
        await KNOWN_DIFFERENCES[c.known].settle(a, b, ts);
        seenDifferences.set(c.known, (seenDifferences.get(c.known) ?? 0) + 1);
      }
      if (a.invalid && b.invalid)
        assert.deepEqual([a.tasks, b.tasks], [[], []], "a task was sent");
      else assert.deepEqual(b, a);
      matched++;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      failures.push(`${group}: ${c.tool} ${args.slice(0, 300)}\n${why}`);
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

const executable = resolve(
  process.argv[2] ?? resolve(import.meta.dir, "../bridge")
);
const mutated = mutatedCases(600);
/** Lanes run side by side, each on its own pair of bridges. Groups in a lane run in order. */
const lanes: Array<Array<[string, Case[]]>> = [
  [["world", worldCases]],
  [
    ["effects", effectsCases],
    ["sounds", soundsCases],
    ["execute_command", commandCases],
    ["hints", hintCases],
  ],
  [
    ["blocks", blocksCases],
    ["block_query", queryCases],
  ],
  ...slowCases.map((c, i): Array<[string, Case[]]> => [
    [`blocks, slow ${i + 1}`, [c]],
  ]),
  [["numbers", numberCases(150)]],
  [["mutated arguments, first half", mutated.slice(0, 300)]],
  [["mutated arguments, second half", mutated.slice(300)]],
];

await Promise.all(
  lanes.map(async (groups, i) => {
    const pair = await startPair(executable);
    try {
      if (i === 0) {
        const tools = await compareTools(pair.ts, pair.blood);
        console.log(`tools/list: ${tools}/${tools} match`);
      }
      for (const [group, cases] of groups) await compare(pair, group, cases);
      if (i === 0) {
        await pair.disconnect();
        await compare(pair, "no pack", offlineCases);
      }
    } finally {
      await pair.stop();
    }
  })
);

console.log("\nKnown differences:");
for (const [name, { reason }] of Object.entries(KNOWN_DIFFERENCES)) {
  const count = seenDifferences.get(name) ?? 0;
  console.log(`- ${name} (${count} cases): ${reason}`);
  if (count === 0) failures.push(`Known difference ${name} no longer occurs`);
}
for (const text of OTHER_DIFFERENCES) console.log(`- ${text}`);
for (const failure of failures) console.error(`\nMISMATCH ${failure}`);
console.log(
  `\n${total} calls (${kinds.success} succeed, ${kinds.failure} fail, ${kinds.invalid} invalid on TypeScript), ${failures.length} mismatches`
);
process.exit(failures.length === 0 ? 0 : 1);
