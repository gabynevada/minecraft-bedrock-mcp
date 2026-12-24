/**
 * Compares `build_shape` with the TypeScript bridge, without Minecraft.
 *
 *     blood build -o bridge && bun parity/build.ts [path/to/bridge]
 *
 * First the shapes themselves (see build-geometry.ts), then the tool: the same
 * calls go to both bridges, each with its own simulated pack and world. The
 * tasks that the packs receive, the results and the final worlds must be equal.
 *
 * `--part=tool`, `--part=geometry` or `--part=sphere` runs one part, and
 * `--cases=400 --seed=1` sets the random shapes. Every accepted difference is in
 * KNOWN with its reason, and one that no longer shows up fails the run too.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { FakePack } from "../../../tests/helpers/fake-pack.js";
import { FakeWorld, makePlayer } from "../../../tests/helpers/fake-world.js";
import { startHarness } from "../../../tests/helpers/harness.js";
import {
  compareGeometry,
  GEOMETRY_PARTS,
  randomFrom,
} from "./build-geometry.js";
import { option } from "./harness.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** What the pack answers instead of its usual reply, given how many tasks of the
 * same type came before in this call. "silence" never answers, and "restart"
 * drops the connection while the caller waits. `restartAfter` drops it that
 * many milliseconds after the answer. */
type Reply = Partial<TaskResult> & { restartAfter?: number };
type Script = (
  task: Task,
  nth: number
) => Reply | "silence" | "restart" | undefined;

interface Case {
  args: JsonObject | string;
  /** `same` only requires that both bridges agree; generated cases use it. */
  expect: "success" | "failure" | "invalid" | "same";
  script?: Script;
  known?: keyof typeof KNOWN;
}

interface Result {
  /** Set when the arguments were refused. */
  invalid?: true;
  envelope?: JsonObject;
  tasks: JsonObject[];
  /** Every block of the world, in the order in which it was first written. */
  world: string[];
}

const KNOWN = {
  noReceipt: {
    reason:
      "Blood keeps no operation receipts and cannot name one, so only the reason for a missing answer is worded differently.",
    settle: (ts: Result, blood: Result) => {
      const [a, b] = [ts, blood].map((o) => o.envelope!["message"] as string);
      const [left, right] = [
        /(?:Task timed out \(10000ms\); outcome unknown: \w+|Pack disconnected: [\w ]+)\. Reconcile receipt: minecraft:\/\/operations\/[\w-]+/,
        /(?:The pack did not answer in time|The pack disconnected)\. The effect is unknown\./,
      ];
      assert.match(a!, left!);
      assert.match(b!, right!);
      ts.envelope!["message"] = a!.replace(left!, "NO ANSWER");
      blood.envelope!["message"] = b!.replace(right!, "NO ANSWER");
    },
  },
  largeResultInline: {
    reason:
      "Blood has no MCP resources, so it sends results over 32 KB inline. The retained TypeScript result must hold the same data.",
    settle: async (ts: Result, _blood: Result, side: Side) => {
      const delivery = ts.envelope!["delivery"] as JsonObject;
      assert.equal(delivery["data"], "resource");
      assert.equal(ts.envelope!["data"], undefined);
      ts.envelope = await readRetained(side, delivery["uri"] as string);
    },
  },
  lastSigma: {
    reason:
      "JavaScript writes a capital sigma at the end of a word as ς in lower case, Blood as σ. No block has such a name.",
    settle: (ts: Result, blood: Result) => {
      assert(JSON.stringify(ts.envelope).includes("a:οδος"));
      const same = (result: Result) =>
        JSON.parse(
          JSON.stringify(result).replaceAll("a:οδος", "a:οδοσ")
        ) as Result;
      assert(JSON.stringify(blood.envelope).includes("a:οδοσ"));
      Object.assign(ts, same(ts));
    },
  },
  cubeText: {
    reason:
      "The TypeScript description of the cube promises sequences, which build_shape has on neither bridge.",
    settle: (ts: Result) => {
      const data = ts.envelope!["data"] as JsonObject;
      const text = data["description"] as string;
      assert(text.endsWith(" Supports sequences for automation."));
      data["description"] = text.replace(
        " Supports sequences for automation.",
        ""
      );
    },
  },
} satisfies Record<
  string,
  {
    reason: string;
    settle: (ts: Result, blood: Result, side: Side) => Promise<void> | void;
  }
>;

// ── Bridges and worlds ─────────────────────────────────────────────────────

class ScriptedWorld extends FakeWorld {
  script: Script | undefined;
  restart: () => void = () => {};
  private readonly counts = new Map<string, number>();

  begin(script: Script | undefined): void {
    this.script = script;
    this.counts.clear();
    this.stored.clear();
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

interface Side {
  name: string;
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
type Capabilities = Partial<Record<keyof typeof CURRENT, boolean>>;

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
  change: Capabilities
): Promise<Side> {
  const baseUrl = `http://127.0.0.1:${packPort}`;
  const world = new ScriptedWorld({ players: [makePlayer("Gaby")] });
  world.restart = () => {
    void fetch(`${baseUrl}/api/disconnect`, { method: "POST", body: "{}" });
  };
  const pack = new FakePack({ baseUrl, world, pollIntervalMs: 3 });
  await pack.start();
  await say(baseUrl, change);
  await pack.drain();
  return { name, url: `http://127.0.0.1:${mcpPort}/mcp`, token, pack, world };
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

async function startPair(executable: string, change: Capabilities) {
  const harness = await startHarness({ pollIntervalMs: 5 });
  await harness.pack.stop();
  const ts = await connect(
    "TypeScript",
    harness.packPort,
    harness.mcpPort,
    // startHarness puts its token here.
    process.env["MCP_BRIDGE_TOKEN"]!,
    change
  );
  const [packPort, mcpPort] = await freePorts();
  const token = "parity-token";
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
    if (ready) break;
    assert(i < 200 && server.exitCode === null, "Blood did not start");
    await Bun.sleep(25);
  }
  const blood = await connect("Blood", packPort, mcpPort, token, change);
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

// ── Calls ──────────────────────────────────────────────────────────────────

async function rpc(side: Side, method: string, params: string): Promise<Json> {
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

/** Joins the pages of a result that the TypeScript bridge kept as a resource. */
async function readRetained(side: Side, index: string): Promise<JsonObject> {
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

async function call(side: Side, c: Case): Promise<Result> {
  side.pack.clearLog();
  side.world.begin(c.script);
  const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
  const result = (await rpc(
    side,
    "tools/call",
    `"name":"build_shape","arguments":${args},`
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
  for (const task of tasks) {
    delete task["id"];
    if (typeof task["cmd"] !== "string") continue;
    // The names of ticking areas differ, but each must be removed again.
    task["cmd"] = task["cmd"].replace(/\bmcpld_[a-z0-9]+_[a-z0-9]+$/, (n) => {
      if (!names.includes(n)) names.push(n);
      return `AREA_${names.indexOf(n)}`;
    });
  }
  const world = side.world.contents();
  const envelope = result.structuredContent;
  if (!envelope) {
    assert.equal(result.isError, true, `${side.name} gave no result object`);
    assert.match(
      result.content[0]!.text,
      /^Input validation error: Invalid arguments for tool build_shape: /
    );
    return { invalid: true, tasks, world };
  }
  assert.deepEqual(JSON.parse(result.content[0]!.text), envelope);
  assert.equal(result.isError, envelope["success"] !== true);
  return { envelope, tasks, world };
}

/** Replaces references with what they point to. */
function plainSchema(node: Json, defs: JsonObject): Json {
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

async function compareListing({ ts, blood }: Pair): Promise<void> {
  const [theirs, ours] = await Promise.all(
    [ts, blood].map(async (side) => {
      const list = (await rpc(side, "tools/list", "")) as {
        tools: JsonObject[];
      };
      return list.tools.find((tool) => tool["name"] === "build_shape")!;
    })
  );
  const [a, b] = [theirs!, ours!].map((tool) => {
    const schema = tool["inputSchema"] as JsonObject;
    return plainSchema(schema, (schema["$defs"] ?? {}) as JsonObject);
  });
  assert.deepEqual(b, a, "input schema");
  assert.deepEqual(ours!["annotations"], theirs!["annotations"]);
  assert.equal(ours!["title"], theirs!["title"]);
  // Blood has no schematic tool to point to.
  const extra = " Use schematic for mixed materials and block states.";
  const text = theirs!["description"] as string;
  assert(text.endsWith(extra));
  assert.equal(ours!["description"], text.slice(0, -extra.length));
}

// ── Written cases ──────────────────────────────────────────────────────────

const center = { centerX: 10, centerY: 80, centerZ: -20 };
const SMALL: Record<string, JsonObject> = {
  cube: { x1: 0, y1: 64, z1: 0, x2: 4, y2: 67, z2: 5 },
  line: { x1: 0, y1: 64, z1: 0, x2: 12, y2: 70, z2: -5 },
  sphere: { ...center, radius: 3 },
  cylinder: { ...center, radius: 3, height: 5 },
  ellipsoid: { ...center, radiusX: 2, radiusY: 3, radiusZ: 5 },
  torus: { ...center, majorRadius: 6, minorRadius: 2 },
  helix: { ...center, radius: 4, height: 9, turns: 2 },
  bezier: {
    startX: 0,
    startY: 70,
    startZ: 0,
    endX: 20,
    endY: 70,
    endZ: 9,
    controlPoints: [{ x: 10, y: 90, z: 5 }],
  },
  paraboloid: { ...center, radius: 5, height: 6 },
  hyperboloid: { ...center, baseRadius: 5, waistRadius: 2, height: 9 },
};
const NAMES = Object.keys(SMALL);
const make = (
  shape: string,
  more: JsonObject = {},
  top: JsonObject = {}
): JsonObject => ({ shape, params: { ...SMALL[shape]!, ...more }, ...top });
const ok = (args: Case["args"], more: Partial<Case> = {}): Case => ({
  args,
  expect: "success",
  ...more,
});
const fails = (args: Case["args"], more: Partial<Case> = {}): Case => ({
  args,
  expect: "failure",
  ...more,
});
const invalid = (...list: Case["args"][]): Case[] =>
  list.map((args) => ({ args, expect: "invalid" }));

const DIRECTIONS = ["+x", "+y", "+z", "-x", "-y", "-z", "custom"];

/** Every letter that lower case changes, the sigma apart. */
const CAPITALS = Array.from({ length: 0x20000 }, (_, i) =>
  (i >= 0xd800 && i < 0xe000) || i === 0x3a3 ? "" : String.fromCodePoint(i)
)
  .filter((letter) => letter.toLowerCase() !== letter)
  .join("");

const validCases: Case[] = [
  ...NAMES.flatMap((shape) => [
    ok(make(shape)),
    ok(make(shape, {}, { action: "build" })),
    ok(make(shape, { material: "glass" })),
    ok(make(shape, { material: "Minecraft:Gold_BLOCK" })),
    ok(make(shape, { material: "Gold_Block" })),
    ok(make(shape, { material: "" })),
    ok(make(shape, { material: 'a:b:"c"\\\n\u0001 é😀ÀΣa İx' })),
    ok(
      { shape, action: "describe" },
      shape === "cube" ? { known: "cubeText" } : {}
    ),
  ]),
  ok(make("torus", { material: "a:ΟΔΟΣ" }), { known: "lastSigma" }),
  ok(make("torus", { material: `a:${CAPITALS}` })),
  ok({ shape: "line", action: "describe", params: { any: [1, null] } }),
  ok({ shape: "line", action: "describe", params: {} }),
  ...["cube", "sphere"].flatMap((shape) =>
    DIRECTIONS.flatMap((direction) =>
      [false, true].map((hollow) => ok(make(shape, { direction, hollow })))
    )
  ),
  ...["cylinder", "torus", "helix", "paraboloid", "hyperboloid"].flatMap(
    (shape) => ["x", "y", "z"].map((axis) => ok(make(shape, { axis })))
  ),
  ...["cylinder", "ellipsoid", "torus", "paraboloid", "hyperboloid"].map(
    (shape) => ok(make(shape, { hollow: true }))
  ),
  ...["x", "y", "z"].flatMap((axis) =>
    ["positive", "negative"].flatMap((direction) => [
      ok(make("paraboloid", { axis, direction })),
      ok(make("paraboloid", { axis, direction, hollow: true, height: 1 })),
      ok(make("helix", { axis, direction })),
      ok(make("helix", { axis, direction, clockwise: false })),
      ok(make("helix", { axis, direction, chirality: "left" })),
    ])
  ),
  // Where the two disagree, chirality wins.
  ...[true, false].flatMap((clockwise) =>
    ["left", "right"].map((chirality) =>
      ok(make("helix", { clockwise, chirality }))
    )
  ),
  // Fractions of a block, which only sizes may keep.
  ok(make("sphere", { radius: 2.5 })),
  ok(make("sphere", { radius: 1.1, direction: "+x" })),
  ok(make("sphere", { centerX: 0.9, centerY: 70.999, centerZ: -0.1 })),
  ok(make("cylinder", { radius: 2.5, height: 1.4 })),
  ok(make("ellipsoid", { radiusX: 1.5, radiusY: 2.49, radiusZ: 1 })),
  ok(make("torus", { majorRadius: 5.5, minorRadius: 1.49 })),
  ok(make("helix", { radius: 1.5, height: 2.5, turns: 0.75 })),
  ok(make("bezier", { segments: 10.5 })),
  ok(make("bezier", { segments: 1000 })),
  ok(make("bezier", { adaptive: false })),
  ok(make("bezier", { adaptive: true, startX: -900.5 })),
  ok(
    make("bezier", {
      controlPoints: [{ x: 1.5, y: 70, z: -2.5, note: "extra", more: null }],
    })
  ),
  ok(
    make("bezier", {
      controlPoints: Array.from({ length: 10 }, (_, i) => ({
        x: i * 3,
        y: 70 + (i % 4),
        z: -i,
      })),
    })
  ),
  ok(make("paraboloid", { radius: 2.5, height: 3.5 })),
  ok(make("hyperboloid", { baseRadius: 3.4, waistRadius: 3.3, height: 4 })),
  ok(make("hyperboloid", { height: 5 })),
  ok(make("hyperboloid", { height: 5.4, axis: "x", hollow: true })),
  ok(make("paraboloid", { height: 1 })),
  ok(make("paraboloid", { height: 1.4 })),
  ok(
    '{"shape":"sphere","params":{"centerX":-0,"centerY":70.0,"centerZ":1e2,"radius":2,"radius":1}}'
  ),
  // One block, one row, and corners in any order.
  ok(make("cube", { x2: 0, y2: 64, z2: 0 })),
  ok(make("cube", { x1: 9, y1: 70, z1: 3.7, x2: -3.2, hollow: true })),
  ok(make("line", { x2: 0, y2: 64, z2: 0 })),
  // The largest cube, and one block too many.
  ok(make("cube", { x1: 0, y1: 0, z1: 0, x2: 31, y2: 31, z2: 31 })),
  ok(
    make("cube", { x1: 0, y1: 0, z1: 0, x2: 31, y2: 31, z2: 31, hollow: true })
  ),
  ok(make("line", { x2: 100, y2: 64, z2: 0 })),
  // The ends of the world.
  ok(make("cube", { y1: -64, y2: 319.9 })),
  ok(make("line", { y1: -64, y2: -60 })),
  ok(make("line", { y1: 319, y2: 315 })),
  ok(make("sphere", { centerY: 316, radius: 3 })),
  ok(make("sphere", { centerY: 316, radius: 3.9 })),
  ok(make("sphere", { centerY: -61, radius: 3.9 })),
  ok(make("cylinder", { centerY: 319, height: 1 })),
  ok(make("cylinder", { centerY: -64 })),
  ok(make("helix", { centerX: 29_999_996, centerZ: -29_999_996 })),
  ok(make("helix", { centerY: -55, direction: "negative" })),
  ok(make("helix", { axis: "x", centerX: 29_999_991 })),
  ok(make("line", { x1: 30_000_000, x2: 29_999_990 })),
  ok(make("sphere", { centerX: -29_999_997 })),
  ok(make("sphere", { centerZ: 29_999_997.5, radius: 2.9 })),
  ok(make("torus", { axis: "x", centerX: -29_999_998 })),
  ok(make("torus", { axis: "z", centerY: -56 })),
  ok(make("paraboloid", { centerY: -64 })),
  ok(make("paraboloid", { centerY: 314 })),
  ok(make("paraboloid", { axis: "z", centerZ: 29_999_995 })),
  ok(make("hyperboloid", { centerY: -64 })),
  ok(make("hyperboloid", { centerY: 311 })),
  // The ends reach five blocks from the axis, the same as the diagonal of 3 and 4.
  ok(
    make("hyperboloid", {
      baseRadius: 4,
      waistRadius: 3,
      centerX: 29_999_995,
    })
  ),
  // A curve may pass outside the world.
  ok(make("bezier", { controlPoints: [{ x: 10, y: 30_000_000, z: 5 }] })),
  ok(make("bezier", { startX: 30_000_000, endX: -30_000_000 })),
];

const refusedCases: Case[] = [
  fails(make("line", { x2: 101, y2: 64, z2: 0 })),
  fails(make("line", { x2: 1e300 })),
  fails(make("line", { x1: -1.7e308, x2: 1.7e308 })),
  fails(make("line", { x1: 2 ** 53, x2: 2 ** 53 + 2 })),
  fails(make("line", { x1: 30_000_001, x2: 29_999_999 })),
  fails(make("line", { z1: -29_999_999, z2: -30_000_001 })),
  fails(make("line", { x1: 30_000_001, x2: 30_000_200 })),
  fails(make("line", { x1: 30_000_001, y2: 321 })),
  fails(make("line", { y2: 320 })),
  fails(make("line", { y1: -64.1, y2: -60 })),
  fails(make("sphere", { centerY: 317, radius: 3 })),
  fails(make("sphere", { centerY: -61.5, radius: 3 })),
  fails(make("sphere", { centerX: 1e17 })),
  fails(make("sphere", { centerX: 123_456_789_012 })),
  fails(make("sphere", { centerX: 29_999_998 })),
  fails(make("sphere", { centerZ: -29_999_998, radius: 2.1 })),
  fails(make("sphere", { centerX: 1e17, centerY: 400 })),
  fails(make("cylinder", { centerY: 317 })),
  fails(make("cylinder", { axis: "x", centerY: -62 })),
  fails(make("cylinder", { axis: "z", centerZ: 29_999_997 })),
  fails(make("cylinder", { radius: 30, height: 50 })),
  fails(make("cylinder", { centerX: -29_999_998 })),
  fails(make("ellipsoid", { centerY: 318 })),
  fails(make("ellipsoid", { radiusX: 50, radiusY: 50, radiusZ: 50 })),
  fails(make("ellipsoid", { centerX: 1e300 })),
  fails(make("torus", { centerY: -63 })),
  fails(make("torus", { axis: "x", centerY: -57 })),
  fails(make("torus", { axis: "z", centerZ: 29_999_999 })),
  fails(make("torus", { centerX: 1e300 })),
  fails(make("torus", { majorRadius: 4, minorRadius: 4 })),
  fails(make("torus", { majorRadius: 4.4, minorRadius: 4 })),
  fails(make("torus", { majorRadius: 50, minorRadius: 20 })),
  fails(make("helix", { centerY: 311 })),
  fails(make("helix", { centerY: -56, direction: "negative" })),
  fails(make("helix", { axis: "x", centerX: 29_999_992 })),
  fails(
    make("helix", { axis: "z", centerZ: -29_999_992, direction: "negative" })
  ),
  fails(make("bezier", { startX: 30_000_001 })),
  fails(make("bezier", { endZ: -30_000_001 })),
  fails(make("bezier", { startY: 1e300 })),
  fails(make("bezier", { controlPoints: [{ x: 1e17, y: 70, z: 0 }] })),
  fails(make("bezier", { controlPoints: [{ x: 0, y: -30_000_001, z: 0 }] })),
  fails(make("bezier", { controlPoints: [] })),
  fails(
    make("bezier", {
      controlPoints: Array.from({ length: 11 }, () => ({ x: 1, y: 2, z: 3 })),
    })
  ),
  fails(make("paraboloid", { centerY: 315 })),
  fails(make("paraboloid", { axis: "x", centerY: -60 })),
  fails(make("paraboloid", { axis: "z", centerZ: 29_999_996 })),
  fails(make("paraboloid", { centerX: 1e300 })),
  fails(make("paraboloid", { centerY: -65 })),
  fails(make("paraboloid", { radius: 50, height: 50 })),
  fails(make("hyperboloid", { centerY: 312 })),
  fails(make("hyperboloid", { centerY: -65 })),
  fails(make("hyperboloid", { axis: "x", centerY: -60 })),
  fails(make("hyperboloid", { centerZ: 1e300 })),
  fails(
    make("hyperboloid", {
      baseRadius: 4,
      waistRadius: 3,
      centerX: 29_999_996,
    })
  ),
  // Which complaint comes first.
  fails(make("hyperboloid", { waistRadius: 5, centerY: 400 })),
  fails(make("hyperboloid", { waistRadius: 5 })),
  fails(make("hyperboloid", { baseRadius: 50, waistRadius: 30, height: 100 })),
];

const invalidCases: Case[] = [
  ...invalid(
    {},
    { shape: "cone", params: {} },
    { shape: null, params: {} },
    { shape: "Cube", action: "describe" },
    { shape: "cube" },
    { shape: "cube", params: null },
    { shape: "cube", params: [] },
    { shape: "cube", action: "describe", params: null },
    { shape: "cube", action: "describe", params: [1] },
    { shape: "cube", action: "describe", extra: 1 },
    make("cube", {}, { action: "sequence" }),
    make("cube", {}, { action: null }),
    make("cube", {}, { extra: true }),
    make("cube", { action: "build" }),
    make("cube", { x2: 32, y1: 0, y2: 31, z2: 31 }),
    make("cube", { x2: 32_768, y2: 64, z2: 0 }),
    make("cube", { x1: 2 ** 53, x2: 2 ** 53 }),
    make("cube", { x1: 1e300 }),
    make("cube", { y1: -64.01 }),
    make("cube", { y2: 320 }),
    // Turned, it would leave the world.
    make("cube", { x1: 0, x2: 10, y1: 318, y2: 318, z2: 0, direction: "+x" }),
    make("cube", { direction: "up" }),
    make("sphere", { radius: 0.99 }),
    make("sphere", { radius: 20.01 }),
    make("sphere", { hollow: "true" }),
    make("sphere", { hollow: null }),
    make("sphere", { material: 5 }),
    make("sphere", { material: null }),
    make("cylinder", { axis: "w" }),
    make("cylinder", { direction: "+x" }),
    make("helix", { turns: 0.4 }),
    make("helix", { height: 1.9 }),
    make("helix", { chirality: "up" }),
    make("bezier", { segments: 9 }),
    make("bezier", { segments: 1001 }),
    make("bezier", { controlPoints: null }),
    make("bezier", { controlPoints: { x: 1, y: 2, z: 3 } }),
    make("bezier", { controlPoints: [{ x: 1, y: 2 }] }),
    make("bezier", { controlPoints: [{ x: 1, y: 2, z: "3" }] }),
    make("bezier", { controlPoints: [null] }),
    make("paraboloid", { direction: "+x" }),
    '{"shape":"sphere","params":{"centerX":1e999,"centerY":70,"centerZ":0,"radius":2}}'
  ),
  // Every required member, missing or of the wrong type.
  ...NAMES.flatMap((shape) =>
    Object.keys(SMALL[shape]!).flatMap((name) => {
      const { [name]: _gone, ...rest } = SMALL[shape]!;
      return invalid(
        { shape, params: rest },
        make(shape, { [name]: "7" }),
        make(shape, { [name]: null })
      );
    })
  ),
  // Every number just past its limits, and on them.
  ...(
    [
      ["cylinder", "radius", 1, 30],
      ["cylinder", "height", 1, 50],
      ["ellipsoid", "radiusX", 1, 50],
      ["ellipsoid", "radiusY", 1, 50],
      ["ellipsoid", "radiusZ", 1, 50],
      ["torus", "majorRadius", 3, 50],
      ["torus", "minorRadius", 1, 20],
      ["helix", "radius", 1, 50],
      ["helix", "height", 2, 100],
      ["helix", "turns", 0.5, 20],
      ["paraboloid", "radius", 2, 50],
      ["paraboloid", "height", 1, 50],
      ["hyperboloid", "baseRadius", 3, 50],
      ["hyperboloid", "waistRadius", 1, 30],
      ["hyperboloid", "height", 4, 100],
    ] as const
  ).flatMap(([shape, name, low, high]) => [
    ...invalid(
      make(shape, { [name]: low - 0.001 }),
      make(shape, { [name]: high + 0.001 })
    ),
    { args: make(shape, { [name]: low }), expect: "same" as const },
    { args: make(shape, { [name]: high }), expect: "same" as const },
  ]),
];

// ── Partial, failed and odd replies ────────────────────────────────────────

const batch =
  (reply: Partial<TaskResult> | "silence" | "restart", nth = 0): Script =>
  (task, n) =>
    task.type === "blockWriteBatchOp" && n === nth ? reply : undefined;
const receipts = (list: unknown): Partial<TaskResult> => ({
  data: { receipts: list },
});
const good = (count: number, placed = 1) =>
  Array.from({ length: count }, () => ({ success: true, placed }));
/** Six fills, which hold this many blocks, in one guarded task. */
const box = make("cube", { hollow: true });
const boxFills = [20, 25, 15, 12, 16, 8];
const placedBox = boxFills.map((placed) => ({ success: true, placed }));
const notLoaded = { data: { notStarted: "REGION_NOT_LOADED" } };

const guardedCases: Case[] = [
  ok(box, { script: batch(receipts(placedBox)) }),
  // Fewer blocks than asked, without another try.
  ok(box, { script: batch(receipts(good(6))) }),
  ok(box, { script: batch(receipts(good(6, 0))) }),
  // Without counts the total is an estimate.
  ok(box, {
    script: batch(receipts(placedBox.map(() => ({ success: true })))),
  }),
  ok(box, {
    script: batch(receipts([...placedBox.slice(0, 5), { success: true }])),
  }),
  // One fill fails: the first, one in the middle, the last.
  ...[0, 3, 5].flatMap((n) =>
    [
      { success: false, error: "Unknown block" },
      { success: false },
      { success: false, error: null },
      { success: false, error: "" },
      { success: false, error: 7 },
      { success: false, error: true },
      { success: false, placed: 0, error: "with a count" },
    ].map((failure) =>
      fails(box, {
        script: batch(receipts([...placedBox.slice(0, n), failure])),
      })
    )
  ),
  // Receipts that cannot be true.
  ...[
    [],
    null,
    {},
    "receipts",
    good(5),
    [...placedBox, { success: true, placed: 1 }],
    [{ success: false }, ...good(5)],
    [...good(2), { success: false }, { success: false }],
    [null, ...good(5)],
    [7, ...good(5)],
    [...good(5), {}],
    [...good(5), { success: "true", placed: 1 }],
    [...good(5), { success: true, placed: 1.5 }],
    [...good(5), { success: true, placed: -1 }],
    [...good(5), { success: true, placed: 9 }],
    [{ success: true, placed: 21 }, ...good(5)],
    [...good(5), { success: true, placed: null }],
    [...good(5), { success: true, placed: "1" }],
    [...good(5), { success: false, placed: 99 }],
  ].map((list) => fails(box, { script: batch(receipts(list)) })),
  // Replies of the wrong shape.
  ...[
    {},
    { data: null },
    { data: "text" },
    { data: [1] },
    { data: { notStarted: "OTHER" } },
    { data: { notStarted: "REGION_NOT_LOADED", receipts: placedBox } },
    { data: { notStarted: null, receipts: placedBox } },
    { statusCode: -1, statusMessage: "Unknown task type" },
    { statusCode: -1, statusMessage: "Syntax error: unknown block" },
  ].map((reply) => fails(box, { script: batch(reply) })),
  // Not loaded yet: the same writes again, with a ticking area.
  ok(box, { script: batch(notLoaded) }),
  ok(make("sphere"), { script: batch(notLoaded) }),
  ok(make("sphere", { radius: 2.5 }), { script: batch(notLoaded) }),
  ok(make("cube", { x1: 3e14, x2: 3e14 + 2 }), { script: batch(notLoaded) }),
  // Refused again, which only a guarded write may be.
  fails(box, {
    script: (task) =>
      task.type === "blockWriteBatchOp" ? notLoaded : undefined,
  }),
  // The ticking area is refused, so there is one try and no removal.
  ok(box, {
    script: (task, n) =>
      task.type === "cmd"
        ? { statusCode: -1, statusMessage: "Too many ticking areas" }
        : batch(notLoaded)(task, n),
  }),
  fails(box, {
    script: (task, n) =>
      task.type === "cmd"
        ? { statusCode: -1, statusMessage: "Too many ticking areas" }
        : task.type === "blockWriteBatchOp"
          ? n === 0
            ? notLoaded
            : receipts([{ success: false, error: "No such block" }])
          : undefined,
  }),
  // Removing it fails, which changes nothing for the caller.
  ok(box, {
    script: (task, n) =>
      task.type === "cmd" && task.cmd.includes("remove")
        ? { statusCode: -1, statusMessage: "No such area" }
        : batch(notLoaded)(task, n),
  }),
  // The pack cannot say whether the area is loaded, or says something odd.
  ...[
    { statusCode: -1, statusMessage: "No" },
    {},
    { data: { loaded: "true" } },
    { data: { loaded: false } },
  ].map((reply) =>
    ok(box, {
      script: (task, n) =>
        task.type === "blockQueryOp" ? reply : batch(notLoaded)(task, n),
    })
  ),
];

/** Many fills, most of them small enough for tasks of more than 64. */
const big = make("sphere", { radius: 12, hollow: true });
/** They hold 64, 103, 64, 185 and 6 fills. */
const TASKS_IN_BIG = 5;
/** Fills too large to share a task. */
const heavy = make("cylinder", { radius: 28, height: 24 });
const longName = (length: number) => "x".repeat(length);

/** The longest name with which the 58 fills of a diagonal fit the 2 MB of a task. */
const LONGEST_NAME = (() => {
  const operations = Array.from({ length: 58 }, (_, i) => {
    const at = { x: i, y: 64 + i, z: i };
    return { from: at, to: at, blockId: "minecraft:" };
  });
  const id = "00000000-0000-0000-0000-000000000000";
  const empty = {
    type: "blockWriteBatchOp",
    id,
    operations,
    stopOnError: true,
    requireLoaded: true,
  };
  return Math.floor((2_097_152 - JSON.stringify(empty).length) / 58);
})();

const batchCases: Case[] = [
  ok(big),
  ok(heavy),
  ok(make("sphere", { radius: 20 })),
  ok(make("sphere", { radius: 20, hollow: true, direction: "+z" })),
  ok(make("cylinder", { radius: 30, height: 28 })),
  ok(make("ellipsoid", { radiusX: 40, radiusY: 10, radiusZ: 30 })),
  ok(make("ellipsoid", { radiusX: 24, radiusY: 24, radiusZ: 24 })),
  ok(make("torus", { majorRadius: 30, minorRadius: 6 })),
  ok(make("helix", { radius: 50, height: 100, turns: 20 })),
  ok(make("bezier", { endX: 900, endZ: 700, segments: 1000 })),
  ok(make("paraboloid", { radius: 20, height: 20 })),
  ok(
    make("hyperboloid", {
      baseRadius: 14,
      waistRadius: 5,
      height: 40,
    })
  ),
  ok(make("line", { x2: 50, y2: 114, z2: 50 })),
  // Long names make for smaller tasks. JavaScript counts some letters twice.
  ok(make("sphere", { radius: 6, material: `a:${longName(510)}` })),
  ok(make("sphere", { radius: 6, material: `a:${longName(511)}` })),
  ok(make("sphere", { radius: 6, material: `a:${"😀".repeat(255)}` })),
  ok(make("sphere", { radius: 6, material: `a:${"😀".repeat(256)}` })),
  // The largest task that may be sent, and one that is larger.
  ...[LONGEST_NAME, LONGEST_NAME + 1].map((length) =>
    fails(
      make("line", { x2: 57, y2: 121, z2: 57, material: longName(length) }),
      {
        script: batch(receipts([{ success: false, error: "No such block" }])),
        known: "largeResultInline",
      }
    )
  ),
  // An answer that makes no sense, or none at all, ends the build at once.
  fails(big, { script: batch({ statusCode: -1, statusMessage: "Broken" }) }),
  fails(big, { script: batch({ statusCode: -1, statusMessage: "Broken" }, 1) }),
  fails(big, { script: batch(receipts(good(256, 0)), 1) }),
  fails(big, { script: batch(receipts(good(200, 0))) }),
  // A task of more than 64 fills must count its blocks, others need not.
  fails(big, {
    script: batch(receipts(good(103).map(() => ({ success: true }))), 1),
  }),
  ok(big, {
    script: batch(receipts(good(64).map(() => ({ success: true })))),
  }),
];

/** Each of these takes several seconds, because the build is tried again. */
const slowCases: Case[] = [
  // Always one fill short, then the best result after five tries.
  ok(big, { script: batchShort(Infinity) }),
  // Complete at the third try.
  ok(big, { script: batchShort(2) }),
  // A fill that always fails, and one that fails once.
  fails(big, { script: failing(Infinity) }),
  ok(big, { script: failing(1) }),
  // The first try gets no answer.
  fails(box, { script: batch("silence"), known: "noReceipt" }),
  fails(big, { script: batch("silence"), known: "noReceipt" }),
  fails(big, { script: batch("silence", 1), known: "noReceipt" }),
  fails(make("line", { x2: 20, y2: 84, z2: 9 }), {
    script: batch("silence"),
    known: "noReceipt",
  }),
  // The ticking area gets no answer, so it may exist and is removed.
  ok(big, {
    script: (task) =>
      task.type === "cmd" && task.cmd.includes("tickingarea add")
        ? "silence"
        : undefined,
  }),
  ok(big, {
    script: (task) => (task.type === "blockQueryOp" ? "silence" : undefined),
  }),
  ok(big, {
    script: (task) =>
      task.type === "cmd" && task.cmd.includes("tickingarea remove")
        ? "silence"
        : undefined,
  }),
  // The connection is lost, in one task and in several.
  fails(box, { script: batch("restart"), known: "noReceipt" }),
  fails(big, { script: batch("restart"), known: "noReceipt" }),
  fails(big, { script: batch("restart", 1), known: "noReceipt" }),
  fails(make("line", { x2: 20, y2: 84, z2: 9 }), {
    script: batch("restart"),
    known: "noReceipt",
  }),
  // The same with nothing but receipts before it, so no block is in doubt.
  fails(box, {
    script: (task, n) =>
      task.type === "blockQueryOp" ? "restart" : batch(notLoaded)(task, n),
  }),
  // It is lost before another try, when some blocks are confirmed or none are.
  ...[1, 0].map((placed) =>
    fails(big, {
      script: (task, n) =>
        task.type === "blockWriteBatchOp"
          ? {
              ...receipts(good(task.operations.length, placed)),
              ...(n === 0 ? { restartAfter: 400 } : {}),
            }
          : undefined,
    })
  ),
  fails(big, {
    script: batch({
      ...receipts([
        { success: true, placed: 1 },
        { success: false, error: "Odd block" },
      ]),
      restartAfter: 400,
    }),
  }),
];

/** Changes the first task of some tries of `big`, which takes TASKS_IN_BIG when
 * nothing fails and one when the first task does. */
function firstTask(
  tries: number,
  reply: (operations: number) => Partial<TaskResult>,
  tasksPerTry: number
): Script {
  return (task, n) =>
    task.type === "blockWriteBatchOp" &&
    n % tasksPerTry === 0 &&
    n / tasksPerTry < tries
      ? reply(task.operations.length)
      : undefined;
}
/** One small fill placed nothing, so the count falls short. */
function batchShort(tries: number): Script {
  return firstTask(
    tries,
    (n) => receipts([{ success: true, placed: 0 }, ...good(n - 1)]),
    TASKS_IN_BIG
  );
}
function failing(tries: number): Script {
  const refusal = { success: false, error: "Chunk not loaded" };
  return firstTask(tries, () => receipts([...good(3), refusal]), 1);
}

// ── Older packs ────────────────────────────────────────────────────────────

const write =
  (reply: Partial<TaskResult> | "silence" | "restart", nth = 0): Script =>
  (task, n) =>
    task.type === "blockWriteOp" && n === nth ? reply : undefined;

/** For a pack that takes one fill per task. */
const singleCases: Case[] = [
  ...NAMES.map((shape) => ok(make(shape))),
  ok(big),
  ok(make("sphere", { radius: 2.5 })),
  ok(box, {
    script: write({ statusMessage: "20 blocks filled", data: { placed: 20 } }),
  }),
  fails(box, { script: write({ data: { placed: "2" } }) }),
  fails(box, { script: write({ data: { placed: null } }) }),
  fails(box, { script: write({ data: { placed: 25 } }, 0) }),
  fails(box, { script: write({ data: { placed: 0.5 } }, 2) }),
];
/** Tried again and again until the count is right. */
const singleSlowCases: Case[] = [
  // "0 blocks filled" is no failure, but "10 blocks filled" is.
  ok(box, {
    script: write({ statusCode: -1, statusMessage: "0 blocks filled" }),
  }),
  ok(box, {
    script: write({ statusCode: -1, statusMessage: "10 Blocks Filled" }, 3),
  }),
  ok(box, {
    script: (task) =>
      task.type === "blockWriteOp"
        ? { statusCode: -1, statusMessage: "0 block filled" }
        : undefined,
  }),
  fails(box, {
    script: (task) =>
      task.type === "blockWriteOp" && task.from?.z === 1
        ? { statusCode: -1, statusMessage: "Unknown block" }
        : undefined,
  }),
  // A lost answer keeps the counts from before it.
  fails(box, { script: write("silence"), known: "noReceipt" }),
  fails(box, { script: write("silence", 3), known: "noReceipt" }),
  fails(big, { script: write("silence", 70), known: "noReceipt" }),
  // No counts at all, which leaves an estimate.
  ok(box, {
    script: (task) => (task.type === "blockWriteOp" ? {} : undefined),
  }),
  fails(box, { script: write("restart", 2), known: "noReceipt" }),
];

const offlineCases: Case[] = [
  ...NAMES.map((shape) => fails(make(shape))),
  ...NAMES.map((shape) =>
    ok(
      { shape, action: "describe" },
      shape === "cube" ? { known: "cubeText" } : {}
    )
  ),
  ...invalid({ shape: "cube" }, make("torus", { minorRadius: 0 })),
  // Which complaint comes first.
  fails(make("line", { x2: 200 })),
  fails(make("line", { y2: 400 })),
  fails(make("torus", { majorRadius: 3, minorRadius: 9 })),
  fails(make("bezier", { controlPoints: [] })),
  fails(make("paraboloid", { centerY: 400 })),
];

// ── Random cases ───────────────────────────────────────────────────────────

const RANGES: Record<string, Array<[string, number, number]>> = {
  sphere: [["radius", 1, 20]],
  cylinder: [
    ["radius", 1, 30],
    ["height", 1, 50],
  ],
  ellipsoid: [
    ["radiusX", 1, 50],
    ["radiusY", 1, 50],
    ["radiusZ", 1, 50],
  ],
  torus: [
    ["majorRadius", 3, 50],
    ["minorRadius", 1, 20],
  ],
  helix: [
    ["radius", 1, 50],
    ["height", 2, 100],
    ["turns", 0.5, 20],
  ],
  paraboloid: [
    ["radius", 2, 50],
    ["height", 1, 50],
  ],
  hyperboloid: [
    ["baseRadius", 3, 50],
    ["waistRadius", 1, 30],
    ["height", 4, 100],
  ],
};

function randomCases(count: number, seed: number): Case[] {
  const random = randomFrom(seed);
  const between = (lo: number, hi: number) => lo + random() * (hi - lo);
  const whole = (lo: number, hi: number) => Math.floor(between(lo, hi + 1));
  const chance = (p: number) => random() < p;
  const pick = <T>(list: readonly T[]): T => list[whole(0, list.length - 1)]!;
  const number = (lo: number, hi: number) =>
    chance(0.25) ? Number(between(lo, hi).toFixed(whole(1, 6))) : whole(lo, hi);
  const height = () => number(chance(0.1) ? -70 : 0, chance(0.1) ? 325 : 250);
  // Now and then next to the edge of the world.
  const flat = () =>
    chance(0.03) ? pick([-3e7, 3e7]) + whole(-12, 12) : number(-300, 300);
  const spot = (names: string[]) =>
    Object.fromEntries(
      names.map((name) => [name, /y/i.test(name) ? height() : flat()])
    );
  return Array.from({ length: count }, (_, i): Case => {
    const shape = NAMES[i % NAMES.length]!;
    const params: JsonObject = {};
    if (shape === "cube" || shape === "line") {
      Object.assign(params, spot(["x1", "y1", "z1"]));
      for (const axis of ["x", "y", "z"])
        params[`${axis}2`] =
          (params[`${axis}1`] as number) + number(-22, chance(0.1) ? 60 : 22);
    } else if (shape === "bezier") {
      Object.assign(params, spot(["startX", "startY", "startZ"]));
      Object.assign(params, spot(["endX", "endY", "endZ"]));
      params["controlPoints"] = Array.from({ length: whole(1, 5) }, () =>
        spot(["x", "y", "z"])
      );
      if (chance(0.4)) params["segments"] = number(10, 1000);
      if (chance(0.4)) params["adaptive"] = chance(0.5);
    } else {
      Object.assign(params, spot(["centerX", "centerY", "centerZ"]));
      for (const [name, low, high] of RANGES[shape]!)
        params[name] = number(low, chance(0.12) ? high : Math.min(high, 11));
    }
    if (chance(0.5) && !["line", "helix", "bezier"].includes(shape))
      params["hollow"] = chance(0.6);
    if (chance(0.4) && ["cube", "sphere"].includes(shape))
      params["direction"] = pick(DIRECTIONS);
    if (
      chance(0.5) &&
      !["cube", "line", "sphere", "ellipsoid", "bezier"].includes(shape)
    )
      params["axis"] = pick(["x", "y", "z"]);
    if (chance(0.5) && ["helix", "paraboloid"].includes(shape))
      params["direction"] = pick(["positive", "negative"]);
    if (shape === "helix") {
      if (chance(0.4)) params["clockwise"] = chance(0.5);
      if (chance(0.4)) params["chirality"] = pick(["left", "right"]);
    }
    if (chance(0.5)) params["material"] = pick(["glass", "a:B", "minecraft:x"]);
    // Now and then a member goes missing, changes or is added.
    if (chance(0.2)) {
      const name = pick(Object.keys(params));
      if (chance(0.3)) delete params[name];
      else
        params[chance(0.8) ? name : pick(["axis", "hollow", "radius", "x"])] =
          pick<Json>([null, true, "x", "", 0, -1, 1.5, 3, 40, 1e9, [], {}]);
    }
    return { args: { shape, params }, expect: "same" };
  });
}

// ── Running ────────────────────────────────────────────────────────────────

const failures: string[] = [];
const kinds = { success: 0, failure: 0, invalid: 0 };
const seenKnown = new Map<string, number>();
let blocksCompared = 0;
let tasksCompared = 0;

async function compare(
  { ts, blood }: Pair,
  group: string,
  cases: Case[]
): Promise<void> {
  let matched = 0;
  for (const c of cases) {
    const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
    try {
      const [a, b] = await Promise.all([call(ts, c), call(blood, c)]);
      const kind = a.invalid
        ? "invalid"
        : a.envelope!["success"] === true
          ? "success"
          : "failure";
      if (c.expect !== "same")
        assert.equal(
          kind,
          c.expect,
          `TypeScript: ${JSON.stringify(a.envelope)}`
        );
      kinds[kind]++;
      if (c.known) {
        await KNOWN[c.known].settle(a, b, ts);
        seenKnown.set(c.known, (seenKnown.get(c.known) ?? 0) + 1);
      }
      if (a.invalid) assert.deepEqual(a.tasks, [], "a task was sent");
      assert.deepEqual(b.envelope, a.envelope);
      assert.equal(b.invalid, a.invalid);
      // Text compares fast and shows the order of members too.
      if (JSON.stringify(b.tasks) !== JSON.stringify(a.tasks))
        assert.deepEqual(b.tasks, a.tasks, "tasks");
      if (b.world.join("\n") !== a.world.join("\n"))
        assert.deepEqual(b.world, a.world, "world");
      tasksCompared += a.tasks.length;
      blocksCompared += a.world.length;
      matched++;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      failures.push(`${group}: ${args.slice(0, 300)}\n${why.slice(0, 3000)}`);
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

interface Lane {
  pack?: Capabilities;
  groups: Array<[string, Case[]]>;
  offline?: boolean;
}

async function runLane(pair: Pair, lane: Lane): Promise<void> {
  try {
    if (lane.offline) {
      await compareListing(pair);
      console.log("tools/list: 1/1 match");
    }
    for (const [group, cases] of lane.groups) await compare(pair, group, cases);
    if (lane.offline) {
      await pair.disconnect();
      await compare(pair, "no pack", offlineCases);
    }
  } finally {
    await pair.stop();
  }
}

const alone = (name: string, cases: Case[], pack?: Capabilities): Lane[] =>
  cases.map((c, i) => ({
    groups: [[`${name} ${i + 1}`, [c]]],
    ...(pack ? { pack } : {}),
  }));

async function compareTool(executable: string): Promise<boolean> {
  // The TypeScript bridge logs every build.
  const { error } = console;
  console.error = () => {};
  const older = { bulkBlockWrites: false };
  const mixed = [...NAMES.map((shape) => ok(make(shape))), ok(box), ok(big)];
  const lanes: Lane[] = [
    { groups: [["valid calls", validCases]], offline: true },
    { groups: [["invalid arguments", invalidCases]] },
    {
      groups: [
        ["refused shapes", refusedCases],
        ["replies to one task", guardedCases],
      ],
    },
    { groups: [["several tasks", batchCases]] },
    ...[1, 2, 3].map((n): Lane => ({
      groups: [[`random calls ${n}`, randomCases(250, n)]],
    })),
    { pack: older, groups: [["no bulk writes", singleCases]] },
    {
      pack: older,
      groups: [["no bulk writes, random", randomCases(80, 4)]],
    },
    {
      pack: { guardedWrites: false },
      groups: [["no guarded writes", mixed]],
    },
    {
      pack: { smallWriteBatches: false },
      groups: [["no small batches", [...mixed, ok(heavy)]]],
    },
    {
      pack: { ...older, regionReadiness: false, blockWriteModes: false },
      groups: [["the oldest pack", mixed]],
    },
    ...alone("tried again", slowCases),
    ...alone("no bulk writes, tried again", singleSlowCases, older),
  ];
  // One at a time and before any call, because a free port that a bridge is about
  // to use could go to another bridge or to a call.
  const pairs: Pair[] = [];
  for (const lane of lanes)
    pairs.push(await startPair(executable, lane.pack ?? {}));
  await Promise.all(lanes.map((lane, i) => runLane(pairs[i]!, lane)));
  console.error = error;
  console.log("\nKnown differences:");
  for (const [name, { reason }] of Object.entries(KNOWN)) {
    const count = seenKnown.get(name) ?? 0;
    console.log(`- ${name} (${count} cases): ${reason}`);
    if (!count) failures.push(`Known difference ${name} no longer occurs`);
  }
  console.log(
    "- The tool description does not point to `schematic`, which Blood lacks.\n" +
      "- Ticking-area names differ. The script checks that each bridge removes what it added."
  );
  for (const failure of failures) console.error(`\nMISMATCH ${failure}`);
  const total = kinds.success + kinds.failure + kinds.invalid;
  console.log(
    `\n${total} calls (${kinds.success} succeed, ${kinds.failure} fail, ${kinds.invalid} invalid on TypeScript), ${tasksCompared} tasks, ${blocksCompared} blocks, ${failures.length} mismatches`
  );
  return failures.length === 0;
}

const part = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
const cases = option("cases", 400);
const seed = option("seed", 1);
const executable = resolve(
  process.argv.slice(2).find((a) => !a.startsWith("--")) ??
    resolve(import.meta.dir, "../bridge")
);

/** Runs the shapes in processes of their own, a few at a time. */
async function geometryParts(): Promise<boolean> {
  const waiting = [...GEOMETRY_PARTS];
  let clean = true;
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const child = Bun.spawn(
        [
          process.execPath,
          import.meta.path,
          `--part=${next}`,
          `--cases=${cases}`,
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
      clean &&= code === 0;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return clean;
}

let clean = true;
if (part && GEOMETRY_PARTS.includes(part))
  clean = await compareGeometry(part, cases, seed);
else {
  assert(!part || part === "tool" || part === "geometry", `no part ${part}`);
  if (part !== "tool") clean = await geometryParts();
  if (part !== "geometry") clean = (await compareTool(executable)) && clean;
}
process.exit(clean ? 0 : 1);
