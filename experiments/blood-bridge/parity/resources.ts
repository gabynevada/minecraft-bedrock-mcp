/**
 * Compares the MCP resources of both bridges, without Minecraft: kept results, receipts, blocks and
 * timings.
 *
 *     blood build -o bridge && bun parity/resources.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * The parts are independent: `lists`, `receipts`, `results`, `addresses` and `room`. Without `--part`
 * they run side by side, in processes of their own. Every accepted difference is in KNOWN with its
 * reason, and one that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Task } from "../../../src/transport/pack-bridge.js";
import { randomFrom } from "./build-geometry.js";
import { difference } from "./delivery.js";
import { option } from "./harness.js";
import {
  type Json,
  type JsonObject,
  type Pair,
  type Script,
  type Side,
  startPair,
} from "./two-bridges.js";

const PARTS = ["lists", "receipts", "results", "addresses", "room"] as const;
type Part = (typeof PARTS)[number];

const KNOWN = {
  goalHelp: {
    part: "lists",
    reason:
      "TypeScript serves minecraft://help/agent-goal, which explains the tool agent_goal. Blood has no such tool, does not list the text and calls it not found.",
  },
  listChanged: {
    part: "lists",
    reason:
      "TypeScript says that it reports changes of its lists, on a stream that a client may open. The lists never change on either bridge, and Blood offers no such stream.",
  },
  noData: {
    part: "addresses",
    reason:
      "When the pack's answer about a block has no data, TypeScript sends a resource with neither text nor blob, which MCP does not allow. Blood sends the text null.",
  },
  paramWording: {
    part: "addresses",
    reason:
      "For a request without a uri, TypeScript shows zod's list of problems, Blood one sentence.",
  },
  headerCheck: {
    part: "addresses",
    reason:
      "TypeScript refuses a request whose Mcp-Name header differs from the uri in its body. Blood goes by the body, for resources as for tools.",
  },
} as const;
const seen = new Set<keyof typeof KNOWN>();

let failures = 0;
let checks = 0;
/** Compares two values. A mismatch is reported at once and does not stop the part. */
function same(what: string, ts: unknown, blood: unknown): void {
  checks++;
  if (isDeepStrictEqual(ts, blood)) return;
  failures++;
  console.log(`MISMATCH ${what}${difference(ts, blood)}`);
}

// --- Requests ----------------------------------------------------------------

interface Reply {
  status: number;
  body: JsonObject;
}

async function ask(
  side: Side,
  method: string,
  params: JsonObject,
  headers: Record<string, string> = {}
): Promise<Reply> {
  const name = params["name"] ?? params["uri"];
  const response = await fetch(side.url, {
    method: "POST",
    signal: AbortSignal.timeout(50_000),
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${side.token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      // A header holds only plain characters; others are sent encoded.
      ...(typeof name === "string" && name
        ? {
            "Mcp-Name": /^[\x21-\x7e]+$/.test(name)
              ? name
              : `=?base64?${Buffer.from(name).toString("base64")}?=`,
          }
        : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "parity",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  const line = text.trimStart().startsWith("{")
    ? text
    : text
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:") && l.length > 6)!
        .slice(5);
  const body = JSON.parse(line) as JsonObject;
  // Each bridge has a name of its own.
  const meta = (body["result"] as JsonObject | undefined)?.["_meta"];
  if (meta) (body["result"] as JsonObject)["_meta"] = Object.keys(meta);
  return { status: response.status, body };
}

const read = (side: Side, uri: Json) => ask(side, "resources/read", { uri });

/** The first part of what a resource holds. */
async function part(side: Side, uri: string): Promise<JsonObject> {
  const { body } = await read(side, uri);
  assert(body["result"], `${side.name}, ${uri}: ${JSON.stringify(body)}`);
  return ((body["result"] as JsonObject)["contents"] as JsonObject[])[0]!;
}
const textOf = async (side: Side, uri: string) =>
  (await part(side, uri))["text"] as string;

interface Called {
  envelope: JsonObject;
  /** The exact text of the envelope. */
  text: string;
  content: JsonObject[];
  /** The IDs of the tasks that the call made. */
  ids: string[];
}

async function call(
  side: Side,
  tool: string,
  args: JsonObject,
  script?: Script
): Promise<Called> {
  side.pack.seen.length = 0;
  side.pack.world.begin(script);
  const { body } = await ask(side, "tools/call", {
    name: tool,
    arguments: args,
  });
  const result = body["result"] as JsonObject;
  const content = result["content"] as JsonObject[];
  const envelope = result["structuredContent"] as JsonObject;
  assert(envelope, `${side.name}: ${JSON.stringify(body).slice(0, 500)}`);
  const text = content[0]!["text"] as string;
  assert.deepEqual(JSON.parse(text), envelope);
  return {
    envelope,
    text,
    content,
    ids: side.pack.seen.map(({ task }) => task.id),
  };
}

const both = async <T>({ ts, blood }: Pair, work: (side: Side) => Promise<T>) =>
  Promise.all([work(ts), work(blood)]);

// --- Lists -------------------------------------------------------------------

async function lists(pair: Pair): Promise<void> {
  const [tsAbout, bloodAbout] = await both(pair, (side) =>
    ask(side, "server/discover", {})
  );
  const about = tsAbout.body["result"] as JsonObject;
  const { capabilities } = about;
  if (JSON.stringify(capabilities).includes('"listChanged":true'))
    seen.add("listChanged");
  about["capabilities"] = Object.fromEntries(
    Object.keys(capabilities as JsonObject).map((key) => [key, {}])
  );
  same("server/discover", tsAbout, bloodAbout);
  const [listen] = await both(pair, (side) =>
    ask(side, "subscriptions/listen", {}).then(({ status }) => status)
  );
  assert.equal(listen, 200, "TypeScript no longer has a stream of changes");

  for (const params of [{}, { cursor: "x" }] as JsonObject[]) {
    const [ts, blood] = await both(pair, (side) =>
      ask(side, "resources/list", params)
    );
    const result = ts.body["result"] as JsonObject;
    const all = result["resources"] as JsonObject[];
    result["resources"] = all.filter((r) => r["name"] !== "agent-goal-help");
    if (all.length === (result["resources"] as Json[]).length + 1)
      seen.add("goalHelp");
    same("resources/list", ts, blood);
    const [a, b] = await both(pair, (side) =>
      ask(side, "resources/templates/list", params)
    );
    same("resources/templates/list", a, b);
  }
  const help = await read(pair.blood, "minecraft://help/agent-goal");
  assert.match(JSON.stringify(help.body), /Resource not found: minecraft:/);

  // Timings, after calls whose results have the same length on both bridges.
  const calls: Array<[string, JsonObject, Script?]> = [
    ["block_query", { op: "get_many", locations: [{ x: 3, y: 70, z: 4 }] }],
    ["block_query", { op: "get_many", locations: [{ x: 3, y: 70, z: 5 }] }],
    ["player", { action: "get_location", player_name: "nobody" }],
    [
      "look",
      { x: 0, y: 70, z: 0 },
      () => ({ statusCode: -1, statusMessage: "é" }),
    ],
    [
      "effects",
      { op: "list", player: "Gaby" },
      () => ({ statusCode: -1, statusMessage: "no" }),
    ],
    [
      "build_shape",
      { shape: "cube", params: { x1: 0, y1: 64, z1: 0, x2: 1, y2: 65, z2: 1 } },
    ],
    ["system", { category: "scoreboard", action: "list_objectives" }],
    [
      "block_query",
      {
        op: "read",
        bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 31, y: 63, z: 31 } },
      },
    ],
  ];
  for (const [tool, args, script] of calls) {
    const [a, b] = await both(pair, (side) => call(side, tool, args, script));
    // The longest one is kept, under a random address.
    if (!a.envelope["delivery"]) {
      const [x, y] = [a, b].map(({ text }) =>
        text.replace(/(timestamp|startedAt|completedAt)":\d+/g, '$1":0')
      );
      same(`${tool}: text`, x, y);
    }
  }
  await both(pair, (side) =>
    ask(side, "tools/call", { name: "world", arguments: { action: "nope" } })
  );
  const [a, b] = await both(pair, async (side) => {
    const rows = JSON.parse(
      await textOf(side, "minecraft://diagnostics/tools")
    ) as JsonObject[];
    for (const row of rows) {
      const [middle, high] = [row["p50Ms"], row["p95Ms"]] as [number, number];
      assert(middle > 0 && middle <= high && high < 20_000);
      row["p50Ms"] = row["p95Ms"] = 0;
    }
    return rows;
  });
  assert(a.length > 4);
  same("timings", a, b);
}

/** Snapshots that a step of a sequence made belong to the controller that sent the sequence. */
async function sequenceSnapshots(pair: Pair): Promise<void> {
  const target = {
    action: "survey",
    target: { x: 3, z: 4 },
    radius: 3,
    render: { format: "text" },
  };
  const [a, b] = await both(pair, async (side) => {
    const run = async (args: JsonObject, controller: string, tool = "scan") => {
      const { body } = await ask(
        side,
        "tools/call",
        { name: tool, arguments: args },
        { "X-MCP-Controller-Id": controller }
      );
      return (body["result"] as JsonObject)["structuredContent"] as JsonObject;
    };
    const made = await run(
      { steps: [{ tool: "scan", arguments: target }] },
      "one",
      "sequence"
    );
    const [step] = (made["data"] as JsonObject)["results"] as JsonObject[];
    const { snapshot_id } = step!["data"] as JsonObject;
    const again = {
      action: "inspect",
      snapshot_id: snapshot_id!,
      render: { format: "text" },
    };
    const own = await run(again, "one");
    const others = await run(again, "two");
    const within = await run(
      { steps: [{ tool: "scan", arguments: again }] },
      "two",
      "sequence"
    );
    return [
      own["success"],
      others,
      (within["message"] as string).replace(/\d+ms/g, ""),
    ];
  });
  assert.equal(a[0], true);
  assert.match(JSON.stringify(a[1]), /Snapshot unavailable or expired/);
  same("snapshots made in a sequence", a, b);
}

// --- Receipts ----------------------------------------------------------------

/** The receipt of the nth task of a call, with its times checked and its ID replaced. */
async function receipt(side: Side, id: string, since: number): Promise<Json> {
  const { body } = await read(side, `minecraft://operations/${id}`);
  if (!body["result"]) return body["error"]!;
  const [content] = (body["result"] as JsonObject)["contents"] as JsonObject[];
  assert.equal(content!["uri"], `minecraft://operations/${id}`);
  const text = (content!["text"] as string).replaceAll(id, "TASK");
  const { createdAt, expiresAt } = JSON.parse(text) as Record<string, number>;
  assert(createdAt! >= since - 3 && createdAt! <= Date.now() + 3, "created");
  assert(Math.abs(expiresAt! - createdAt! - 300_000) <= 3, "expires");
  // The exact text also shows the order of members.
  return (
    text
      // Areas and jobs have names of their own.
      .replace(/mcp[lr]d_[a-z0-9]+_[a-z0-9]+/g, "AREA")
      .replace(/\d{13}_[0-9a-f-]{36}/g, "JOB")
      .replace(/"elapsed_ms":\d+/, '"elapsed_ms":0')
      .replace(
        /"(server_time|updated_at|created_at|\w+_at|\w+At)":1\d{12}/g,
        '"$1":1'
      )
      .replace(/"createdAt":\d+/, '"createdAt":0')
      .replace(/"expiresAt":\d+/, '"expiresAt":0')
  );
}

const only =
  (type: Task["type"], reply: ReturnType<Script>): Script =>
  (task) =>
    task.type === type ? reply : undefined;

async function receipts(pair: Pair): Promise<void> {
  const at = { x: 1, y: 70, z: 2 };
  const say = { command: "say hi" };
  const cases: Array<[string, string, JsonObject, Script?]> = [
    ["a command", "execute_command", say],
    [
      "a refused command",
      "execute_command",
      say,
      only("cmd", { statusCode: -3, statusMessage: 'No "é"\n', data: null }),
    ],
    [
      "a command with odd data",
      "execute_command",
      say,
      only("cmd", {
        data: { a: [1.5, null, "😀\\"], detail: { b: true } },
        executionMs: 1.25,
      }),
    ],
    [
      "a command whose result got lost",
      "execute_command",
      say,
      only("cmd", { detailUnavailable: true }),
    ],
    [
      "a command that did not start",
      "execute_command",
      say,
      only("cmd", {
        statusCode: -1,
        statusMessage: "Batch interrupted",
        notStarted: true,
      }),
    ],
    ["a read", "block_query", { op: "get", ...at }],
    [
      "a refused read",
      "block_query",
      { op: "get", ...at },
      only("blockQueryOp", { statusCode: -1, statusMessage: "no" }),
    ],
    [
      "a read without data",
      "block_query",
      { op: "get", ...at },
      only("blockQueryOp", { statusMessage: "nothing" }),
    ],
    [
      "a read of null",
      "block_query",
      { op: "get", ...at },
      only("blockQueryOp", { data: null }),
    ],
    [
      "a read whose result got lost",
      "block_query",
      { op: "get", ...at },
      only("blockQueryOp", { detailUnavailable: true }),
    ],
    ["the time", "world", { action: "get_time" }],
    ["a player", "player", { action: "get_info" }],
    ["entities", "entities", { op: "query", entityType: "pig" }],
    ["a tag", "entities", { op: "tag_add", tagName: "a", entityType: "pig" }],
    [
      "a stored value",
      "persistent_data",
      { op: "get", scope: "world", key: "k" },
    ],
    [
      "a new value",
      "persistent_data",
      { op: "set", scope: "world", key: "k", value: 1 },
    ],
    ["all keys", "persistent_data", { op: "list_keys", scope: "world" }],
    ["scores", "system", { category: "scoreboard", action: "list_objectives" }],
    ["a biome", "biome", { op: "get", ...at }],
    [
      "a shape",
      "build_shape",
      { shape: "cube", params: { x1: 0, y1: 64, z1: 0, x2: 3, y2: 65, z2: 1 } },
    ],
    [
      "a scan",
      "scan",
      {
        action: "inspect",
        bounds: { min: at, max: at },
        render: { format: "text" },
      },
    ],
    [
      "a survey",
      "scan",
      {
        action: "survey",
        target: { player_name: "Gaby" },
        radius: 2,
        render: { format: "text" },
      },
    ],
    ["a batch", "batch", { commands: ["say a", "say b"] }],
    [
      "a large answer",
      "execute_command",
      say,
      only("cmd", { data: "x".repeat(100_000) }),
    ],
    [
      "an answer too large to keep",
      "execute_command",
      say,
      only("cmd", {
        statusMessage: "é".repeat(100),
        data: "x".repeat(8_300_000),
      }),
    ],
  ];
  const kept: Array<[string, string[], string[]]> = [];
  const compareOne = async (
    what: string,
    a: string[],
    b: string[],
    since: number
  ) => {
    same(`${what}: tasks`, a.length, b.length);
    for (const i of a.keys()) {
      const [left, right] = await Promise.all([
        receipt(pair.ts, a[i]!, since),
        receipt(pair.blood, b[i]!, since),
      ]);
      same(`${what}: receipt ${i}`, left, right);
    }
  };
  for (const [what, tool, args, script] of cases) {
    const since = Date.now();
    const [a, b] = await both(pair, (side) => call(side, tool, args, script));
    await compareOne(what, a.ids, b.ids, since);
    kept.push([what, a.ids, b.ids]);
  }

  // The connection ends while the pack works. The receipts stay.
  for (const [what, tool, args, script] of [
    ["a command, dropped", "execute_command", say, only("cmd", { drop: true })],
    [
      "a read, dropped",
      "block_query",
      { op: "get", ...at },
      only("blockQueryOp", { drop: true }),
    ],
    [
      "a scan, dropped",
      "scan",
      { action: "inspect", bounds: { min: at, max: at } },
      only("blockQueryOp", { drop: true }),
    ],
  ] as typeof cases) {
    const since = Date.now();
    const [a, b] = await both(pair, (side) => call(side, tool, args, script));
    await both(pair, (side) => side.pack.settle());
    await compareOne(what, a.ids, b.ids, since);
  }
  // Commands without an answer: their receipts say so while the call waits, and afterwards.
  const since = Date.now();
  const waiting = both(pair, async (side) => {
    const answer = call(
      side,
      "execute_command",
      say,
      only("cmd", { silent: true })
    );
    while (!side.pack.seen.length) await Bun.sleep(5);
    const { id } = side.pack.seen[0]!.task;
    const early = await receipt(side, id, since);
    const { envelope } = await answer;
    const uri = /minecraft:\/\/operations\/\S+$/.exec(
      envelope["message"] as string
    )![0];
    assert.equal(uri, `minecraft://operations/${id}`);
    const late = await receipt(side, id, since);
    // The pack's answer may still come.
    side.pack.world.begin(undefined);
    await side.pack.report({
      id,
      statusCode: 0,
      statusMessage: "at last",
      data: { successCount: 1 },
    });
    return { early, late, last: await receipt(side, id, since) };
  });
  const [a, b] = await waiting;
  same("a command without an answer", a, b);
  assert.match(JSON.stringify(a), /pending.*unknown.*completed.*at last/);
  for (const [what, left, right] of kept.slice(0, 3))
    await compareOne(`${what}, later`, left, right, since - 60_000);
}

/** Which of many receipts are left when there are too many. */
async function manyReceipts(pair: Pair): Promise<void> {
  // The TypeScript bridge has greeted two packs, that of its harness too, and each greeting has a
  // receipt.
  for (let i = 0; i < 2; i++)
    await call(pair.blood, "execute_command", { command: "say one more" });
  const steps = (tool: string, args: JsonObject) => ({
    steps: Array.from({ length: 100 }, () => ({ tool, arguments: args })),
  });
  const get = steps("block_query", { op: "get", x: 1, y: 2, z: 3 });
  const run = steps("execute_command", { command: "say a" });
  const ids = await both(pair, async (side) => {
    const all: string[] = [];
    for (const args of [get, run, get, run, run])
      all.push(...(await call(side, "sequence", args)).ids);
    return all;
  });
  const left = async () =>
    both(pair, async (side) => {
      const mine = side === pair.ts ? ids[0] : ids[1];
      const found = await Promise.all(
        mine.map(async (id) =>
          (await read(side, `minecraft://operations/${id}`)).body["result"]
            ? 1
            : 0
        )
      );
      return found.join("");
    });
  const [some, others] = await left();
  assert.equal(some, "1".repeat(500));
  same("500 receipts", some, others);
  for (const args of [run, get, run, run, run, run]) {
    const more = await both(
      pair,
      async (side) => (await call(side, "sequence", args)).ids
    );
    ids[0].push(...more[0]);
    ids[1].push(...more[1]);
    const [a, b] = await left();
    assert(a.includes("0") && a.includes("1"));
    same(`${ids[0].length} receipts`, a, b);
  }
}

// --- Results -----------------------------------------------------------------

/** The pack's answer to any question about a player. */
const stored = (value: Json): Script => only("playerOp", { data: { value } });
const fetchValue = { action: "get_inventory" };

/** Compares every page of a kept result, and pages from other places in it. */
async function comparePages(
  pair: Pair,
  what: string,
  [a, b]: [Called, Called],
  pick: (n: number) => number
): Promise<void> {
  const links = [a, b].map(({ envelope, content }) => {
    const delivery = envelope["delivery"] as JsonObject;
    const uri = delivery["uri"] as string;
    assert.equal(content.at(-1)!["uri"], uri);
    return uri.replace(/index$/, "");
  }) as [string, string];
  const plain = (text: string, link: string) =>
    text
      .replaceAll(link, "LINK/")
      .replace(/(expiresAt|timestamp)(\\*)":\d+/g, '$1$2":0');
  same(`${what}: short text`, plain(a.text, links[0]), plain(b.text, links[1]));
  same(
    `${what}: content`,
    JSON.parse(plain(JSON.stringify(a.content.slice(1)), links[0])),
    JSON.parse(plain(JSON.stringify(b.content.slice(1)), links[1]))
  );
  const compareOne = async (name: string) => {
    const [left, right] = await Promise.all([
      read(pair.ts, links[0] + name),
      read(pair.blood, links[1] + name),
    ]);
    const [x, y] = [
      plain(JSON.stringify(left), links[0]),
      plain(JSON.stringify(right), links[1]),
    ];
    if (x !== y) same(`${what}: ${name}`, JSON.parse(x), JSON.parse(y));
    checks++;
    return left.body;
  };
  const index = await compareOne("index");
  const about = JSON.parse(
    ((index["result"] as JsonObject)["contents"] as JsonObject[])[0]![
      "text"
    ] as string
  ) as { characters: number; imageCount: number };
  for (let at: number | null = 0; at !== null;) {
    const body = await compareOne(`data-${at}`);
    const page = JSON.parse(
      ((body["result"] as JsonObject)["contents"] as JsonObject[])[0]![
        "text"
      ] as string
    ) as { next: string | null };
    at = page.next
      ? Number(page.next.slice(page.next.lastIndexOf("-") + 1))
      : null;
  }
  const { characters: n, imageCount } = about;
  const odd = Array.from({ length: 12 }, () => pick(n));
  for (const at of [1, n - 1, n, n + 1, 16_383, 16_384, 16_385, ...odd])
    await compareOne(`data-${at}`);
  for (const i of [0, imageCount - 1, imageCount, 1e6])
    await compareOne(`image-${i}`);
  for (const name of [
    "data",
    "data-",
    "data-01",
    "data--1",
    "data-1.5",
    "data-1e3",
    "data-9007199254740991",
    "data-9007199254740992",
    "data-99999999999999999999999",
    "image-",
    "image-00",
    "image-99999999999999999999999",
    "Index",
    "index?x",
    "index#y",
    "x",
  ])
    await compareOne(name);
}

async function results(pair: Pair, seed: number): Promise<void> {
  const next = randomFrom(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const every = Array.from({ length: 0x300 }, (_, i) =>
    String.fromCharCode(i)
  ).join("");
  const values: Array<[string, Json]> = [
    ["plain text", "x".repeat(70_000)],
    ["long characters", "🧱".repeat(20_000)],
    ["long characters after one", "a" + "🧱".repeat(20_000)],
    ["three bytes each", "界".repeat(30_000)],
    ["escapes", '\\"\u0000\u001f'.repeat(9_000)],
    [
      "every kind of character",
      (every + "\u2028\u2029\ufeff\uffff😀").repeat(40),
    ],
    [
      "a list",
      Array.from({ length: 4000 }, (_, i) => ({
        i,
        name: `é${i}`,
        half: i / 2,
      })),
    ],
    ...Array.from({ length: 8 }, (_, i): [string, Json] => [
      `a mixture ${i}`,
      Array.from(
        { length: 33_000 + pick(30_000) },
        () => ["a", "é", "界", "🧱", '"', "\\", "\n", " "][pick(1 + pick(8))]
      ).join(""),
    ]),
  ];
  for (const [what, value] of values) {
    const calls = await both(pair, (side) =>
      call(side, "player", fetchValue, stored(value))
    );
    await comparePages(pair, what, calls, pick);
  }

  // The size at which a result no longer fits, in one byte steps. Characters of two bytes shift it.
  const [probe] = await both(pair, (side) =>
    call(side, "player", fetchValue, stored(""))
  );
  const room = 32_768 - Buffer.byteLength(probe.text);
  for (const more of [-2, -1, 0, 1, 2])
    for (const letter of ["x", "é"]) {
      const value = letter.repeat(
        Math.floor((room + more) / Buffer.byteLength(letter))
      );
      const [a, b] = await both(pair, (side) =>
        call(side, "player", fetchValue, stored(value))
      );
      const delivered = [a, b].map(({ envelope }) => "delivery" in envelope);
      if (letter === "x") assert.equal(delivered[0], more > 0);
      same(`${room + more} bytes of ${letter}`, delivered[0], delivered[1]);
    }

  // Long messages are cut after 2,048 characters, even in the middle of one.
  for (const start of ["", "a"]) {
    const message = start + "😀".repeat(20_000);
    const calls = await both(pair, (side) =>
      call(
        side,
        "execute_command",
        { command: "a" },
        only("cmd", { statusMessage: message })
      )
    );
    for (const { envelope } of calls)
      assert.equal((envelope["message"] as string).length, 2048);
    same(
      "a cut message",
      calls[0].envelope["message"],
      calls[1].envelope["message"]
    );
  }

  // Pictures: four fit into a reply, and the rest is kept.
  const box = { min: { x: 0, y: 60, z: 0 }, max: { x: 5, y: 66, z: 5 } };
  const picture = (views: string[]) => ({
    tool: "scan",
    arguments: { action: "inspect", bounds: box, render: { views } },
  });
  for (const steps of [
    [picture(["iso", "top"]), picture(["iso", "top"])],
    [picture(["iso", "top"]), picture(["iso", "top"]), picture(["north"])],
    Array.from({ length: 6 }, () => picture(["iso", "top", "north"])),
    [
      picture(["iso", "top", "north", "west"]),
      picture(["iso"]),
      { tool: "execute_command", arguments: { command: "x".repeat(33_000) } },
    ],
  ]) {
    const [a, b] = await both(pair, (side) =>
      call(side, "sequence", { steps })
    );
    const count = ({ content }: Called) =>
      content.filter((c) => c["type"] === "image").length;
    same("pictures in the reply", count(a), count(b));
    const [left, right] = [a, b].map(({ envelope }) => {
      const {
        uri,
        expiresAt: _,
        ...rest
      } = (envelope["delivery"] ?? {}) as JsonObject;
      return {
        rest,
        link: typeof uri === "string" ? uri.replace(/index$/, "") : undefined,
      };
    });
    same("pictures kept", left!.rest, right!.rest);
    if (!left!.link) continue;
    for (let i = 0; i <= (left!.rest["imagesTotal"] as number); i++) {
      const [x, y] = await Promise.all([
        read(pair.ts, `${left!.link}image-${i}`),
        read(pair.blood, `${right!.link}image-${i}`),
      ]);
      const kind = ({ body }: Reply) =>
        (
          (body["result"] as JsonObject | undefined)?.["contents"] as
            | JsonObject[]
            | undefined
        )?.[0]?.["mimeType"] ?? body["error"];
      same(`picture ${i}`, kind(x), kind(y));
    }
  }
}

/** The room for kept results and for sequences that still run. */
async function room(pair: Pair): Promise<void> {
  const linkOf = ({ envelope }: Called) =>
    (envelope["delivery"] as JsonObject)["uri"] as string;
  const alive = async (links: [string[], string[]]) =>
    both(pair, async (side) => {
      const mine = side === pair.ts ? links[0] : links[1];
      const found = await Promise.all(
        mine.map(async (uri) =>
          "result" in (await read(side, uri)).body ? 1 : 0
        )
      );
      return found.join("");
    });
  const links: [string[], string[]] = [[], []];
  const keep = async (size: number) => {
    const [a, b] = await both(pair, (side) =>
      call(side, "player", fetchValue, stored("x".repeat(size)))
    );
    links[0].push(linkOf(a));
    links[1].push(linkOf(b));
  };
  for (let i = 0; i < 18; i++) await keep(40_000);
  let [a, b] = await alive(links);
  assert.equal(a, "00" + "1".repeat(16));
  same("sixteen results", a, b);
  // The connection ends, and the results stay.
  await both(pair, async (side) => {
    await side.pack.drop();
    await side.pack.settle();
  });
  [a, b] = await alive(links);
  same("sixteen results after a lost connection", a, b);
  for (const size of [
    7_000_000, 7_000_000, 7_000_000, 7_000_000, 5_000_000, 500_000, 7_000_000,
  ]) {
    await keep(size);
    [a, b] = await alive(links);
    same(`${links[0].length} results, the last of ${size} bytes`, a, b);
  }
  assert(a.endsWith("1") && a.slice(18).includes("0"));

  // Three sequences at once hold more than there is room for. Each starts once the last one has all
  // of its results and only waits.
  const steps = [
    ...Array.from({ length: 4 }, () => ({
      tool: "player",
      arguments: fetchValue,
    })),
    { type: "wait", wait_time: 6 },
  ];
  const [x, y] = await both(pair, async (side) => {
    side.pack.world.begin(stored("y".repeat(7_000_000)));
    const running: Array<Promise<Reply>> = [];
    for (let n = 1; n <= 3; n++) {
      side.pack.seen.length = 0;
      running.push(
        ask(side, "tools/call", { name: "sequence", arguments: { steps } })
      );
      while (side.pack.seen.length < 4) await Bun.sleep(10);
      await Bun.sleep(700);
    }
    const done = await Promise.all(running);
    // Afterwards there is room again.
    const last = await ask(side, "tools/call", {
      name: "sequence",
      arguments: { steps: steps.slice(0, 4) },
    });
    return [...done, last].map(({ body }) => {
      const envelope = (body["result"] as JsonObject)[
        "structuredContent"
      ] as JsonObject;
      const {
        uri: _uri,
        expiresAt: _at,
        ...delivery
      } = envelope["delivery"] as JsonObject;
      return {
        success: envelope["success"]!,
        message: (envelope["message"] as string).slice(-120),
        delivery,
      };
    });
  });
  assert.deepEqual(
    x!.map(({ message }) => message.includes("could not be retained")),
    [false, false, true, false]
  );
  same("three large sequences at once", x, y);
}

// --- Addresses ---------------------------------------------------------------

async function addresses(pair: Pair, seed: number): Promise<void> {
  const next = randomFrom(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const of = <T>(list: readonly T[]) => list[pick(list.length)]!;
  const compareUri = async (uri: Json) => {
    const [a, b] = await both(pair, (side) => read(side, uri));
    same(`resources/read ${JSON.stringify(uri)}`, a, b);
  };
  const script: Script = (task) => {
    if (task.type !== "blockQueryOp") return undefined;
    if (task.op === "catalog")
      return {
        data: {
          blocks: [task.prefix ?? "", "é"],
          offset: task.offset!,
          nextOffset: null,
        },
      };
    if (task.op !== "describe") return undefined;
    if (task.blockType === "empty")
      return { statusCode: 0, statusMessage: "nothing" };
    if (task.blockType === "null") return { data: null };
    if (task.blockType === "gone")
      return { statusCode: -1, statusMessage: 'Unknown block "gone"' };
    return { data: { block: task.blockType!, states: { "a:b": [1, 2] } } };
  };
  for (const side of [pair.ts, pair.blood]) side.pack.world.begin(script);
  const long = "a".repeat(128);
  for (const uri of [
    "minecraft://blocks/stone",
    "minecraft://blocks/minecraft:oak_log",
    "minecraft://blocks/gone",
    "minecraft://blocks/null",
    "minecraft://blocks/a/b",
    "minecraft://blocks/A",
    "minecraft://blocks/a:b:c",
    `minecraft://blocks/${long}`,
    `minecraft://blocks/${long}a`,
    "minecraft://blocks/",
    "minecraft://blocks",
    "minecraft://blocks/stone/",
    "minecraft://blocks/stone?x=1",
    "minecraft://blocks/stone#x",
    "minecraft://blocks/a,b",
    "minecraft://blocks/a%2Fb",
    "minecraft://blocks/../blocks/stone",
    "minecraft://blocks/./stone",
    "minecraft://block-catalog/_/0",
    "minecraft://block-catalog/oak/64",
    "minecraft://block-catalog/a:b.c-d_9/9007199254740991",
    "minecraft://block-catalog/oak/9007199254740992",
    "minecraft://block-catalog/oak/01",
    "minecraft://block-catalog/oak/-1",
    "minecraft://block-catalog/Oak/1",
    "minecraft://block-catalog/oak",
    "minecraft://block-catalog/oak/1/2",
    `minecraft://block-catalog/${long}/1`,
    `minecraft://block-catalog/${long}a/1`,
    "minecraft://block-catalog/a%20b/1",
    "minecraft://block-catalog/a b/1",
    "minecraft://operations/x",
    "minecraft://operations/",
    "minecraft://operations",
    "minecraft://operations/x/y",
    "MINECRAFT://operations/x",
    "Minecraft://Operations/x",
    " minecraft://operations/x ",
    "minecraft://operations/x\n",
    "mine\tcraft://operations/x",
    "minecraft:operations/x",
    "minecraft:/operations/x",
    "minecraft:///operations/x",
    "minecraft://user@operations/x",
    "minecraft://operations:80/x",
    "minecraft://operations:99999/x",
    "minecraft://operations:/x",
    "minecraft://:80/x",
    "minecraft://a b/x",
    "minecraft://[::1]/x",
    "minecraft://[/x",
    "minecraft://results/a/b",
    "minecraft://results/a",
    "minecraft://results/a/b/c",
    "minecraft://results//b",
    "minecraft://results/a/index",
    "minecraft://results/é/index",
    "minecraft://results/a/b?c#d",
    "minecraft://results/a/{b}",
    "minecraft://diagnostics/tools/",
    "minecraft://diagnostics/tools?",
    "minecraft://diagnostics/x/../tools2",
    "http://example.com/a",
    "file:///etc/passwd",
    "x",
    "",
    " ",
    ":",
    "1:2",
    "a:",
    "//a/b",
    "é://a",
    "minecraft://",
  ].filter((uri) => uri.trim()))
    await compareUri(uri);
  {
    const uri = "minecraft://blocks/empty";
    const [a, b] = await both(pair, (side) => part(side, uri));
    assert.deepEqual(a, { uri, mimeType: "application/json" });
    same("a block without data", { ...a, text: "null" }, b);
    seen.add("noData");
  }
  // Mostly right ones with something odd in them.
  const PIECES = [
    "minecraft",
    "://",
    "/",
    "//",
    "operations",
    "results",
    "blocks",
    "block-catalog",
    "stone",
    "a",
    "_",
    "0",
    "7",
    ":",
    "?",
    "#",
    ".",
    "..",
    "%2e",
    "%20",
    "%",
    " ",
    "@",
    ",",
    "é",
    "😀",
    '"',
    "<",
    "`",
    "{",
    "}",
    "^",
    "|",
    "\\",
    "'",
    "[",
    "]",
    "A",
    "~",
    "!",
    "$",
    "&",
    "(",
    ")",
    "*",
    "+",
    ";",
    "=",
  ];
  const GOOD = [
    "minecraft://blocks/stone",
    "minecraft://block-catalog/oak/64",
    "minecraft://operations/abc",
    "minecraft://results/abc/index",
  ];
  for (let i = 0; i < 700; i++) {
    let uri = pick(8) ? of(GOOD) : "";
    for (let n = 1 + pick(3); n > 0; n--) {
      // Mostly behind the scheme, where more can be right.
      // By whole characters: Blood's strings cannot hold half of one.
      const letters = Array.from(uri);
      const at = pick(6)
        ? Math.min(letters.length, 12 + pick(Math.max(1, letters.length - 11)))
        : pick(letters.length + 1);
      letters.splice(at, pick(3) ? 0 : pick(6), of(PIECES));
      uri = letters.join("");
    }
    if (uri.trim()) await compareUri(uri);
  }
  for (const uri of [undefined, 5, null, {}] as Json[]) {
    const [a, b] = await both(pair, (side) =>
      ask(side, "resources/read", uri === undefined ? {} : { uri })
    );
    const [left, right] = [a, b].map(({ body }) => body["error"] as JsonObject);
    assert.match(
      left!["message"] as string,
      /^Invalid params for resources\/read: \[/
    );
    assert.match(
      right!["message"] as string,
      /^Invalid params for resources\/read: uri: /
    );
    same("a request without a uri", left!["code"], right!["code"]);
    seen.add("paramWording");
  }
  {
    const wrong = { "Mcp-Name": "minecraft://operations/other" };
    const [a, b] = await both(pair, (side) =>
      ask(side, "resources/read", { uri: "minecraft://operations/x" }, wrong)
    );
    assert.equal(a.status, 400);
    assert.equal(b.status, 200);
    seen.add("headerCheck");
  }
  for (const id of ["", "a b", "é", "x".repeat(64), "x".repeat(65), "A-z_9"]) {
    const name = encodeURIComponent(id) === id ? id : id === "a b" ? id : "%";
    const [a, b] = await both(pair, (side) =>
      ask(side, "tools/list", {}, { "X-MCP-Controller-Id": name })
    );
    same(
      `controller ${JSON.stringify(name)}`,
      [a.status, a.body["error"]],
      [b.status, b.body["error"]]
    );
  }
  // Without a pack.
  await pair.disconnect();
  for (const uri of GOOD) await compareUri(uri);
}

// --- Main --------------------------------------------------------------------

const seed = option("seed", 1);
const WORK: Record<Part, Array<(pair: Pair) => Promise<void>>> = {
  lists: [lists, sequenceSnapshots],
  receipts: [receipts, manyReceipts],
  results: [(pair) => results(pair, seed)],
  addresses: [(pair) => addresses(pair, seed)],
  room: [room],
};

const executable = resolve(
  process.argv.slice(2).find((a) => !a.startsWith("--")) ??
    resolve(import.meta.dir, "../bridge")
);
const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
if (chosen) {
  const name = PARTS.find((p) => p === chosen);
  assert(name, `no part ${chosen}`);
  const { error } = console;
  console.error = () => {}; // The TypeScript bridge logs every connection.
  const pairs: Pair[] = [];
  for (const _ of WORK[name]) pairs.push(await startPair(executable, {}));
  await Promise.all(
    WORK[name].map(async (work, i) => {
      await work(pairs[i]!);
      await pairs[i]!.stop();
    })
  );
  console.error = error;
  for (const [key, { part: where, reason }] of Object.entries(KNOWN)) {
    if (where !== name) continue;
    console.log(`accepted: ${key}: ${reason}`);
    if (seen.has(key as keyof typeof KNOWN)) continue;
    failures++;
    console.log(`MISMATCH the difference ${key} no longer occurs`);
  }
  console.log(
    `${name}, seed ${seed}: ${checks} checks, ${failures} mismatches`
  );
  process.exit(failures ? 1 : 0);
}
const codes = await Promise.all(
  PARTS.map(async (name) => {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        executable,
        `--part=${name}`,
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
