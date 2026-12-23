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

const INVALID_REPLY = "The pack returned an invalid result";

const KNOWN_DIFFERENCES = {
  connectTime: {
    reason:
      "Each bridge connects its own pack, so the times differ by up to a minute.",
    settle: (ts, blood) => {
      const [a, b] = [ts, blood].map((o) => dataOf(o)["result"] as JsonObject);
      const times = [a, b].map((side) => {
        const text = words(side!["connectedAt"]);
        assert.equal(new Date(text).toISOString(), text);
        return Date.parse(text);
      });
      assert(Math.abs(times[0]! - times[1]!) < 60_000);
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
  engineError: {
    reason:
      "When the pack's reply lacks a part, TypeScript reports its JavaScript engine's own error text. Blood says that the result is invalid.",
    settle: (ts, blood) => {
      const [a, b] = [ts, blood].map((o) => words(o.envelope?.["message"]));
      const start = /^(?:\w+ )*error: /.exec(a!)![0];
      assert.match(
        a!.slice(start.length),
        /^(?:undefined|null) is not (?:an object|a function)|is not a function/
      );
      assert.equal(b, `${start}${INVALID_REPLY}`);
      blood.envelope!["message"] = a!;
    },
  },
  madeUpValue: {
    reason:
      "When a value in the pack's reply is missing or has the wrong type, TypeScript shows undefined or NaN, or converts it. Blood reports an invalid result instead.",
    settle: (ts, blood) => {
      assert.match(
        words(ts.envelope?.["message"]),
        /undefined|NaN|\[object Object\]|Matched 7 /
      );
      assert.equal(blood.envelope!["success"], false);
      assert(words(blood.envelope!["message"]).endsWith(INVALID_REPLY));
      // TypeScript may go on searching with what it made up.
      assert.deepEqual(ts.tasks.slice(0, blood.tasks.length), blood.tasks);
      Object.assign(ts, structuredClone(blood));
    },
  },
  randomScatter: {
    reason:
      "A scatter without a seed is random on both bridges. Each must keep its points within the radius.",
    settle: (ts, blood) => {
      for (const { tasks } of [ts, blood]) {
        const spawn = tasks.find((t) => t["op"] === "spawn_owned")!;
        const points = spawn["positions"] as Array<Record<string, number>>;
        assert.equal(points.length, 40);
        assert(new Set(points.map((p) => JSON.stringify(p))).size > 20);
        for (const p of points)
          // Rounding down moves a point by less than one block each way.
          assert(Math.hypot(p["x"]! + 0.5, p["z"]! + 0.5) <= 9 + Math.SQRT1_2);
        const low = ["x", "y", "z"].map((k) =>
          Math.min(...points.map((p) => p[k]!))
        );
        const high = ["x", "y", "z"].map((k) =>
          Math.max(...points.map((p) => p[k]!))
        );
        const box = [...low, ...high].join(" ");
        assert.equal(tasks[0]!["cmd"], `tickingarea add ${box} AREA_0`);
        const corner = ([x, y, z]: number[]) => ({ x, y, z });
        assert.deepEqual(tasks[1]!["from"], corner(low));
        assert.deepEqual(tasks[1]!["to"], corner(high));
      }
      for (const o of [ts, blood]) {
        const spawn = o.tasks.find((t) => t["op"] === "spawn_owned")!;
        const entities = dataOf(o)["entities"] as JsonObject[];
        assert.deepEqual(
          entities.map((e) => e["location"]),
          spawn["positions"]
        );
        for (const entity of entities) entity["location"] = "RANDOM";
        const { tasks } = o;
        spawn["positions"] = "RANDOM";
        tasks[0]!["cmd"] = tasks[1]!["from"] = tasks[1]!["to"] = "RANDOM";
      }
    },
  },
  noCapabilities: {
    reason:
      "hub.blood does not keep the pack's capabilities. TypeScript refuses what an older pack lacks; Blood sends the task and reports the pack's own refusal.",
    settle: (ts, blood) => {
      const text = words(ts.envelope?.["message"]);
      assert.match(text, /[Cc]onnected behavior pack does not support/);
      assert(!ts.tasks.some((t) => /entityOp|biomeOp/.test(words(t["type"]))));
      assert.equal(blood.envelope!["success"], false);
      assert.match(
        words(blood.envelope!["message"]),
        /Unknown (?:entity|biome)Op/
      );
      Object.assign(ts, structuredClone(blood));
    },
  },
  unsupported: {
    reason:
      "`sequence`, block_query `read` and spawns without owned:true (which run as pack jobs) are out of scope. Blood neither advertises nor accepts them.",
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
  "Group handles are random. The script checks that each is a new version 4 UUID and used throughout.",
  "The entities schema requires owned:true for a spawn; SCHEMA_EDITS makes the same change to TypeScript's.",
  "The look schema states with dependentRequired what TypeScript states with branches, so only its members are compared here. first-person.ts and look-real.ts compare the tool.",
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
  look: [
    [
      " Use it to check a room from inside, a view from a window, or how a build looks from where someone will stand. For overhead/plan/elevation views use `scan`.",
      "",
    ],
  ],
  entities: [
    [
      "spawn requires entityType,count,x,y,z; optional",
      "spawn requires entityType,count,x,y,z and owned:true; optional",
    ],
    [
      "Set owned:true to capture exact IDs and return group_id.",
      "It captures exact IDs and returns group_id.",
    ],
  ],
  biome: [],
};

/** Changes a TypeScript schema, once its references are gone, to what Blood supports. */
const SCHEMA_EDITS: Record<string, (schema: JsonObject) => JsonObject> = {
  entities: (schema) => {
    const spawn = (schema["anyOf"] as JsonObject[])[0]!;
    const members = spawn["properties"] as Record<string, JsonObject>;
    assert.equal(members["op"]!["const"], "spawn");
    members["owned"]!["const"] = true;
    (spawn["required"] as Json[]).push("owned");
    return schema;
  },
  look: (schema) => {
    const properties = membersOf(schema);
    const player = properties["player_name"] as JsonObject;
    const [before, after] = ["the local/first player", "the first player"];
    assert(words(player["description"]).includes(before));
    player["description"] = words(player["description"]).replace(before, after);
    return { properties };
  },
};

/** Every member that some branch allows, except the selectors of managed players. */
function membersOf(schema: JsonObject): JsonObject {
  const all: JsonObject = {};
  for (const branch of (schema["anyOf"] ?? [schema]) as JsonObject[])
    for (const [name, member] of Object.entries(
      branch["properties"] as JsonObject
    ))
      if (!("not" in (member as JsonObject)) && !name.startsWith("agent"))
        all[name] = member;
  return all;
}

class ScriptedWorld extends FakeWorld {
  script: Script | undefined;
  /** The handle of the newest group, which `"$GROUP"` in later arguments stands for. */
  group = "";
  private readonly groups = new Map<string, { owner: string; ids: string[] }>();
  private spawned = 0;

  override executeTask(task: Task): TaskResult {
    if (task.type === "entityOp" && task.op === "spawn_owned")
      this.group = task.groupId!;
    const reply = this.script?.(task);
    if (!reply)
      return task.type === "entityOp" && task.groupId && this.ownsGroups
        ? this.runGroupTask(task)
        : super.executeTask(task);
    // A reply for an unknown task is ignored, so the caller waits until it gives up.
    if (reply === "silence")
      return { id: "nobody", statusCode: 0, statusMessage: "" };
    return { id: task.id, statusCode: 0, statusMessage: "", ...reply };
  }

  /** False stands for a pack from before owned groups. */
  ownsGroups = true;

  /** Owned groups as in behavior-pack/src/entity-groups.ts, with predictable entity IDs. */
  private runGroupTask(task: Extract<Task, { type: "entityOp" }>): TaskResult {
    const { id, op, owner, groupId } = task;
    if (op === "spawn_owned") {
      const ids = task.positions!.map((location) => {
        const entity = {
          id: `owned-${++this.spawned}`,
          typeId: task.entityType!,
          location,
          nameTag: "",
          tags: [`mcp_group_${groupId!}`],
        };
        this.entities.push(entity);
        return entity.id;
      });
      this.groups.set(groupId!, { owner: owner!, ids });
    }
    const group = this.groups.get(groupId!);
    if (!group || group.owner !== owner)
      return {
        id,
        statusCode: -1,
        statusMessage: "Error: ENTITY_GROUP_NOT_FOUND",
      };
    const removed = op === "group_remove" ? group.ids.splice(0).length : 0;
    if (removed)
      this.entities = this.entities.filter(
        (e) => !e.tags.includes(`mcp_group_${groupId!}`)
      );
    const entities = this.entities.filter((e) => group.ids.includes(e.id));
    return {
      id,
      statusCode: 0,
      statusMessage: "",
      data: {
        group_id: groupId,
        entity_ids: group.ids,
        entities: entities.map((e) => ({
          id: e.id,
          typeId: e.typeId,
          location: e.location,
        })),
        count: entities.length,
        unavailable_ids: [],
        ...(op === "spawn_owned" ? { spawned: group.ids.length } : {}),
        ...(op === "group_query" ? {} : { failures: [] }),
        ...(op === "group_remove" ? { removed, complete: true } : {}),
      },
    };
  }
}

/** What a lane needs beyond the usual pack and its two players. */
interface Setup {
  players?: string[];
  /** A pack from before owned groups and biomes. */
  oldPack?: boolean;
}

function newWorld(setup: Setup): ScriptedWorld {
  const world = new ScriptedWorld({
    players: (setup.players ?? ["Gaby", "Ann Lee"]).map((name) =>
      makePlayer(name)
    ),
  });
  world.ownsGroups = !setup.oldPack;
  world.time = { absoluteTime: 54321, timeOfDay: 6321, day: 2 };
  world.setBlockDirect(3, 70, 4, "minecraft:oak_log", {
    pillar_axis: "x",
    lit: true,
    age: 3,
  });
  world.setBlockDirect(0, 64, 0, "minecraft:stone");
  world.biomeTypes.push(
    { id: "minecraft:lush_caves", tags: ["overworld", "caves"] },
    { id: "minecraft:ice_plains", tags: ["overworld", "frozen"] },
    { id: "minecraft:ice_plains_spikes", tags: ["overworld", "frozen"] },
    { id: "minecraft:mesa", tags: ["overworld", "mesa"] },
    { id: "minecraft:mesa_bryce", tags: ["overworld", "mesa"] },
    { id: "minecraft:mesa2", tags: ["overworld", "mesa"] },
    { id: "wiki:odd-place.one", tags: [] }
  );
  const site = (biome: string, x: number, z: number, more = {}) =>
    world.biomeSites.push({
      biome: `minecraft:${biome}`,
      dimension: "overworld",
      location: { x, y: 90, z },
      ...more,
    });
  site("cherry_grove", 700, -300);
  // Big boxes miss the nearer sites, so only a closer look finds them.
  site("ice_plains", -1500, 1200);
  site("ice_plains", -600, 500, { maxBox: 2000 });
  site("ice_plains", -90, 200, { maxBox: 800 });
  site("lush_caves", 3, 4);
  site("mesa", 0, 0);
  site("hell", 40, -41, { dimension: "nether" });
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
  const args = (
    typeof c.args === "string" ? c.args : JSON.stringify(c.args)
  ).replace("$GROUP", side.world.group);
  const before = side.world.group;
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

  hideGroup(side, tasks, before);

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
  if (side.world.group)
    Object.assign(
      envelope,
      JSON.parse(JSON.stringify(envelope).replaceAll(side.world.group, "GROUP"))
    );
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

/** Hides the handle of the newest group, once it is known to be a new random UUID. */
function hideGroup(side: Side, tasks: JsonObject[], before: string): void {
  for (const task of tasks) {
    if (task["op"] === "spawn_owned") {
      const id = words(task["groupId"]);
      assert.match(
        id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      assert.notEqual(id, before, `${side.name}: the group is not new`);
    }
    if (task["groupId"] === side.world.group) task["groupId"] = "GROUP";
  }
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
  const [theirs, all] = await Promise.all([list(ts), list(blood)]);
  // scan.ts compares that tool.
  const ours = all.filter((tool) => tool["name"] !== "scan");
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
      return plainSchema(
        schema,
        (schema["$defs"] ?? {}) as JsonObject
      ) as JsonObject;
    });
    assert.deepEqual(
      name === "look" ? { properties: membersOf(b!) } : b,
      SCHEMA_EDITS[name]?.(a!) ?? a,
      `${name}: input schema`
    );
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
  ok("world", { action: "get_players" }, {}),
  ok("world", { action: "get_world_info" }, { known: "connectTime" }),
  ok("world", { action: "get_connection_info" }, { known: "connectTime" }),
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

const spawn = (more: JsonObject = {}): JsonObject => ({
  op: "spawn",
  entityType: "armor_stand",
  count: 4,
  x: 10,
  y: 64,
  z: -20,
  owned: true,
  ...more,
});
const near = { x: 10, y: 64, z: -20, maxDistance: 32 };
const uuid = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const entityReply = (reply: Partial<TaskResult> | "silence") => ({
  script: only("entityOp", reply),
});
const groupData = { group_id: "g", entity_ids: ["a"], count: 1 };

const entitiesCases: Case[] = [
  ok("entities", { op: "count", entityType: "armor_stand" }),
  // Every layout, at sizes where a rounding error of one bit would move a point.
  ...[1, 2, 3, 4, 6, 8, 12, 24, 36, 100, 200].flatMap((count) =>
    ["ring", "grid"].map((pattern) => ok("entities", spawn({ count, pattern })))
  ),
  ...[0, 1, 7, 123, 4294967295].map((seed) =>
    ok("entities", spawn({ count: 60, pattern: "scatter", seed, radius: 21.5 }))
  ),
  ok(
    "entities",
    spawn({ count: 40, pattern: "scatter", radius: 9, x: 0, z: 0 }),
    { known: "randomScatter" }
  ),
  // The random points must not disturb the searches below.
  ok("entities", { op: "group_remove", group_id: "$GROUP" }),
  ok("entities", spawn()),
  ok("entities", { op: "group_query", group_id: "$GROUP" }),
  ok("entities", { op: "group_remove", group_id: "$GROUP" }),
  ok("entities", { op: "group_remove", group_id: "$GROUP" }),
  ok("entities", { op: "group_query", group_id: "$GROUP" }),
  fails("entities", { op: "group_query", group_id: uuid }),
  fails("entities", { op: "group_remove", group_id: uuid.toUpperCase() }),
  ...[
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
    "3f2504e0-4f89-81d3-bA0c-0305e82c3301",
  ].map((group_id) => fails("entities", { op: "group_query", group_id })),
  // Odd numbers: fractions, no radius, a huge place, and sums beyond the largest number.
  ok(
    "entities",
    spawn({ count: 3.9, x: 0.5, y: 64.9, z: -0.5, y_offset: -2.5 })
  ),
  ok("entities", spawn({ count: 5, radius: 0 })),
  ok("entities", spawn({ count: 5, radius: 0.4, pattern: "grid" })),
  ok("entities", spawn({ entityType: "minecraft:zombie", seed: 5 })),
  ok("entities", spawn({ entityType: 'odd "id"', radius: 1e21 })),
  ok("entities", spawn({ x: 1e300, z: -1e21, radius: 3 })),
  ok("entities", spawn({ x: 1e308, z: 0, radius: 1.7e308 })),
  ok("entities", spawn({ pattern: "grid", count: 9, radius: 1.7e308 })),
  ok("entities", spawn({ y: 1.7e308, y_offset: 1.7e308 })),
  ok(
    "entities",
    '{"op":"spawn","entityType":"pig","count":2e0,"x":-0,"y":6.4e1,"z":0.0,"owned":true,"radius":-0.0,"seed":7.0}'
  ),
  // The ticking area is refused, or its chunks never report ready.
  ok("entities", spawn(), { script: only("cmd", refuse("Too many areas")) }),
  ok("entities", spawn(), {
    script: only("blockQueryOp", { data: { loaded: false } }),
  }),
  fails("entities", spawn(), entityReply(refuse("INVALID_SPAWN_POSITIONS"))),
  fails("entities", spawn(), entityReply(refuse(""))),
  fails("entities", spawn(), entityReply(refuse("Unknown entity nope"))),
  fails(
    "entities",
    spawn(),
    entityReply({
      data: { ...groupData, spawned: 3, failures: [{ index: 1, error: "x" }] },
    })
  ),
  fails(
    "entities",
    spawn({ seed: 9 }),
    entityReply({
      data: { spawned: 0, failures: [{}, {}], pattern: "mine", radius: "mine" },
    })
  ),
  fails(
    "entities",
    spawn(),
    entityReply({ data: { spawned: 0, failures: [] } })
  ),
  ...[null, {}, { spawned: 4 }, { spawned: 4, failures: null }].map((data) =>
    fails("entities", spawn(), {
      ...entityReply({ data }),
      known: "engineError",
    })
  ),
  fails("entities", spawn(), { ...entityReply({}), known: "engineError" }),
  fails(
    "entities",
    { op: "group_query", group_id: uuid },
    entityReply(refuse(""))
  ),
  fails(
    "entities",
    { op: "group_remove", group_id: uuid },
    entityReply(refuse("ENTITY_GROUP_BUSY"))
  ),
  fails(
    "entities",
    { op: "group_remove", group_id: uuid },
    entityReply({
      data: {
        ...groupData,
        removed: 2,
        complete: false,
        unavailable_ids: ["a"],
      },
    })
  ),
  fails(
    "entities",
    { op: "group_remove", group_id: uuid },
    entityReply({ data: {} })
  ),
  ok(
    "entities",
    { op: "group_remove", group_id: uuid },
    entityReply({ data: { complete: true, removed: null } })
  ),
  ...["group_query", "group_remove"].map((op) =>
    fails(
      "entities",
      { op, group_id: uuid },
      { ...entityReply({ data: null }), known: "engineError" }
    )
  ),
  ok(
    "entities",
    { op: "group_query", group_id: uuid },
    { ...entityReply({ data: {} }), known: "madeUpValue" }
  ),
  // Searches, over the entities that the spawns above left behind.
  ok("entities", { op: "query", ...near }),
  ok("entities", { op: "query", ...near, closest: 3 }),
  ok("entities", { op: "query", closest: 1.5 }),
  ok("entities", { op: "query", entityType: "minecraft:zombie" }),
  ok("entities", { op: "query", entityType: "", closest: 2, tags: [] }),
  ok("entities", { op: "count", ...near }),
  ok("entities", { op: "count", maxDistance: 0 }),
  ok("entities", { op: "count", tags: ["a", 'b "c"'] }),
  ok("entities", '{"op":"count","closest":1e2,"x":-0,"y":1.50,"z":1e21}'),
  ok("entities", {
    op: "tag_add",
    entityType: "minecraft:zombie",
    tagName: "é one",
  }),
  ok("entities", { op: "query", tags: ["é one"] }),
  ok("entities", { op: "tag_remove", tags: ["é one"], tagName: "é one" }),
  ok("entities", { op: "count", tags: ["é one"] }),
  ok("entities", { op: "remove", entityType: "zombie", ...near }),
  ok("entities", { op: "remove", entityType: "minecraft:zombie" }),
  ok("entities", { op: "count", entityType: "zombie" }),
  ...["query", "count", "remove", "tag_add", "tag_remove"].flatMap((op) => {
    const args = {
      op,
      closest: 1,
      ...(op.startsWith("tag_") ? { tagName: "t" } : {}),
    };
    return [
      fails("entities", args, entityReply(refuse("Invalid entity"))),
      fails("entities", args, entityReply(refuse(""))),
      ok("entities", args, entityReply({})),
      ok("entities", args, entityReply({ data: null })),
      ok(
        "entities",
        args,
        entityReply({
          data: { op: "from pack", count: null, extra: [1.0, { a: null }] },
        })
      ),
    ];
  }),
  ok(
    "entities",
    { op: "query", closest: 1 },
    entityReply({ data: { entities: [], count: 70, truncated: true } })
  ),
  ok(
    "entities",
    { op: "query", closest: 1 },
    { ...entityReply({ data: { count: "7" } }), known: "madeUpValue" }
  ),
  ok(
    "entities",
    { op: "count", closest: 1 },
    { ...entityReply({ data: { count: { n: 1 } } }), known: "madeUpValue" }
  ),
  ...[{}, { owned: false }].map((more) => {
    const args = spawn(more);
    if (!("owned" in more)) delete args["owned"];
    return ok("entities", args, { known: "unsupported" });
  }),
  ...invalid(
    "entities",
    {},
    { op: "nope", entityType: "pig" },
    { op: "spawn_owned", entityType: "pig" },
    { op: "query" },
    { op: "query", entityType: "" },
    { op: "query", tags: [] },
    { op: "query", tags: [], entityType: "" },
    { op: "query", x: 1, y: 2, z: 3 },
    { op: "query", entityType: "pig", x: 1 },
    { op: "query", entityType: "pig", x: 1, y: 2 },
    { op: "query", entityType: "pig", x: null },
    { op: "query", entityType: 5, closest: 1 },
    { op: "query", closest: 0 },
    { op: "query", closest: 0.5 },
    { op: "query", closest: "1" },
    { op: "query", maxDistance: -1 },
    { op: "query", tags: "a" },
    { op: "query", tags: ["a", 5] },
    { op: "query", tags: [null] },
    { op: "query", entityType: "pig", tagName: "t" },
    { op: "query", entityType: "pig", owner: "admin:admin" },
    { op: "query", entityType: "pig", count: 5 },
    { op: "tag_add", entityType: "pig" },
    { op: "tag_add", entityType: "pig", tagName: "" },
    { op: "tag_add", tagName: "t" },
    { op: "tag_remove", entityType: "pig", tagName: 5 },
    { op: "group_query" },
    { op: "group_query", group_id: "" },
    { op: "group_query", group_id: "nope" },
    { op: "group_query", group_id: uuid.replaceAll("-", "") },
    { op: "group_query", group_id: `${uuid} ` },
    { op: "group_query", group_id: uuid.replace("-41d3", "-01d3") },
    { op: "group_query", group_id: uuid.replace("-41d3", "-91d3") },
    { op: "group_query", group_id: uuid.replace("-9a0c", "-7a0c") },
    { op: "group_query", group_id: uuid.replace("3f", "3g") },
    { op: "group_query", group_id: "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF" },
    { op: "group_remove", group_id: uuid, entityType: "pig" },
    { op: "group_remove", group_id: uuid, owner: "admin:other" },
    spawn({ count: 0 }),
    spawn({ count: 0.5 }),
    spawn({ count: 201 }),
    spawn({ count: null }),
    spawn({ radius: -1 }),
    spawn({ pattern: "line" }),
    spawn({ y_offset: "1" }),
    spawn({ owned: "yes" }),
    spawn({ seed: 1.5 }),
    spawn({ seed: -1 }),
    spawn({ seed: 4294967296 }),
    spawn({ entityType: "" }),
    spawn({ maxDistance: 5 }),
    spawn({ group_id: uuid }),
    { op: "spawn", entityType: "pig", count: 1, x: 1, y: 2, owned: true },
    { op: "spawn", count: 1, ...at, owned: true },
    { op: "spawn", entityType: "pig", ...at, owned: true }
  ),
];

const locate = (biome: string, more: JsonObject = {}): JsonObject => ({
  op: "locate",
  biome,
  x: 0,
  z: 0,
  ...more,
});
const biomeReply = (reply: Partial<TaskResult> | "silence") => ({
  script: only("biomeOp", reply),
});
/** Answers a search and lets the list through. */
const locateReply = (reply: Partial<TaskResult> | "silence") => ({
  script: ((task) =>
    task.type === "biomeOp" && task.op === "locate"
      ? reply
      : undefined) as Script,
});
const locatedAt = (
  found: Json,
  more: JsonObject = {}
): Partial<TaskResult> => ({
  data: {
    found,
    origin: { x: 0, y: 64, z: 0 },
    dimension: "overworld",
    size: 512,
    elapsedMs: 2.5,
    ...more,
  },
});

const biomeCases: Case[] = [
  // The first call asks for the list, and the later ones must not.
  ok("biome", { op: "list" }),
  ok("biome", { op: "list" }),
  ...["", " ", "ice", " NETHER ", "minecraft:", "frozen", "froz", "none"].map(
    (filter) => ok("biome", { op: "list", filter })
  ),
  ok("biome", { op: "get", ...at }),
  ok("biome", { op: "get", x: -0.5, z: 1e21 }),
  ok("biome", { op: "get", x: 1, z: 2, dimension: "nether" }),
  ok("biome", { op: "get", player: "Ann Lee" }),
  ok("biome", { op: "get", player: "Gaby", dimension: "overworld" }),
  fails("biome", { op: "get", player: "Gaby", dimension: "the_end" }),
  fails("biome", { op: "get", player: "Nobody" }),
  fails("biome", { op: "get" }),
  fails("biome", { op: "locate", biome: "plains" }),
  fails("biome", { op: "get", ...at }, biomeReply(refuse(""))),
  fails(
    "biome",
    { op: "get", ...at },
    biomeReply(refuse("Out of world bounds"))
  ),
  fails(
    "biome",
    { op: "get", ...at },
    biomeReply({
      data: {
        biome: null,
        location: at,
        dimension: "overworld",
        loaded: false,
      },
    })
  ),
  ...[null, {}, { biome: "a:b", loaded: true }].map((data) =>
    fails(
      "biome",
      { op: "get", ...at },
      {
        ...biomeReply({ data }),
        known: "engineError",
      }
    )
  ),
  ok(
    "biome",
    { op: "get", ...at },
    {
      ...biomeReply({
        data: { loaded: true, location: { x: 1 }, dimension: "n" },
      }),
      known: "madeUpValue",
    }
  ),
  // Names: IDs, Java names, fragments, and advice for the rest.
  ...[
    "cherry_grove",
    " Cherry  Grove ",
    "MINECRAFT:cherry-grove",
    "cherry\u00a0grove",
    "grove",
    "mushroom_fields",
    "Nether Wastes",
    "end",
    "snowy plains",
    "ice_spikes",
    "lush",
    "badlands",
    "mesa_",
  ].map((name) => ok("biome", locate(name))),
  ...[
    "ice",
    "chery_grov",
    "plans",
    "mes",
    " ",
    "-",
    "minecraft:",
    "e",
    "É",
    "plainé",
    "😀",
    "xyzzy",
    'no "such" biome \\ at all, with a long name to widen the limit of the search',
    "constructor",
    "minecraft:minecraft:plains",
    "wiki:odd place.one",
  ].map((name) => fails("biome", locate(name))),
  // Searches: near, far, refined, at the origin, in other dimensions, and in vain.
  ok("biome", locate("ice_plains")),
  ok("biome", locate("ice_plains", { x: -1490.5, y: 10.5, z: 1210.25 })),
  ok("biome", locate("ice_plains", { max_radius: 64 })),
  ok("biome", locate("ice_plains", { max_radius: 1000.3 })),
  ok("biome", locate("ice_plains", { max_radius: 4000 })),
  ok("biome", locate("cherry_grove", { max_radius: 256 })),
  ok("biome", locate("cherry_grove", { x: 700, z: -300 })),
  ok("biome", locate("hell")),
  ok("biome", locate("hell", { dimension: "overworld" })),
  ok("biome", locate("hell", { dimension: "nether", x: 40, z: -30 })),
  ok("biome", locate("the_end", { max_radius: 100 })),
  ok("biome", { op: "locate", biome: "lush_caves", player: "Gaby" }),
  fails("biome", { op: "locate", biome: "hell", player: "Gaby" }),
  fails("biome", { op: "locate", biome: "mesa", player: "Nobody" }),
  // All directions, including both sides of every rounding of the compass.
  ...Array.from({ length: 48 }, (_, i) => {
    const turn = (i * Math.PI) / 24;
    return ok(
      "biome",
      locate("mesa", {
        x: Math.round(Math.sin(turn) * 200),
        z: Math.round(Math.cos(turn) * 200),
      })
    );
  }),
  ok("biome", locate("mesa"), {
    script: only("dimQuery", {
      data: { blockName: "minecraft:air", location: at },
    }),
  }),
  fails("biome", locate("mesa"), {
    script: only("dimQuery", refuse("Unloaded")),
  }),
  fails("biome", locate("mesa"), { script: only("dimQuery", { data: null }) }),
  fails("biome", locate("mesa"), {
    script: only("dimQuery", { data: { blockName: "a:b" } }),
    known: "engineError",
  }),
  fails("biome", locate("mesa"), locateReply(refuse(""))),
  fails("biome", locate("mesa"), locateReply(refuse("Unknown block here"))),
  // The wide search works, and a tile of the closer look fails.
  fails("biome", locate("mesa", { x: 300 }), {
    script: (task) =>
      task.type === "biomeOp" && task.op === "locate" && task.location!.z !== 0
        ? refuse(`Failed at ${task.location!.x}`)
        : undefined,
  }),
  ok(
    "biome",
    locate("mesa"),
    locateReply(locatedAt({ x: 5.5, y: 1, z: -7.25 }))
  ),
  ok(
    "biome",
    locate("mesa"),
    locateReply(locatedAt(false, { elapsedMs: null }))
  ),
  ok(
    "biome",
    locate("mesa"),
    locateReply({
      data: { found: null, origin: at, dimension: "overworld", size: 1 },
    })
  ),
  fails("biome", locate("mesa"), {
    ...locateReply({ data: null }),
    known: "engineError",
  }),
  ok("biome", locate("mesa"), {
    ...locateReply(locatedAt({ y: 5 })),
    known: "madeUpValue",
  }),
  ...invalid(
    "biome",
    {},
    { op: "find" },
    { op: "list", filter: 5 },
    { op: "list", biome: "mesa" },
    { op: "list", player: "Gaby" },
    { op: "get", x: 1 },
    { op: "get", y: 1 },
    { op: "get", x: 1, y: 1 },
    { op: "get", y: 1, z: 1 },
    { op: "get", x: "1", z: 1 },
    { op: "get", player: "" },
    { op: "get", player: null },
    { op: "get", player: "Gaby", x: 1, z: 1 },
    { op: "get", player: "Gaby", y: 1 },
    { op: "get", dimension: "end" },
    { op: "get", ...at, biome: "mesa" },
    { op: "get", ...at, max_radius: 100 },
    { op: "locate" },
    { op: "locate", x: 1, z: 1 },
    locate(""),
    locate("mesa", { x: null }),
    locate("mesa", { player: "Gaby" }),
    locate("mesa", { dimension: "minecraft:nether" }),
    locate("mesa", { max_radius: 63.9 }),
    locate("mesa", { max_radius: 4001 }),
    locate("mesa", { max_radius: "100" }),
    locate("mesa", { filter: "x" })
  ),
];

/** Each needs a connection that has not seen the biome list yet. */
const freshBiomeCases: Case[] = [
  fails("biome", { op: "list" }, biomeReply(refuse(""))),
  fails("biome", locate("mesa"), biomeReply(refuse("Unknown biomeOp"))),
  fails(
    "biome",
    { op: "list" },
    { ...biomeReply({ data: null }), known: "engineError" }
  ),
  fails("biome", { op: "list" }, { ...biomeReply({}), known: "engineError" }),
  // Neither bridge keeps a failure, so this asks again. Then a locate can use the list.
  ok("biome", locate("mesa")),
  ok("biome", { op: "list", filter: "mesa" }),
];
/** TypeScript also keeps a list that it cannot use, so nothing may follow these. */
const badBiomeLists: Case[] = [{}, { biomes: [{ tags: [] }] }].map((data) =>
  fails(
    "biome",
    { op: "list" },
    { ...biomeReply({ data }), known: "engineError" }
  )
);

/** A pack from before owned groups and biomes. */
const oldPackCases: Case[] = [
  fails(
    "entities",
    { op: "group_query", group_id: uuid },
    { known: "noCapabilities" }
  ),
  fails(
    "entities",
    { op: "group_remove", group_id: uuid },
    { known: "noCapabilities" }
  ),
  ok("entities", { op: "count", closest: 5 }),
  ...[{ op: "list" }, { op: "get", ...at }, locate("mesa")].map((args) =>
    fails("biome", args, {
      ...biomeReply(refuse("Unknown biomeOp")),
      known: "noCapabilities",
    })
  ),
];

/** Without an origin, the only online player counts. */
const playerCountCases = (found: boolean): Case[] =>
  [
    { op: "get" },
    { op: "locate", biome: "mesa" },
    { op: "get", dimension: "overworld" },
  ].map((args) => (found ? ok : fails)("biome", args));

/** Lost answers, which take the ten-second timeout. */
const slowEntityCases: Case[] = [
  fails("entities", spawn(), { ...entityReply("silence"), known: "noReceipt" }),
  fails(
    "entities",
    { op: "remove", closest: 1 },
    { ...entityReply("silence"), known: "noReceipt" }
  ),
  fails(
    "entities",
    { op: "group_remove", group_id: uuid },
    { ...entityReply("silence"), known: "noReceipt" }
  ),
  // The area may exist although its answer got lost, so it is removed.
  ok("entities", spawn(), {
    script: (task) =>
      task.type === "cmd" && task.cmd.startsWith("tickingarea add")
        ? "silence"
        : undefined,
  }),
  fails(
    "biome",
    { op: "get", ...at },
    { ...biomeReply("silence"), known: "noReceipt" }
  ),
  fails("biome", locate("mesa"), {
    ...locateReply("silence"),
    known: "noReceipt",
  }),
];
/** A tile of the closer look gets no answer. The next locate must not wait for it. */
const lostTileCases: Case[] = [
  fails("biome", locate("mesa", { x: 300 }), {
    script: (task) =>
      task.type === "biomeOp" && task.op === "locate" && task.location!.z !== 0
        ? "silence"
        : undefined,
    known: "noReceipt",
  }),
  ok("biome", locate("mesa", { x: 300 })),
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
    ["entities", { op: "query", entityType: "pig", ...near, closest: 3 }],
    ["entities", { op: "count", tags: ["a"], ...at }],
    ["entities", { op: "remove", closest: 1 }],
    ["entities", { op: "tag_add", entityType: "pig", tagName: "t" }],
    ["entities", spawn({ radius: 4, pattern: "ring", seed: 3 })],
    ["entities", { op: "group_query", group_id: uuid }],
    ["biome", { op: "list", filter: "ice" }],
    ["biome", { op: "get", ...at, dimension: "nether" }],
    ["biome", { op: "get", player: "Gaby" }],
    ["biome", locate("mesa", { max_radius: 300 })],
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
    "entityType",
    "tags",
    "closest",
    "dimension",
    "biome",
    "seed",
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
  fails("entities", { op: "count", closest: 1 }),
  fails("entities", { op: "group_query", group_id: uuid }),
  fails("entities", spawn()),
  ...invalid("entities", spawn({ count: 0 })),
  fails("biome", { op: "list" }),
  fails("biome", { op: "get" }),
  fails("biome", locate("mesa")),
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

/** Registers again, because FakePack does not say that it has owned groups. */
async function sayCapabilities(
  baseUrl: string,
  { worldName, players }: ScriptedWorld,
  setup: Setup
): Promise<void> {
  const [local, ...others] = players.map(({ name }, i) => ({
    name,
    uniqueId: `uid-${name}`,
    isLocalPlayer: i === 0,
  }));
  const response = await fetch(`${baseUrl}/api/hello`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      packVersion: "1.0.0",
      worldName,
      localPlayer: local ?? null,
      players: local ? [local, ...others] : [],
      capabilities: {
        biomes: !setup.oldPack,
        ownedEntityGroups: !setup.oldPack,
        blockWriteModes: true,
        regionReadiness: true,
        bulkBlockWrites: true,
        smallWriteBatches: true,
        guardedWrites: true,
        materialDefaults: true,
        regionReads: true,
        regionRanges: true,
        compactReads: true,
        guardedViews: true,
        uniformRegions: true,
      },
    }),
  });
  assert.equal(response.status, 200);
}

async function startBlood(executable: string, setup: Setup) {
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
  const world = newWorld(setup);
  const pack = new FakePack({ baseUrl, world });
  await pack.start();
  await sayCapabilities(baseUrl, world, setup);
  const url = `http://127.0.0.1:${mcpPort}/mcp`;
  return { side: { name: "Blood", url, token, pack, world }, server };
}

/** One bridge of each kind, with its own pack and world. */
async function startPair(executable: string, setup: Setup = {}) {
  const harness = await startHarness({ pollIntervalMs: 5 });
  await harness.pack.stop();
  const world = newWorld(setup);
  const baseUrl = `http://127.0.0.1:${harness.packPort}`;
  const pack = new FakePack({ baseUrl, world });
  await pack.start();
  await sayCapabilities(baseUrl, world, setup);
  const ts: Side = {
    name: "TypeScript",
    url: `http://127.0.0.1:${harness.mcpPort}/mcp`,
    // startHarness puts its token here.
    token: process.env["MCP_BRIDGE_TOKEN"]!,
    pack,
    world,
  };
  const { side: blood, server } = await startBlood(executable, setup);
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

/** Several locates at once: both bridges must finish one before they start the next. */
async function compareTogether({ ts, blood }: Pair): Promise<void> {
  const names = ["ice_plains", "cherry_grove", "mesa_bryce", "lush_caves"];
  const run = async (side: Side) => {
    side.pack.clearLog();
    side.world.script = undefined;
    const found = await Promise.all(
      names.map((name) =>
        rpc(
          side,
          "tools/call",
          `"name":"biome","arguments":${JSON.stringify(locate(name))},`
        )
      )
    );
    const order: string[] = [];
    const tasks: Record<string, Json[]> = {};
    for (const task of side.pack.tasksSeen) {
      if (task.type !== "biomeOp" || task.op !== "locate") continue;
      const { id: _id, ...rest } = task;
      if (order.at(-1) !== task.biome) order.push(task.biome!);
      (tasks[task.biome!] ??= []).push(rest as unknown as JsonObject);
    }
    assert.equal(order.length, names.length, `${side.name}: ${order.join()}`);
    const results = found.map(
      (r) => (r as { structuredContent: Json }).structuredContent
    );
    return { tasks, results };
  };
  total++;
  try {
    const [a, b] = await Promise.all([run(ts), run(blood)]);
    assert.deepEqual(b, a);
    console.log("biome, four locates at once: 1/1 match");
  } catch (error) {
    failures.push(`four locates at once\n${String(error)}`);
  }
}

const executable = resolve(
  process.argv[2] ?? resolve(import.meta.dir, "../bridge")
);
const mutated = mutatedCases(600);
/** Lanes run side by side, each on its own pair of bridges. Groups in a lane run in order. */
type Lane = Array<[string, Case[]]>;
const lanes: Array<Lane | { setup: Setup; groups: Lane }> = [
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
  ...slowCases.map((c, i): Lane => [[`blocks, slow ${i + 1}`, [c]]]),
  [["entities", entitiesCases]],
  [["biome", biomeCases]],
  [["biome, no list yet", freshBiomeCases]],
  ...badBiomeLists.map((c, i): Lane => [[`biome, bad list ${i + 1}`, [c]]]),
  [["biome, lost tile", lostTileCases]],
  ...slowEntityCases.map((c, i): Lane => [[`lost answer ${i + 1}`, [c]]]),
  { setup: { oldPack: true }, groups: [["old pack", oldPackCases]] },
  ...[[], ["Ann Lee"]].map((players) => ({
    setup: { players },
    groups: [
      [`${players.length} players`, playerCountCases(players.length > 0)],
    ] as Lane,
  })),
  [["numbers", numberCases(150)]],
  [["mutated arguments, first half", mutated.slice(0, 300)]],
  [["mutated arguments, second half", mutated.slice(300)]],
];

await Promise.all(
  lanes.map(async (lane, i) => {
    const { setup, groups } =
      "groups" in lane ? lane : { setup: {}, groups: lane };
    const pair = await startPair(executable, setup);
    try {
      if (i === 0) {
        const tools = await compareTools(pair.ts, pair.blood);
        console.log(`tools/list: ${tools}/${tools} match`);
      }
      for (const [group, cases] of groups) await compare(pair, group, cases);
      if (groups[0]![0] === "biome") await compareTogether(pair);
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
