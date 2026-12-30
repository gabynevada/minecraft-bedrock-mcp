/**
 * Compares how both bridges treat requests, waiting calls and the queue for the pack, without
 * Minecraft: headers and odd messages, streams, clients that hang up at every stage, turns between
 * controllers, limits, reads that calls share and calls that would go on in another world.
 *
 *     blood build -o bridge && bun parity/transport.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * The parts are independent. Without `--part` they run side by side, in processes of their own.
 * Every accepted difference is in KNOWN with its reason, and one that no longer shows up fails its
 * part.
 */
import assert from "node:assert/strict";
import { connect } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { McpHttpServer } from "../../src/transport/mcp-http.js";
import type { Task } from "../../src/transport/pack-bridge.js";
import { difference } from "./delivery.js";
import { bridgeExecutable, option, runParts } from "./harness.js";
import { onFreePorts } from "./ports.js";
import {
  type Json,
  type JsonObject,
  type Pair,
  random,
  type Reply,
  type Setup,
  type Side,
  startPair,
} from "./two-bridges.js";

const PARTS = [
  "status",
  "requests",
  "streams",
  "hangups",
  "hangups2",
  "turns",
  "limits",
  "worlds",
  "roles",
] as const;
type Part = (typeof PARTS)[number];

const KNOWN: Record<string, { part: Part; reason: string }> = {
  brokenHost: {
    part: "requests",
    reason:
      "Both refuse a Host header with a slash, TypeScript with 403 and the HTTP library of Blood with 400.",
  },
  pipelinedToolCall: {
    part: "hangups",
    reason:
      "Blood answers tools/call through Outcome.Pull (which closes after the reply) so clean client hang-ups still fire on_close; Blood 0.0.28 BodyPlan.Worker keeps half-closed sockets open across peer FIN.",
  },
};
const seen = new Set<string>();

const seed = option("seed", 1);
let failures = 0;
let checks = 0;
/** Compares two values. A mismatch is reported at once and does not stop the part. */
function same(what: string, ts: unknown, blood: unknown): boolean {
  checks++;
  if (isDeepStrictEqual(ts, blood)) return true;
  failures++;
  console.log(`MISMATCH ${what}${difference(ts, blood)}`);
  return false;
}

const both = <T>({ ts, blood }: Pair, work: (side: Side) => Promise<T>) =>
  Promise.all([work(ts), work(blood)]);

// ── Requests ───────────────────────────────────────────────────────────────

const VERSION = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_KEY = "io.modelcontextprotocol/clientCapabilities";
const META: JsonObject = {
  [VERSION_KEY]: VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "parity", version: "1" },
  [CLIENT_KEY]: {},
};

type Headers = Record<string, string | undefined>;
const headersOf = (side: Side, method: string, name?: string): Headers => ({
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  Authorization: `Bearer ${side.token}`,
  "MCP-Protocol-Version": VERSION,
  "Mcp-Method": method,
  ...(name === undefined ? {} : { "Mcp-Name": name }),
});

const message = (
  method: string,
  params: JsonObject = {},
  more: JsonObject = {}
): JsonObject => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params: { ...params, _meta: META },
  ...more,
});

interface Answer {
  status: number;
  type: string | null;
  headers: Record<string, string | null>;
  body: Json;
}

/** The parts of a response that must be equal, without the names of the bridges. */
async function read(response: Response): Promise<Answer> {
  const text = await response.text();
  let body: Json = text;
  try {
    body = JSON.parse(text) as Json;
  } catch {
    // Compared as text.
  }
  const hidden = JSON.stringify(body).replace(
    /"io\.modelcontextprotocol\/serverInfo":\{[^}]*\}/g,
    '"server":0'
  );
  const pick = ["www-authenticate", "allow", "retry-after", "cache-control"];
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    headers: Object.fromEntries(pick.map((h) => [h, response.headers.get(h)])),
    body: JSON.parse(hidden) as Json,
  };
}

async function post(
  side: Side,
  body: string,
  headers: Headers,
  method = "POST",
  path = "/mcp"
): Promise<Answer> {
  const given = Object.entries(headers).filter(([, v]) => v !== undefined);
  return read(
    await fetch(side.url.replace(/\/mcp$/, path), {
      method,
      headers: Object.fromEntries(given) as Record<string, string>,
      signal: AbortSignal.timeout(20_000),
      ...(method === "GET" || method === "HEAD" ? {} : { body }),
    })
  );
}

const base64 = (text: string) =>
  `=?base64?${Buffer.from(text).toString("base64")}?=`;

async function requests(pair: Pair): Promise<void> {
  const cases: Array<{
    what: string;
    body: string;
    headers?: Headers;
    method?: string;
    path?: string;
  }> = [];
  const add = (
    what: string,
    body: Json | string,
    headers?: Headers,
    more: { method?: string; path?: string } = {}
  ) =>
    void cases.push({
      what,
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(headers ? { headers } : {}),
      ...more,
    });
  const list = message("tools/list");
  const call = message("tools/call", {
    name: "world",
    arguments: { action: "get_time" },
  });
  const named = { "Mcp-Method": "tools/call", "Mcp-Name": "world" };
  const plain = { "Mcp-Method": "tools/list" };
  const none = { "Mcp-Method": undefined, "Mcp-Name": undefined };

  // Who may connect.
  for (const [what, headers] of Object.entries<Headers>({
    "no token": { Authorization: undefined },
    "wrong token": { Authorization: "Bearer nope" },
    "token without a scheme": { Authorization: "nope" },
    "basic token": { Authorization: "Basic abc" },
    "strange host": { Host: "example.com" },
    "strange origin": { Origin: "http://example.com" },
    "https origin": { Origin: "https://localhost" },
    "null origin": { Origin: "null" },
    "local origin": { Origin: "http://127.0.0.1" },
    "bad controller": { "X-MCP-Controller-Id": "a b" },
    "long controller": { "X-MCP-Controller-Id": "x".repeat(65) },
    "bad profile": { "X-MCP-Agent-Id": "a/b" },
  })) {
    add(what, call, { ...named, ...headers });
    add(`${what}, bad body`, "{", { ...named, ...headers });
    add(`${what}, GET`, "", { ...plain, ...headers }, { method: "GET" });
    add(`${what}, elsewhere`, call, headers, { path: "/other" });
  }
  for (const method of ["GET", "PUT", "DELETE", "PATCH"])
    add(method, list, plain, { method });
  // The media type.
  for (const type of [
    undefined,
    "text/plain",
    "application/json; charset=utf-8",
    "Application/JSON",
    "application/jsonx",
    " application/json ;x=y",
    "application/json-rpc",
  ])
    add(`type ${type}`, list, { ...plain, "Content-Type": type });
  // Bodies that are no message.
  for (const body of [
    "",
    " ",
    "{",
    "null",
    "1",
    '"a"',
    "true",
    "[]",
    "{}",
    "{} x",
    '{"a":1,}',
    "[1]",
    "[{}]",
    "[null]",
    JSON.stringify([list]),
    JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
    JSON.stringify([{ jsonrpc: "2.0", method: "ping" }, 5]),
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 1, message: "" } }),
    JSON.stringify({ jsonrpc: "2.0", error: { code: 1, message: "a" } }),
  ])
    add(`body ${body.slice(0, 60)}`, body, plain);
  // The members of a message.
  for (const [name, values] of Object.entries<Json[]>({
    jsonrpc: ["1.0", 2, null],
    id: [null, 1.5, "a", "", 'é"\\', -3, 0, 9007199254740991, 1e300, [], {}],
    method: ["", 5, null, "nope", "ping", "tools/lists"],
    params: [null, [], 5, "a", {}],
    extra: [1, null],
  }))
    for (const value of values) {
      add(`${name} ${JSON.stringify(value)}`, { ...list, [name]: value }, none);
      add(
        `${name} ${JSON.stringify(value)}, with headers`,
        { ...call, [name]: value },
        named
      );
    }
  for (const name of ["jsonrpc", "id", "method", "params"]) {
    const { [name]: _gone, ...rest } = list;
    add(`no ${name}`, rest, plain);
    add(`no ${name}, no headers`, rest, {
      ...none,
      "MCP-Protocol-Version": undefined,
    });
  }
  add(
    "the last of two members counts",
    JSON.stringify(list).replace('"id":1', '"id":7,"id":8'),
    plain
  );
  // What a message says about itself.
  const metas: Record<string, Json> = {
    "no meta": undefined as never,
    "null meta": null,
    "list meta": [],
    "empty meta": {},
    "only a version": { [VERSION_KEY]: VERSION },
    "only abilities": { [CLIENT_KEY]: {} },
    "number as version": { ...META, [VERSION_KEY]: 5 },
    "null version": { ...META, [VERSION_KEY]: null },
    "old version": { ...META, [VERSION_KEY]: "2025-11-25" },
    "new version": { ...META, [VERSION_KEY]: "2027-01-01" },
    "strange version": { ...META, [VERSION_KEY]: "zzz" },
    "abilities as text": { ...META, [CLIENT_KEY]: "a" },
    "abilities as a list": { ...META, [CLIENT_KEY]: [] },
    "client as text": { ...META, "io.modelcontextprotocol/clientInfo": "a" },
    "nameless client": { ...META, "io.modelcontextprotocol/clientInfo": {} },
    "client without a version": {
      ...META,
      "io.modelcontextprotocol/clientInfo": { name: "a" },
    },
    "progress token": { ...META, progressToken: 5 },
    "bad progress token": { ...META, progressToken: {} },
    "half a progress token": { ...META, progressToken: 1.5 },
    "bad related task": { ...META, "io.modelcontextprotocol/related-task": {} },
    more: { ...META, other: 1 },
  };
  for (const [what, _meta] of Object.entries(metas))
    for (const method of ["tools/list", "initialize", "nope"])
      for (const version of [undefined, VERSION, "2025-11-25", "2027-01-01"]) {
        const params = _meta === undefined ? {} : { _meta };
        add(
          `${what}, ${method}, header ${version}`,
          { jsonrpc: "2.0", id: 1, method, params },
          { "Mcp-Method": method, "MCP-Protocol-Version": version }
        );
      }
  add(
    "initialize with a version",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    },
    { "Mcp-Method": "initialize", "MCP-Protocol-Version": undefined }
  );
  // Headers that repeat the body.
  for (const method of [undefined, "", "tools/list", " tools/call ", "nope"])
    add(`Mcp-Method ${method}`, call, { ...named, "Mcp-Method": method });
  for (const name of [
    undefined,
    "",
    "world",
    " world ",
    "World",
    "scan",
    base64("world"),
    base64("scan"),
    base64("é"),
    "=?base64??=",
    "=?base64?=",
    "=?base64?d29ybGQ?=",
    "=?base64?****?=",
    "=?base64?/w==?=",
    "=?base64?d29ybGQ=",
  ]) {
    add(`Mcp-Name ${name}`, call, { ...named, "Mcp-Name": name });
    add(`Mcp-Name ${name}, for a list`, list, { ...plain, "Mcp-Name": name });
    add(
      `Mcp-Name ${name}, for a resource`,
      message("resources/read", { uri: "world" }),
      { "Mcp-Method": "resources/read", "Mcp-Name": name }
    );
    add(
      `Mcp-Name ${name}, for a nameless call`,
      message("tools/call", { arguments: {} }),
      { ...named, "Mcp-Name": name }
    );
  }
  for (const [method, field] of [
    ["prompts/get", "name"],
    ["tasks/get", "taskId"],
    ["tasks/cancel", "taskId"],
    ["events/poll", "name"],
  ] as const)
    for (const name of [undefined, "a", "b"])
      add(`${method} ${name}`, message(method, { [field]: "a" }), {
        "Mcp-Method": method,
        "Mcp-Name": name,
      });
  // Messages that want no answer.
  for (const method of ["notifications/cancelled", "notifications/x", "ping"])
    for (const _meta of [undefined, META, { [VERSION_KEY]: 5 }, {}])
      for (const headers of [{ "Mcp-Method": method }, plain, none])
        for (const version of [VERSION, undefined, "2025-11-25", "2027-01-01"])
          add(
            `notice ${method} ${JSON.stringify(_meta)} ${JSON.stringify(headers)} ${version}`,
            {
              jsonrpc: "2.0",
              method,
              ...(_meta ? { params: { _meta } } : {}),
            },
            { ...headers, "MCP-Protocol-Version": version }
          );
  // Parameters of the wrong kind.
  for (const [method, params] of [
    ...[undefined, 5, null, "nope"].flatMap((name) =>
      [undefined, 5, null, [], {}].map((args) => [
        "tools/call",
        { name, arguments: args },
      ])
    ),
    ...["tools/list", "resources/list", "resources/templates/list"].flatMap(
      (list) => [5, null, "a", {}].map((cursor) => [list, { cursor }])
    ),
    ...[undefined, 5, null].map((uri) => ["resources/read", { uri }]),
    ["server/discover", { a: 1 }],
  ] as Array<[string, JsonObject]>)
    add(`${method} ${JSON.stringify(params)}`, message(method, params), {
      "Mcp-Method": method,
      "Mcp-Name": params["name"] as string,
    });
  // Size.
  const pad = (bytes: number) => {
    const text = JSON.stringify(message("nope", { a: "" }));
    return text.replace('"a":""', `"a":"${"x".repeat(bytes - text.length)}"`);
  };
  const LIMIT = 4 * 1024 * 1024;
  for (const bytes of [LIMIT, LIMIT + 1, LIMIT + 100_000])
    add(`${bytes} bytes`, pad(bytes), { "Mcp-Method": "nope" });

  for (const c of cases) {
    const [a, b] = await both(pair, async (side) => {
      const headers = Object.fromEntries(
        Object.entries({
          ...headersOf(side, "tools/list"),
          ...c.headers,
        }).filter(([, v]) => typeof v === "string")
      );
      try {
        const got = await post(side, c.body, headers, c.method, c.path);
        // tools.ts compares the list.
        const { result } = (got.body ?? {}) as { result?: JsonObject };
        for (const key of ["tools", "resources"])
          if (result?.[key]) result[key] = [];
        const text = JSON.stringify(got);
        return JSON.parse(text.replace(/("timestamp\\*":)\d+/g, "$10")) as Json;
      } catch (error) {
        return String(error);
      }
    });
    same(c.what, a, b);
  }
  await profiles(pair);
}

/** A controller keeps its profile for as long as it is active. */
async function profiles(pair: Pair): Promise<void> {
  const ask = (side: Side, controller: string, profile?: string) =>
    post(side, JSON.stringify(message("nope")), {
      ...headersOf(side, "nope"),
      "X-MCP-Controller-Id": controller,
      "X-MCP-Agent-Id": profile,
    });
  for (const [controller, profile] of [
    ["one", undefined],
    ["one", "default"],
    ["one", "other"],
    ["two", "other"],
    ["two", undefined],
    ["one", undefined],
  ] as const) {
    const [a, b] = await both(pair, (side) => ask(side, controller, profile));
    same(`profile ${controller} ${profile}`, a, b);
  }
}

// ── Streams ────────────────────────────────────────────────────────────────

const KEEP_ALIVE = 300;

interface Stream {
  status: number;
  type: string | null;
  text: () => string;
  ended: () => boolean;
  close: () => void;
}

async function listen(side: Side, params: JsonObject): Promise<Stream> {
  const gone = new AbortController();
  const method = "subscriptions/listen";
  const response = await fetch(side.url, {
    method: "POST",
    headers: headersOf(side, method) as Record<string, string>,
    body: JSON.stringify(message(method, params, { id: "s-1" })),
    signal: gone.signal,
  });
  let text = "";
  let ended = false;
  void (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const part of response.body!)
        text += decoder.decode(part as Uint8Array, { stream: true });
      ended = true;
    } catch {
      // Closed by this script.
    }
  })();
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    text: () =>
      text.replace(
        /"io\.modelcontextprotocol\/serverInfo":\{[^}]*\}/g,
        '"server":0'
      ),
    ended: () => ended,
    close: () => gone.abort(),
  };
}

const events = (text: string) => text.replaceAll(": keepalive\n\n", "");

async function streams(pair: Pair): Promise<void> {
  const all: JsonObject = {
    toolsListChanged: true,
    promptsListChanged: true,
    resourcesListChanged: true,
    resourceSubscriptions: ["minecraft://blocks/stone"],
  };
  const filters: Json[] = [
    all,
    { toolsListChanged: true },
    { resourcesListChanged: true, toolsListChanged: false },
    { promptsListChanged: true },
    { resourceSubscriptions: ["a"] },
    { other: 1 },
    { toolsListChanged: 1 },
    { promptsListChanged: null },
    { resourceSubscriptions: "a" },
    { resourceSubscriptions: [1] },
    {},
    [],
    null,
    "a",
  ];
  await Promise.all(
    [undefined, ...filters].map(async (notifications) => {
      const params = notifications === undefined ? {} : { notifications };
      const found = await both(pair, async (side) => {
        const stream = await listen(side, params);
        await Bun.sleep(1100);
        const beats = stream.text().split(": keepalive\n\n").length - 1;
        const result = {
          status: stream.status,
          type: stream.type,
          ended: stream.ended(),
          text:
            stream.type === "text/event-stream"
              ? events(stream.text())
              : (JSON.parse(stream.text()) as Json),
        };
        stream.close();
        return { result, beats };
      });
      const what = `stream ${JSON.stringify(notifications)}`;
      same(what, found[0].result, found[1].result);
      const [a, b] = found.map((f) => f.beats);
      checks++;
      if (Math.abs(a! - b!) > 1 || (a === 0) !== (b === 0)) {
        failures++;
        console.log(`MISMATCH ${what}: ${a} and ${b} signs of life`);
      }
    })
  );
  // A bridge that stops says goodbye.
  const last = await both(pair, (side) => listen(side, { notifications: all }));
  await Bun.sleep(100);
  await pair.stop();
  await Bun.sleep(100);
  const [a, b] = last.map((s) => [s.ended(), events(s.text())]);
  same("the end of a stream", a, b);
}

// ── Calls ──────────────────────────────────────────────────────────────────

interface Call {
  tool: string;
  args: JsonObject;
  /** How long it has effects after its result, in milliseconds. */
  echo?: number;
}

const VOLATILE = new Set([
  "timestamp",
  "startedAt",
  "completedAt",
  "server_time",
  "durationMs",
  "expires_at",
  "expiresAt",
  "elapsed_ms",
  "createdAt",
  "connectedAt",
]);

/** Hides what is random or a time. */
function calm(value: Json, side: Side): Json {
  const port = new URL(side.packUrl).port;
  const text = JSON.stringify(value, (key, v: Json) =>
    VOLATILE.has(key) && v !== null ? 0 : v
  )
    .replace(/minecraft:\/\/operations\/[\w-]+/g, "RECEIPT")
    .replace(/minecraft:\/\/results\/[\w-]+/g, "RESULT")
    .replace(/mcp(?:ld|rd)_[a-z0-9]+_[a-z0-9]+/g, "AREA")
    .replace(/\d{13}_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "JOB")
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-\d+)?/g, "UUID")
    .replace(/Captured [\d.:TZ-]+ to [\d.:TZ-]+\./g, "Captured NOW.")
    .replaceAll(`port ${port}.`, "port PACK.");
  return JSON.parse(text) as Json;
}

/** Calls a tool. Resolves with "hung up" when `signal` ends the request. */
async function callTool(
  side: Side,
  c: Call,
  signal?: AbortSignal,
  controller = "default"
): Promise<Json> {
  try {
    const answer = await post2(side, c, controller, signal);
    const { result, error } = answer.body as JsonObject;
    if (error) return { status: answer.status, error };
    const { structuredContent, content } = result as {
      structuredContent?: JsonObject;
      content: Array<{ type: string; text?: string }>;
    };
    // Every call of this script is a valid one.
    assert(structuredContent, `${c.tool}: ${content[0]!.text!.slice(0, 300)}`);
    return calm(
      {
        ...structuredContent,
        pictures: content.filter(({ type }) => type === "image").length,
      },
      side
    );
  } catch (error) {
    if (signal?.aborted) return "hung up";
    throw error;
  }
}

async function post2(
  side: Side,
  c: Call,
  controller: string,
  signal?: AbortSignal
): Promise<{ status: number; body: Json }> {
  const response = await fetch(side.url, {
    method: "POST",
    headers: {
      ...(headersOf(side, "tools/call", c.tool) as Record<string, string>),
      "X-MCP-Controller-Id": controller,
    },
    body: JSON.stringify(
      message("tools/call", { name: c.tool, arguments: c.args })
    ),
    ...(signal ? { signal } : {}),
  });
  return { status: response.status, body: (await response.json()) as Json };
}

/** A task without its ID. */
function plainTask(task: Task, side: Side): Json {
  const {
    id: _id,
    hash: _hash,
    ...rest
  } = structuredClone(task) as unknown as {
    id: string;
    hash?: string;
  };
  return calm(rest as JsonObject, side);
}

async function receipt(side: Side, id: string): Promise<Json> {
  const uri = `minecraft://operations/${id}`;
  const response = await fetch(side.url, {
    method: "POST",
    headers: headersOf(side, "resources/read", uri) as Record<string, string>,
    body: JSON.stringify(message("resources/read", { uri })),
  });
  const { result, error } = (await response.json()) as {
    result?: { contents: Array<{ text: string }> };
    error?: Json;
  };
  if (!result) return { error: error !== undefined };
  const { outcome } = JSON.parse(result.contents[0]!.text) as JsonObject;
  return outcome!;
}

async function statusOf(side: Side): Promise<Record<string, number>> {
  return (await (await fetch(`${side.packUrl}/api/status`)).json()) as Record<
    string,
    number
  >;
}

/** Waits until nothing is queued or owed. */
async function idle(side: Side): Promise<void> {
  for (let quiet = 0, i = 0; quiet < 3; i++) {
    const s = await statusOf(side);
    quiet = s["pendingCount"] || s["queueDepth"] ? 0 : quiet + 1;
    assert(i < 3000, `${side.name} still waits: ${JSON.stringify(s)}`);
    await Bun.sleep(4);
  }
}

const box = (n: number, at = 0): JsonObject => ({
  min: { x: at, y: 0, z: 0 },
  max: { x: at + n - 1, y: n - 1, z: n - 1 },
});

/** Calls with one task or several, of every kind that waits for something. */
const CALLS: Record<string, Call> = {
  command: { tool: "execute_command", args: { command: "say hi" } },
  time: { tool: "world", args: { action: "get_time" } },
  location: {
    tool: "player",
    args: { action: "get_location", player_name: "Gaby" },
  },
  info: { tool: "player", args: { action: "get_info", player_name: "Gaby" } },
  block: { tool: "block_query", args: { op: "get", x: 1, y: 2, z: 3 } },
  blocks: {
    tool: "block_query",
    args: { op: "get_many", locations: [{ x: 1, y: 2, z: 3 }] },
  },
  structure: { tool: "block_query", args: { op: "read", bounds: box(20) } },
  capture: { tool: "schematic", args: { action: "capture", bounds: box(9) } },
  scan: {
    tool: "scan",
    args: { action: "inspect", bounds: box(24), render: { format: "text" } },
  },
  picture: { tool: "scan", args: { action: "inspect", bounds: box(12) } },
  survey: {
    tool: "scan",
    args: {
      action: "survey",
      bounds: { min: { x: 0, z: 0 }, max: { x: 40, z: 40 } },
    },
  },
  set: {
    tool: "blocks",
    args: { action: "set_block", x: 1, y: 70, z: 3, block_id: "stone" },
  },
  fill: {
    tool: "blocks",
    args: {
      action: "fill_area",
      x: 1,
      y: 70,
      z: 3,
      x2: 4,
      y2: 72,
      z2: 5,
      block_id: "stone",
    },
  },
  sphere: {
    tool: "build_shape",
    args: {
      shape: "sphere",
      params: {
        centerX: 0,
        centerY: 90,
        centerZ: 0,
        radius: 12,
        material: "stone",
      },
    },
  },
  batch: {
    tool: "batch",
    args: { commands: ["setblock 1 70 1 stone", "hold 200", "say b"] },
  },
  loose: { tool: "batch", args: { commands: ["hold 200", "say b"] } },
  spawn: {
    tool: "entities",
    args: {
      op: "spawn",
      entityType: "pig",
      count: 3,
      x: 5,
      y: 70,
      z: 5,
      seed: 3,
    },
  },
  owned: {
    tool: "entities",
    args: {
      op: "spawn",
      entityType: "pig",
      count: 3,
      x: 5,
      y: 70,
      z: 5,
      seed: 3,
      owned: true,
    },
  },
  look: { tool: "look", args: { x: 0, y: 80, z: 0, yaw: 0, quality: "low" } },
  eyes: { tool: "look", args: { player_name: "Gaby", quality: "low" } },
  camera: {
    tool: "camera",
    args: {
      action: "sequence",
      player_name: "Gaby",
      shots: [
        { type: "fade" },
        { type: "wait", wait_time: 0.1 },
        { type: "reset" },
      ],
    },
  },
  move: {
    tool: "camera",
    args: {
      action: "smooth_move",
      players: ["Gaby", "Ann Lee"],
      x: 1,
      y: 2,
      z: 3,
      duration: 0.2,
    },
    echo: 750,
  },
  title: {
    tool: "system",
    args: {
      category: "screen",
      action: "show_title",
      title: "a",
      player_name: "Gaby",
    },
  },
  scores: {
    tool: "system",
    args: { category: "scoreboard", action: "list_objectives" },
  },
  steps: {
    tool: "sequence",
    args: {
      steps: [
        { tool: "execute_command", arguments: { command: "say 1" } },
        { type: "wait", wait_time: 0.05 },
        {
          tool: "execute_command",
          arguments: { command: "say 2" },
          wait_time: 0.05,
        },
        { tool: "execute_command", arguments: { command: "say 3" } },
      ],
    },
  },
  own: {
    tool: "blocks",
    args: {
      action: "sequence",
      steps: [
        { type: "set_block", x: 1, y: 70, z: 3, block_id: "stone" },
        { type: "set_block", x: 2, y: 70, z: 3, block_id: "dirt" },
      ],
    },
  },
  job: { tool: "jobs", args: { action: "capabilities" } },
};

// ── Hanging up ─────────────────────────────────────────────────────────────

/** What a pack saw of a call whose client hung up, and what became of it. */
interface Trace {
  result: Json;
  tasks: Json[];
  fates: Json[];
  world: string[];
}

/**
 * Hangs up, and waits until the bridge must know. It takes requests on the same port in the order in
 * which they come, so it has seen the end of a connection before it answers what is sent afterwards.
 */
async function leave(side: Side, client: AbortController): Promise<void> {
  client.abort();
  await Bun.sleep(5);
  for (let i = 0; i < 3; i++)
    await post(
      side,
      JSON.stringify(message("tools/list", {})),
      headersOf(side, "tools/list")
    );
}

/**
 * Waits until a call has queued its next task or is over. One that thinks or waits by itself does
 * neither, and is left alone after a while.
 */
async function hasGoneOn(
  side: Side,
  isOver: () => boolean,
  most: number
): Promise<void> {
  const until = Date.now() + most;
  while (!isOver() && Date.now() < until) {
    const { pendingCount, queueDepth } = await statusOf(side);
    if (pendingCount || queueDepth) return;
    await Bun.sleep(2);
  }
}

/**
 * Calls a tool and hangs up: when the task `stage` arrives, or with `later` once the pack has answered
 * it and the call has gone on. The pack rests meanwhile, so what the call queues next stays there.
 * Stage -1 means before the pack asks for anything.
 */
async function hangUp(
  side: Side,
  c: Call,
  stage: number,
  later = false
): Promise<Trace> {
  const { pack } = side;
  const client = new AbortController();
  let isOver = false;
  pack.seen.length = 0;
  pack.world.commandLog.length = 0;
  // Cameras are cleared by hand, so that the time of day does not matter.
  pack.world.begin((_task, nth): Reply | undefined => {
    if (nth !== stage) return undefined;
    if (!later) return { before: () => leave(side, client) };
    return {
      after: async () => {
        await hasGoneOn(side, () => isOver, 60);
        await leave(side, client);
      },
    };
  });
  if (stage < 0) await pack.rest();
  const pending = callTool(side, c, client.signal).finally(
    () => (isOver = true)
  );
  if (stage < 0) {
    await hasGoneOn(side, () => isOver, 1000);
    await leave(side, client);
    pack.wake();
  }
  const result = await pending;
  await Bun.sleep(c.echo ?? 60);
  await idle(side);
  await pack.settle();
  const tasks = pack.seen.splice(0).map(({ task }) => task);
  pack.world.begin(undefined);
  pack.world.finishJobs();
  const fates: Json[] = [];
  for (const { id } of tasks) fates.push(await receipt(side, id));
  return {
    result,
    tasks: tasks.map((task) => plainTask(task, side)),
    fates,
    world: pack.world
      .contents()
      .map((line) => calm(line, side) as string)
      // Two bridges may hand over the same commands at slightly different times.
      .filter((line) => !line.startsWith("camera")),
  };
}

async function hangups(pair: Pair, half: number): Promise<void> {
  const names = Object.keys(CALLS).filter((_, i) => i % 2 === half);
  for (const name of names) {
    const c = CALLS[name]!;
    for (let stage = -1; ; stage++) {
      const [a, b] = await both(pair, (side) => hangUp(side, c, stage));
      same(`${name}, hang-up at task ${stage}`, a, b);
      if (stage >= 0 && a.result !== "hung up") break;
      // After the answer, in the time in which most calls think or wait.
      if (stage >= 0 && stage < 6) {
        const [d, e] = await both(pair, (side) => hangUp(side, c, stage, true));
        // Whether the reply was out before that is a matter of speed.
        d.result = e.result = null;
        same(`${name}, hang-up after answer ${stage}`, d, e);
      }
      if (stage > 12) break;
    }
  }
}

/** Speaks HTTP by hand, to leave at any byte. */
async function rawRequest(
  side: Side,
  text: string,
  until: (got: string) => boolean,
  endAfter?: number
): Promise<string> {
  const { hostname, port } = new URL(side.url);
  return new Promise((done, fail) => {
    const socket = connect(Number(port), hostname);
    let got = "";
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.on("connect", () => {
      socket.write(text);
      if (endAfter !== undefined) setTimeout(() => socket.destroy(), endAfter);
    });
    socket.on("data", (part) => {
      got += part.toString();
      if (until(got)) socket.destroy();
    });
    socket.on("error", fail);
    socket.on("close", () => {
      clearTimeout(timer);
      done(got);
    });
  });
}

function rawPost(side: Side, body: string, more = ""): string {
  const headers = headersOf(side, "tools/call", "execute_command");
  const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
  return `POST /mcp HTTP/1.1\r\nHost: ${new URL(side.url).host}\r\n${lines.join("\r\n")}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${more}\r\n${body}`;
}

/** Clients that leave before their request is complete, or that send several at once. */
async function rawClients(pair: Pair): Promise<void> {
  const body = (command: string) =>
    JSON.stringify(
      message("tools/call", { name: "execute_command", arguments: { command } })
    );
  const run = async (side: Side) => {
    side.pack.seen.length = 0;
    const whole = rawPost(side, body("say whole"));
    for (const share of [0.1, 0.5, 0.95])
      await rawRequest(
        side,
        whole.slice(0, Math.floor(whole.length * share)),
        () => false,
        20
      );
    await Bun.sleep(50);
    await idle(side);
    const before = side.pack.seen.length;
    // Two requests in one packet are answered in order.
    const two = await rawRequest(
      side,
      rawPost(side, body("say one")) + rawPost(side, body("say two")),
      (got) => got.split("HTTP/1.1 200").length === 3 && /say two/.test(got)
    );
    await idle(side);
    return {
      before,
      replies: two.split("HTTP/1.1 200").length - 1,
      tasks: side.pack.seen.splice(0).map(({ task }) => plainTask(task, side)),
    };
  };
  const [a, b] = await both(pair, run);
  same("requests by hand: truncated", a.before, b.before);
  if (
    a.replies === 2 &&
    b.replies === 1 &&
    isDeepStrictEqual(b.tasks, a.tasks.slice(0, 1))
  ) {
    checks++;
    seen.add("pipelinedToolCall");
  } else same("requests by hand", a, b);
}

/** Many clients that hang up at once must not leave anything behind. */
async function crowd(pair: Pair): Promise<void> {
  const next = random(seed * 7919);
  const plan = Array.from({ length: 160 }, () => ({
    name: Object.keys(CALLS)[Math.floor(next() * Object.keys(CALLS).length)]!,
    after: Math.floor(next() * 120),
  }));
  const [a, b] = await both(pair, async (side) => {
    const results = await Promise.all(
      plan.map(async ({ name, after }, i) => {
        const client = new AbortController();
        setTimeout(() => client.abort(), after);
        await Bun.sleep(i % 20);
        return callTool(side, CALLS[name]!, client.signal, `c${i % 8}`).catch(
          () => "hung up"
        );
      })
    );
    await Bun.sleep(300);
    await idle(side);
    // Everything still works.
    const after = await callTool(side, CALLS["command"]!);
    const left = side.pack.world
      .contents()
      .filter((line) => /tickingarea (?:add|remove)/.test(line));
    const areas = new Set<string>();
    for (const line of left) {
      const name = /mcp\w+$/.exec(line)![0];
      if (line.includes("tickingarea add")) areas.add(name);
      else areas.delete(name);
    }
    return { calls: results.length, after, areas: areas.size };
  });
  same(`${plan.length} clients that hang up`, a, b);
}

// ── Turns ──────────────────────────────────────────────────────────────────

/** Asks for tasks and answers them only when told to. */
class Hand {
  readonly batches: Json[] = [];
  private held: Task[][] = [];
  private accepted = "";
  constructor(readonly side: Side) {}

  private get token(): string {
    return (this.side.pack as unknown as { token: string }).token;
  }
  private get generation(): string {
    return "parity-world";
  }

  private take(
    reply: { tasks?: Task[]; dispatch?: { dispatchId: string; tasks: Task[] } },
    how: string
  ): void {
    let tasks = reply.tasks ?? [];
    let kind = how;
    if (reply.dispatch && reply.dispatch.dispatchId !== this.accepted) {
      this.accepted = reply.dispatch.dispatchId;
      tasks = reply.dispatch.tasks;
      kind += ", offered";
    }
    this.batches.push([kind, ...tasks.map((t) => plainTask(t, this.side))]);
    if (tasks.length) this.held.push(tasks);
  }

  async poll(): Promise<number> {
    const from = performance.now();
    const response = await fetch(`${this.side.packUrl}/api/poll`, {
      headers: { "X-MCP-Poll": this.token, "X-MCP-Dispatch": this.accepted },
    });
    const before = this.held.length;
    this.take((await response.json()) as { tasks: Task[] }, "poll");
    this.note(from);
    return this.held.length - before;
  }

  /** Answers the oldest batch, and may ask for more with it. With `fails`, its first task has failed. */
  async answer(more: boolean, fails = false): Promise<boolean> {
    const tasks = this.held.shift();
    if (!tasks) return false;
    // One at a time: when several calls can go on at once, the order of their next tasks is open.
    for (const [i, task] of tasks.slice(0, -1).entries()) {
      const from = performance.now();
      await this.send([task], false, fails && i === 0);
      await this.still(from);
    }
    const from = performance.now();
    await this.send(tasks.slice(-1), more, fails && tasks.length === 1);
    if (more) this.note(from);
    return true;
  }

  private async send(
    tasks: Task[],
    more: boolean,
    fails: boolean
  ): Promise<void> {
    const { world } = this.side.pack;
    const results = tasks.map((task) =>
      fails
        ? { id: task.id, statusCode: 1, statusMessage: "Out of order" }
        : world.executeTask(task)
    );
    const response = await fetch(`${this.side.packUrl}/api/results`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token}`,
        "X-MCP-Dispatch": this.accepted,
        ...(more ? { "X-MCP-Next": this.token } : {}),
      },
      body: JSON.stringify({ generation: this.generation, results }),
    });
    const reply = (await response.json()) as { dispatch?: never };
    if (more) this.take(reply, "answer");
  }

  async report(ticks: number[]): Promise<void> {
    await fetch(`${this.side.packUrl}/api/metrics`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({
        generation: this.generation,
        tickIntervalsMs: ticks,
      }),
    });
  }

  /** When tasks that still wait were queued: from when at the earliest, and until when. */
  private waiting: Array<[number, number]> = [];
  /** For each request for tasks, which of those had waited long, if that is certain. */
  readonly aged: string[] = [];

  /** Notes whether the waiting tasks were old when the pack asked. */
  private note(from: number): void {
    const to = performance.now();
    this.aged.push(
      this.waiting
        .map(([began, stood]) =>
          from - stood >= AGED_MS ? "1" : to - began < AGED_MS ? "0" : "?"
        )
        .join("")
    );
  }

  /** Waits until the calls have queued what they can, if something let them go on at `began`. */
  async still(began?: number): Promise<void> {
    let last = "";
    for (let quiet = 0; quiet < 3;) {
      const s = await statusOf(this.side);
      const now = `${s["queueDepth"]} ${s["pendingCount"]}`;
      quiet = now === last ? quiet + 1 : 0;
      last = now;
      await Bun.sleep(3);
    }
    if (began !== undefined) this.waiting.push([began, performance.now()]);
    if (last.startsWith("0 ")) this.waiting = [];
  }

  async drain(): Promise<void> {
    for (let empty = 0; empty < 2;) {
      for (let from = performance.now(); await this.answer(false);) {
        await this.still(from);
        from = performance.now();
      }
      empty = (await this.poll()) ? 0 : empty + 1;
      await this.still();
    }
  }
}

type Act =
  | { do: "call"; call: Call; controller: string }
  | { do: "poll" }
  | { do: "answer"; more: boolean; fails?: boolean }
  | { do: "hang up"; index: number }
  | { do: "ticks"; ms: number }
  | { do: "sleep"; ms: number };

/** After this time a waiting read goes before all others: `agePriorityMs`. */
const AGED_MS = 1000;
interface Played {
  batches: Json[];
  results: Json[];
  /** See {@link Hand.aged}. */
  aged: string[];
}

/** Does all acts on one side, each only when the one before has settled. */
async function act(side: Side, acts: Act[]): Promise<Played> {
  side.pack.world.begin(undefined);
  await side.pack.rest();
  const hand = new Hand(side);
  const calls: Array<{ client: AbortController; result: Promise<Json> }> = [];
  for (const act of acts) {
    const began = performance.now();
    switch (act.do) {
      case "call": {
        const client = new AbortController();
        const result = callTool(side, act.call, client.signal, act.controller);
        calls.push({ client, result });
        break;
      }
      case "poll":
        await hand.poll();
        break;
      case "answer":
        await hand.answer(act.more, act.fails);
        break;
      case "hang up": {
        const { client } = calls[act.index % Math.max(1, calls.length)] ?? {};
        if (client) await leave(side, client);
        break;
      }
      case "ticks":
        await hand.report(
          Array.from({ length: 100 }, (_, i) => (i % 4 ? 50 : act.ms))
        );
        break;
      case "sleep":
        await Bun.sleep(act.ms);
        break;
    }
    const goesOn = act.do === "call" || act.do === "answer";
    await hand.still(goesOn ? began : undefined);
  }
  await hand.drain();
  const results = await Promise.all(calls.map(({ result }) => result));
  side.pack.wake();
  await idle(side);
  // Whose turn is next depends on who was served last.
  await callTool(side, at(0), undefined, "last");
  await idle(side);
  return { batches: hand.batches, results, aged: hand.aged };
}

/**
 * Plays the same acts on both sides. Which read is old enough to go first is part of what is compared.
 * On a slow machine a read can be so on one side only, or nobody can tell. Then all of it is played
 * again.
 */
async function play(pair: Pair, what: string, acts: Act[]): Promise<void> {
  let found = await both(pair, (side) => act(side, acts));
  for (let tries = 1; tries < 8; tries++) {
    const [a, b] = found;
    if (isDeepStrictEqual(a.aged, b.aged) && !a.aged.join("").includes("?"))
      break;
    replays++;
    found = await both(pair, (side) => act(side, acts));
  }
  const [a, b] = found;
  if (same(`${what}: batches`, a.batches, b.batches))
    same(`${what}: results`, a.results, b.results);
  else {
    console.log(`  acts: ${acts.map(shortAct).join("; ")}`);
    console.log(`  aged: ${a.aged.join()} and ${b.aged.join()}`);
    const first = a.batches.findIndex(
      (batch, i) => !isDeepStrictEqual(batch, b.batches[i])
    );
    for (const side of [a, b])
      for (const [i, batch] of side.batches.slice(0, first + 2).entries())
        console.log(
          `  ${side === a ? "TS   " : "Blood"} ${i}: ${shortBatch(batch)}`
        );
  }
}
let replays = 0;

function shortAct(act: Act): string {
  if (act.do !== "call") return JSON.stringify(act).replace(/[{}"]|do:/g, "");
  return `${act.controller} ${act.call.tool} ${JSON.stringify(act.call.args)}`;
}

function shortBatch(batch: Json): string {
  const [how, ...tasks] = batch as [string, ...JsonObject[]];
  const names = tasks.map(({ op, cmd, type, from, offset, count, x }) =>
    [op ?? cmd ?? type, (from as JsonObject)?.["x"] ?? x, offset, count]
      .filter((v) => v !== undefined)
      .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
      .join(" ")
  );
  return `${how}: ${names.join(", ")}`;
}

const at = (n: number): Call => ({
  tool: "block_query",
  args: { op: "get", x: n, y: 2, z: 3 },
});
const inspect = (size: number, x = 0): Call => ({
  tool: "scan",
  args: {
    action: "inspect",
    bounds: box(size, x),
    render: { format: "text" },
  },
});
const structure = (size: number, x = 0): Call => ({
  tool: "block_query",
  args: { op: "read", bounds: box(size, x), format: "rle" },
});
const say = (text: string): Call => ({
  tool: "execute_command",
  args: { command: `say ${text}` },
});
const by = (controller: string, ...calls: Call[]): Act[] =>
  calls.map((call) => ({ do: "call", call, controller }));
const poll: Act = { do: "poll" };
const answer: Act = { do: "answer", more: false };
const answerMore: Act = { do: "answer", more: true };
const fail: Act = { do: "answer", more: false, fails: true };

const FIND: Call = {
  tool: "block_query",
  args: {
    op: "find",
    from: { x: 0, y: 0, z: 0 },
    to: { x: 15, y: 15, z: 15 },
    blockType: "stone",
  },
};
const MANY = Array.from({ length: 26 }, (_, i) => at(i));

const WRITTEN: Record<string, Act[]> = {
  "one block": [...by("a", at(1)), poll, answer],
  "a full poll": [...by("a", ...MANY), poll, poll],
  "an answer that asks for more": [...by("a", ...MANY), poll, answerMore],
  "controllers take turns": [
    ...by("a", at(1), at(2), at(3), at(4)),
    ...by("b", at(11), at(12)),
    ...by("c", at(21)),
    ...by("a", ...MANY.slice(5)),
    poll,
    poll,
  ],
  "a scan and small reads": [
    ...by("a", inspect(24), inspect(24, 100)),
    ...by("b", at(1), at(2)),
    poll,
    answer,
    poll,
  ],
  "cheap reads go first": [
    ...by("a", FIND, CALLS["blocks"]!, at(1), CALLS["scores"]!),
    poll,
  ],
  "a command is a barrier": [
    ...by("a", at(1), at(2)),
    ...by("b", say("x")),
    ...by("a", at(3)),
    ...by("c", at(4)),
    poll,
    poll,
    answer,
    poll,
  ],
  "offers stop at other tasks": [
    ...by("a", at(1), at(2), CALLS["time"]!, at(3)),
    poll,
    poll,
  ],
  "an old read goes first": [
    ...by("a", FIND, FIND),
    ...by("b", at(9)),
    { do: "sleep", ms: 1100 },
    ...by("c", at(1), at(2)),
    poll,
    poll,
  ],
  "the largest scan leaves at once": [
    ...by("a", inspect(32)),
    ...by("b", inspect(32, 100)),
    poll,
    answer,
    poll,
  ],
  "a slow game gets less": [
    { do: "ticks", ms: 90 },
    ...by("a", inspect(24)),
    poll,
    answer,
    { do: "ticks", ms: 90 },
    ...by("a", inspect(24, 64)),
    poll,
    answer,
    { do: "ticks", ms: 50 },
    { do: "ticks", ms: 50 },
    ...by("a", inspect(24, 128)),
    poll,
  ],
  "many scans at once": [
    ...by("a", inspect(32), inspect(32, 100), inspect(32, 200)),
    ...by("b", inspect(32, 300), inspect(10), inspect(12, 400)),
    ...by("a", inspect(32, 500), inspect(8, 600)),
    poll,
    answer,
    poll,
    answer,
    poll,
  ],
  "a call leaves the line for reads": [
    ...by("a", structure(20)),
    ...by("b", inspect(24)),
    ...by("a", structure(16, 40)),
    { do: "hang up", index: 0 },
    poll,
    answer,
    poll,
  ],
  "a read fails while others of its call wait": [
    ...by("a", structure(20)),
    ...by("b", structure(20, 40)),
    ...by("a", structure(16, 80)),
    ...by("c", inspect(24)),
    poll,
    fail,
    poll,
    answer,
    poll,
    fail,
  ],
  "equal structures are read once": [
    ...by("a", structure(20), structure(20)),
    ...by("b", structure(20)),
    poll,
    ...by("c", structure(20)),
    answer,
  ],
  "equal structures around a write": [
    ...by("a", structure(9)),
    ...by("b", say("x")),
    ...by("c", structure(9)),
    poll,
  ],
  "the first of two equal reads leaves": [
    ...by("a", structure(20)),
    ...by("b", structure(20)),
    { do: "hang up", index: 0 },
    poll,
    answer,
  ],
  "both of two equal reads leave": [
    ...by("a", structure(20)),
    ...by("b", structure(20)),
    { do: "hang up", index: 0 },
    { do: "hang up", index: 1 },
    ...by("c", structure(20)),
    poll,
    answer,
  ],
  "equal scans are not shared": [
    ...by("a", inspect(20), inspect(20)),
    poll,
    answer,
  ],
  "views take turns with scans": [
    ...by("a", CALLS["eyes"]!),
    ...by("b", inspect(24)),
    poll,
    answer,
    poll,
  ],
  "searches for a biome": [
    ...by("a", {
      tool: "biome",
      args: { op: "locate", biome: "plains", x: 0, z: 0 },
    }),
    ...by("b", { tool: "biome", args: { op: "get", x: 0, y: 64, z: 0 } }),
    poll,
    answer,
    poll,
  ],
};

function randomActs(next: () => number): Act[] {
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const kinds: Array<() => Call> = [
    () => at(Math.floor(next() * 40)),
    () => at(Math.floor(next() * 40)),
    () => inspect(pick([6, 13, 17, 24, 32]), Math.floor(next() * 3) * 50),
    () => structure(pick([7, 16, 20]), Math.floor(next() * 2) * 40),
    () => say(String(Math.floor(next() * 100))),
    () => FIND,
    () => CALLS["time"]!,
    () => CALLS["blocks"]!,
    () => CALLS["scores"]!,
    () => CALLS["survey"]!,
  ];
  return Array.from({ length: 6 + Math.floor(next() * 8) }, (): Act => {
    const dice = next();
    if (dice < 0.55)
      return {
        do: "call",
        call: pick(kinds)(),
        controller: pick(["a", "b", "c"]),
      };
    if (dice < 0.72) return poll;
    if (dice < 0.9)
      return { do: "answer", more: next() < 0.5, fails: next() < 0.2 };
    if (dice < 0.97) return { do: "hang up", index: Math.floor(next() * 12) };
    return { do: "ticks", ms: pick([50, 90]) };
  });
}

async function turns(pair: Pair): Promise<void> {
  for (const [what, acts] of Object.entries(WRITTEN))
    await play(pair, what, acts);
  // Last, because the agent's task still counts ten seconds later.
  await play(pair, "scans leave room for agents", [
    ...by("a", { tool: "agent", args: { action: "list" } }),
    poll,
    answer,
    ...by("b", inspect(32), inspect(24, 100)),
    ...by("c", CALLS["eyes"]!, CALLS["survey"]!),
    poll,
    answer,
    poll,
    answer,
    poll,
  ]);
  if (replays) console.log(`played again: ${replays}`);
}

async function randomTurns(pair: Pair, lane: number): Promise<void> {
  const next = random(seed * 1000 + lane);
  for (let i = 0; i < 12; i++)
    await play(pair, `random turns ${lane}.${i}`, randomActs(next));
}

// ── Limits ─────────────────────────────────────────────────────────────────

/** Tasks that are too large, and too much that waits. */
async function bytes(pair: Pair): Promise<void> {
  const LIMIT = 2 * 1024 * 1024;
  const frame = JSON.stringify({
    type: "cmd",
    id: "0".repeat(36),
    cmd: "",
  }).length;
  const command = (size: number): Call => ({
    tool: "execute_command",
    args: { command: "x".repeat(size - frame) },
  });
  const pair2 = await both(pair, async (side) => {
    const out: Json[] = [];
    const told = async (c: Call) => {
      const result = (await callTool(side, c)) as JsonObject;
      const { success, message: text, code, retryable, outcome } = result;
      if (typeof text !== "string") return result;
      return {
        success: success ?? null,
        text: text.slice(0, 200),
        code: code ?? null,
        retryable: retryable ?? null,
        outcome: outcome ?? null,
      };
    };
    out.push(await told(command(LIMIT)), await told(command(LIMIT + 1)));
    out.push(
      await told({
        tool: "sequence",
        args: {
          steps: [
            { tool: "execute_command", arguments: command(LIMIT + 1).args },
          ],
        },
      })
    );
    await side.pack.rest();
    const waiting: Array<Promise<Json>> = [];
    for (let i = 0; i < 4; i++) {
      waiting.push(told(command(i < 3 ? LIMIT : LIMIT - 100)));
      while ((await statusOf(side))["queueDepth"] !== i + 1) await Bun.sleep(3);
    }
    // 100 bytes are left.
    out.push(await told(command(101)));
    waiting.push(told(command(100)));
    while ((await statusOf(side))["queueDepth"] !== 5) await Bun.sleep(3);
    for (const name of [
      "command",
      "time",
      "location",
      "block",
      "blocks",
      "structure",
      "scan",
      "survey",
      "set",
      "sphere",
      "spawn",
      "loose",
      "eyes",
      "scores",
      "title",
      "job",
      "steps",
    ])
      out.push([name, await told(CALLS[name]!)]);
    side.pack.wake();
    out.push(...(await Promise.all(waiting)));
    out.push(await told(CALLS["command"]!));
    side.pack.seen.length = 0;
    return out;
  });
  for (const [i, a] of pair2[0].entries())
    same(`waiting bytes ${i}`, a, pair2[1][i]);
}

const ROOM = { inFlight: 6, controllers: 3, idle: 700 };

/** How many requests and controllers there may be at once. */
async function room(pair: Pair): Promise<void> {
  const found = await both(pair, async (side) => {
    const out: Json[] = [];
    const ask = async (controller: string) => {
      const answer = await post(side, JSON.stringify(message("nope")), {
        ...headersOf(side, "nope"),
        "X-MCP-Controller-Id": controller,
      });
      return [answer.status, answer.headers["retry-after"]!, answer.body];
    };
    // The harness of the TypeScript bridge has a client of its own, which has to go first.
    await Bun.sleep(ROOM.idle + 150);
    for (const name of ["a", "b", "c", "d", "a"]) out.push(await ask(name));
    await Bun.sleep(ROOM.idle + 150);
    for (const name of ["d", "e", "f", "a"]) out.push(await ask(name));
    await Bun.sleep(ROOM.idle + 150);
    // Calls and streams count for as long as they last.
    await side.pack.rest();
    const clients = Array.from({ length: 4 }, () => new AbortController());
    const calls = clients.map((client, i) =>
      callTool(side, say(`${i}`), client.signal, "a")
    );
    const open = [
      await listen(side, { notifications: { toolsListChanged: true } }),
      await listen(side, { notifications: { toolsListChanged: true } }),
    ];
    await Bun.sleep(60);
    out.push(await ask("a"), await ask("b"));
    clients[0]!.abort();
    await Bun.sleep(60);
    out.push(await ask("a"));
    open[0]!.close();
    await Bun.sleep(60);
    const third = callTool(side, say("late"), undefined, "a");
    await Bun.sleep(60);
    out.push(await ask("a"));
    side.pack.wake();
    out.push(...(await Promise.all([...calls, third])));
    open[1]!.close();
    await Bun.sleep(60);
    out.push(await ask("a"));
    return out;
  });
  for (const [i, a] of found[0].entries()) same(`room ${i}`, a, found[1][i]);
}

// ── Other worlds ───────────────────────────────────────────────────────────

/** What the bridges say on their own when a pack or a player comes. */
async function greetings(pair: Pair): Promise<void> {
  const [a, b] = await both(pair, async (side) => {
    const { pack } = side;
    const tell = (body: JsonObject) =>
      fetch(`${side.packUrl}/api/event`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${(pack as unknown as { token: string }).token}`,
        },
        body: JSON.stringify({ generation: "parity-world", ...body }),
      }).then((r) => r.status);
    const join = { type: "playerJoin", playerName: 'Bo "B"' };
    const statuses = [
      await tell({ ...join, rosterRevision: 5 }),
      await tell({ ...join, rosterRevision: 5 }),
      await tell({ ...join, type: "playerUpdate", rosterRevision: 6 }),
      await tell({ ...join, type: "playerLeave", rosterRevision: 7 }),
      await tell(join),
      await tell({ ...join, generation: "other", rosterRevision: 8 }),
    ];
    await idle(side);
    await pack.settle();
    await pack.drop();
    await Bun.sleep(100);
    await pack.settle();
    return { statuses, said: pack.greetings };
  });
  same("greetings", a, b);
}

/** Drops the connection around each task of each call. The pack is back at once. */
async function worlds(pair: Pair, half: number): Promise<void> {
  const names = Object.keys(CALLS).filter((_, i) => i % 2 === half);
  for (const name of names) {
    const c = CALLS[name]!;
    for (let stage = 0; stage < 6; stage++) {
      let reached = false;
      // Without an answer, or once the call has queued its next task or waits for something else.
      for (const how of [
        { drop: true },
        { dropAfter: 40, pause: 60 },
      ] as Reply[]) {
        const [a, b] = await both(pair, async (side) => {
          const { pack } = side;
          pack.seen.length = 0;
          pack.world.begin((_task, nth) => {
            if (nth !== stage) return undefined;
            reached = true;
            return how;
          });
          const result = await callTool(side, c);
          await Bun.sleep(c.echo ?? 30);
          await idle(side);
          await pack.settle();
          pack.world.begin(undefined);
          const tasks = pack.seen
            .splice(0)
            .map(({ task }) => plainTask(task, side));
          return { result, tasks };
        });
        same(`${name}, ${Object.keys(how)[0]} at task ${stage}`, a, b);
      }
      if (!reached) break;
    }
  }
}

/** The hosts and origins that the operator allows, and what the status says of waiting tasks. */
const ACCESS = {
  MCP_ALLOWED_HOSTS:
    "bridge.example, other.example:9 ,10.1.2.0/24,10.1.3.*,10.1.300.*,,[::1]",
  MCP_ALLOWED_ORIGINS: "https://only.example,null",
};
async function access(pair: Pair): Promise<void> {
  const list = (name: keyof typeof ACCESS) =>
    ACCESS[name]
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  // The harness starts the TypeScript bridge without these settings, so this is its server alone.
  for (const origins of [true, false]) {
    const blood = origins
      ? pair
      : await withEnv({ MCP_ALLOWED_HOSTS: ACCESS.MCP_ALLOWED_HOSTS }, () =>
          startPair(executable, {})
        );
    const bloodPort = Number(new URL(blood.blood.url).port);
    const { own, server } = await onFreePorts(1, async (ports) => {
      const server = new McpHttpServer({
        port: ports[0]!,
        token: "parity-token",
        registerTools: () => {},
        allowedHosts: list("MCP_ALLOWED_HOSTS"),
        ...(origins ? { allowedOrigins: list("MCP_ALLOWED_ORIGINS") } : {}),
      });
      server.start();
      return { own: ports[0]!, server };
    });
    const ask = async (to: number, host: string, origin?: string) => {
      const headers = headersOf(blood.blood, "server/discover");
      const response = await fetch(`http://127.0.0.1:${to}/mcp`, {
        method: "POST",
        headers: {
          ...(headers as Record<string, string>),
          Host: host.replace("PORT", String(to)),
          ...(origin ? { Origin: origin.replace("PORT", String(to)) } : {}),
        },
        body: JSON.stringify(message("server/discover")),
      });
      const text = await response.text();
      return [
        response.status,
        response.status === 200 ? "" : text.replace(String(to), "PORT"),
      ];
    };
    const hosts = [
      "localhost",
      "bridge.example",
      "other.example",
      "10.1.2.0",
      "10.1.2.1",
      "10.1.2.254",
      "10.1.2.255",
      "10.1.3.9",
      "10.1.4.1",
      "10.1.300.1",
      "10.1.2.0/24",
      "10.1.3.*",
      "[::1]",
      "only.example",
      "Bridge.example",
      "x.bridge.example",
      "10.1.2.01",
    ];
    for (const host of hosts)
      for (const end of ["", ":PORT", ":9"]) {
        const given = `${host}${end}`;
        const [a, b] = [await ask(own, given), await ask(bloodPort, given)];
        if (a[0] === 403 && b[0] === 400) {
          assert(host.includes("/"));
          seen.add("brokenHost");
        } else same(`host ${given}`, a, b);
        for (const origin of [`https://${given}`, `http://${given}`, given])
          same(
            `origin ${origin}, ${origins ? "named" : "of the hosts"}`,
            await ask(own, "localhost", origin),
            await ask(bloodPort, "localhost", origin)
          );
      }
    for (const origin of ["null", "https://only.example/"])
      same(
        `origin ${origin}`,
        await ask(own, "localhost", origin),
        await ask(bloodPort, "localhost", origin)
      );
    await server.stop();
    if (!origins) await blood.stop();
  }
  const [a, b] = await both(pair, async (side) => {
    await side.pack.rest();
    const call = callTool(side, CALLS["command"]!);
    await Bun.sleep(100);
    const { queueDepth, pendingCount, pendingBytes, playerCount } =
      await statusOf(side);
    side.pack.wake();
    await call;
    return { queueDepth, pendingCount, pendingBytes, playerCount };
  });
  same("status with a waiting task", a, b);
}

/** Runs `work` with more variables in the environment, for the bridges that it starts. */
async function withEnv<T>(
  more: Record<string, string>,
  work: () => Promise<T>
): Promise<T> {
  Object.assign(process.env, more);
  try {
    return await work();
  } finally {
    for (const name of Object.keys(more)) delete process.env[name];
  }
}

// ── Roles ──────────────────────────────────────────────────────────────────

const ROLES = {
  MCP_AGENT_MODE: "manual",
  MCP_AGENT_CREDENTIALS:
    '{"team":{"token":"parity-team"},"other":{"token":"parity-other"}}',
  MCP_PLAYER_CREDENTIALS: '{"agent_x_1":{"token":"parity-player"}}',
  MCP_MAX_CONTROLLERS: "5",
  MCP_MAX_IN_FLIGHT: "7",
  MCP_CONTROLLER_IDLE_MS: "60000",
};
const ENDPOINTS: Record<string, [string, string | undefined]> = {
  admin: ["", undefined],
  team: ["/agent", "parity-team"],
  other: ["/agent", "parity-other"],
  player: ["/player", "parity-player"],
};

/** Sends a message as somebody. Resolves with the status and the error, or "hung up". */
async function askAs(
  side: Side,
  who: string,
  controller: string,
  body: JsonObject,
  signal?: AbortSignal
): Promise<{ status: number | string; error?: Json; body?: JsonObject }> {
  const [path, token] = ENDPOINTS[who]!;
  const params = (body["params"] ?? {}) as JsonObject;
  try {
    const response = await fetch(`${side.url}${path}`, {
      method: "POST",
      headers: {
        ...(headersOf(
          side,
          body["method"] as string,
          params["name"] as string | undefined
        ) as Record<string, string>),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "X-MCP-Controller-Id": controller,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    const data = (text ? JSON.parse(text) : {}) as JsonObject;
    return {
      status: response.status,
      ...(data["error"] ? { error: data["error"] } : {}),
      body: data,
    };
  } catch (error) {
    if (signal?.aborted) return { status: "hung up" };
    throw error;
  }
}

/** The client of the harness has a controller at the TypeScript bridge, so Blood gets one more. */
const evenOut = ({ blood }: Pair) =>
  askAs(blood, "admin", "harness", message("tools/list"));

/** A call of an administrator that the pack has, and answers only when told to. */
interface Held {
  client: AbortController;
  /** The status of the reply, or "hung up". */
  status: Promise<Json>;
  finish: () => void;
}

/** Keeps a controller busy. Returns the status if the bridge refuses the call. */
async function hold(
  side: Side,
  controller: string,
  command: string
): Promise<Held | { refused: Json }> {
  const { pack } = side;
  const client = new AbortController();
  const had = pack.seen.length;
  let isOver = false;
  let finish = () => {};
  const finished = new Promise<void>((resolve) => (finish = resolve));
  pack.world.begin((task) =>
    task.type === "cmd" && task.cmd === command ? { silent: true } : undefined
  );
  const status = askAs(
    side,
    "admin",
    controller,
    message("tools/call", {
      name: "execute_command",
      arguments: { command },
    }),
    client.signal
  )
    .then(({ status }) => status)
    .finally(() => (isOver = true));
  while (!isOver && pack.seen.length === had) await Bun.sleep(1);
  if (isOver) return { refused: await status };
  const { id } = pack.seen.at(-1)!.task;
  void finished.then(() =>
    pack.report({ id, statusCode: 0, statusMessage: "" })
  );
  return { client, status, finish };
}

/**
 * Controllers of several roles come, stay busy, hang up and send nonsense. None grows idle. The pack
 * answers a call that keeps a controller busy only when the moves say so, and not by the clock.
 */
async function controllers(pair: Pair, lane: number): Promise<void> {
  await evenOut(pair);
  // One more on each side sends the messages of `settle`.
  await both(pair, (side) =>
    askAs(side, "admin", "settler", message("tools/list"))
  );
  const next = random(seed * 31_337 + lane);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  type Move =
    | { do: "ask" | "nonsense" | "unknown"; who: string; name: string }
    | { do: "hold"; name: string }
    | { do: "end" | "leave"; index: number }
    | { do: "end all" };
  const moves = Array.from({ length: 60 }, (): Move => {
    const who = pick(["admin", "team", "other", "player"]);
    const name = pick(["a", "b", "default"]);
    const index = Math.floor(next() * 12);
    const dice = next();
    if (dice < 0.36) return { do: "ask", who, name };
    if (dice < 0.44) return { do: "nonsense", who, name };
    if (dice < 0.5) return { do: "unknown", who, name };
    if (dice < 0.74) return { do: "hold", name };
    if (dice < 0.84) return { do: "end", index };
    if (dice < 0.94) return { do: "leave", index };
    return { do: "end all" };
  });
  const run = async (side: Side) => {
    const seen: Json[] = [];
    const open: Held[] = [];
    // The bridge has noticed the end of a call before it answers these.
    const settle = async () => {
      for (let i = 0; i < 3; i++)
        await askAs(side, "admin", "settler", message("tools/list"));
    };
    const end = async (one: Held | undefined) => {
      if (!one) return;
      open.splice(open.indexOf(one), 1);
      one.finish();
      seen.push(await one.status);
      await settle();
    };
    let held = 0;
    for (const move of moves) {
      if (move.do === "end all") {
        while (open.length) await end(open[0]);
      } else if ("who" in move) {
        const body =
          move.do === "nonsense"
            ? { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
            : message(move.do === "ask" ? "tools/list" : "nope");
        const { status, error } = await askAs(side, move.who, move.name, body);
        seen.push([status, error ?? null]);
      } else if (move.do === "end") {
        await end(open[move.index % Math.max(1, open.length)]);
      } else if (move.do === "leave") {
        const [one] = open.splice(move.index % Math.max(1, open.length), 1);
        if (!one) continue;
        one.client.abort();
        seen.push(await one.status);
        await Bun.sleep(5);
        await settle();
        one.finish();
      } else if (move.do === "hold") {
        const one = await hold(side, move.name, `say hold ${held++}`);
        if ("refused" in one) seen.push(one.refused);
        else open.push(one);
      }
    }
    while (open.length) await end(open[0]);
    side.pack.world.begin(undefined);
    return seen;
  };
  const [a, b] = await both(pair, run);
  if (!same(`controllers ${lane}`, a, b))
    console.log(`  moves: ${JSON.stringify(moves)}`);
}

/** After this time without a request a controller goes, in the comparison below. */
const IDLE_MS = 1500;

/**
 * Notes when controllers were used last, and what that means whenever somebody comes: which of them
 * have been idle for so long that they must go, and which are certain to stay.
 */
class Idle {
  private readonly last = new Map<string, { from: number; to: number }>();
  readonly found: string[] = [];

  /** Something that somebody did from `from` until now. */
  used(name: string, from: number): void {
    this.last.set(name, { from, to: performance.now() });
  }

  /** A request that came between `from` and now. Busy controllers never count as idle. */
  look(from: number, busy: ReadonlySet<string>): void {
    const to = performance.now();
    let all = "";
    for (const [name, at] of this.last) {
      if (busy.has(name)) all += "b";
      else if (from - at.to >= IDLE_MS) {
        all += "1";
        this.last.delete(name);
      } else all += to - at.from < IDLE_MS ? "0" : "?";
    }
    this.found.push(all);
  }
}

/**
 * Controllers go when they were idle for a while, but not while a request is open. On a busy machine
 * one can be idle for too long on one side only, or nobody can tell. Then all of it is played again.
 */
async function expiry(pair: Pair): Promise<void> {
  const run = async (side: Side) => {
    // Everybody from before goes first.
    await Bun.sleep(IDLE_MS + 300);
    const out: Json[] = [];
    const idle = new Idle();
    const busy = new Set<string>();
    const list = async (who: string, name: string) => {
      const from = performance.now();
      const { status } = await askAs(side, who, name, message("tools/list"));
      idle.look(from, busy);
      if (status === 200) idle.used(`${who} ${name}`, from);
      out.push([who, name, status]);
    };
    const keep = async (name: string) => {
      const from = performance.now();
      const one = await hold(side, name, `say ${name} ${out.length}`);
      idle.look(from, busy);
      assert(!("refused" in one), `${side.name} has no room for ${name}`);
      busy.add(`admin ${name}`);
      return {
        end: async (leaves = false) => {
          const from = performance.now();
          if (leaves) one.client.abort();
          else one.finish();
          out.push(await one.status);
          if (leaves) await Bun.sleep(5);
          one.finish();
          busy.delete(`admin ${name}`);
          idle.used(`admin ${name}`, from);
        },
      };
    };
    // Five controllers are all that fit.
    for (const who of ["admin", "team", "other", "player"])
      await list(who, "a");
    const long = await keep("busy");
    await list("team", "b");
    await Bun.sleep(700);
    // Two of them stay in use.
    await list("admin", "a");
    await list("team", "a");
    await Bun.sleep(1100);
    // The two others were idle for long enough, so there is room for two.
    await list("team", "b");
    await list("other", "b");
    await list("other", "c");
    await Bun.sleep(IDLE_MS + 300);
    // Only the busy one is left. It was silent, but never idle.
    const gone = await keep("gone");
    for (const name of ["d", "e", "f", "g"]) await list("team", name);
    await long.end();
    // A client that hangs up frees its request at once, and its controller after a while.
    const left = await keep("busy");
    await Bun.sleep(300);
    await left.end(true);
    await Bun.sleep(700);
    await list("admin", "busy");
    await list("team", "g");
    await Bun.sleep(IDLE_MS + 300);
    for (const name of ["h", "i", "j", "k", "l"]) await list("team", name);
    await gone.end();
    side.pack.world.begin(undefined);
    return { out, found: idle.found };
  };
  let [a, b] = await both(pair, run);
  for (let tries = 1; tries < 8; tries++) {
    if (isDeepStrictEqual(a.found, b.found) && !a.found.join("").includes("?"))
      break;
    [a, b] = await both(pair, run);
  }
  if (!same("idle controllers", a.out, b.out))
    console.log(`  idle: ${a.found.join()} and ${b.found.join()}`);
}

/** What one caller leaves behind, no other role or principal can read. */
async function secrets(pair: Pair): Promise<void> {
  const run = async (side: Side) => {
    const use = async (
      who: string,
      controller: string,
      name: string,
      args: JsonObject
    ) => {
      const { status, error, body } = await askAs(
        side,
        who,
        controller,
        message("tools/call", { name, arguments: args })
      );
      const result = body?.["result"] as JsonObject | undefined;
      return {
        status,
        error: error ?? null,
        result: (result?.["structuredContent"] ?? null) as JsonObject | null,
      };
    };
    const read = async (who: string, controller: string, uri: string) => {
      const { status, error, body } = await askAs(side, who, controller, {
        ...message("resources/read", { uri }),
      });
      const known = !!(body?.["result"] as JsonObject | undefined)?.[
        "contents"
      ];
      return [
        who,
        controller,
        status,
        known,
        JSON.stringify(error ?? null).replaceAll(uri, "URI"),
      ];
    };
    const out: Json[] = [];
    // A result that is too large for its reply, and the receipt of a lost answer.
    const large = await use("admin", "a", "block_query", {
      op: "get_many",
      locations: Array.from({ length: 512 }, (_, i) => ({ x: i, y: 64, z: 0 })),
    });
    const { uri } = large.result!["delivery"] as { uri: string };
    side.pack.world.begin(() => ({ detailUnavailable: true }) as Reply);
    const lost = await use("admin", "a", "world", { action: "get_time" });
    side.pack.world.begin(undefined);
    const receipt = /minecraft:\/\/operations\/[\w-]+/.exec(
      JSON.stringify(lost.result)
    )![0];
    const parts = [uri, uri.replace("/index", "/data-0"), receipt];
    for (const address of parts)
      for (const who of Object.keys(ENDPOINTS)) {
        out.push(await read(who, "a", address));
        if (who === "admin") out.push(await read(who, "b", address));
      }
    // A snapshot belongs to one controller, a checkpoint to everyone with the same rights.
    const scan = await use("admin", "a", "scan", inspect(6).args);
    const snapshot = /"snapshot(?:_id)?":"([^"]+)"/.exec(
      JSON.stringify(scan.result)
    )![1]!;
    const kept = await use("admin", "a", "schematic", {
      action: "checkpoint",
      bounds: box(2),
    });
    const checkpoint = /"checkpoint_id":"([^"]+)"/.exec(
      JSON.stringify(kept.result)
    )![1]!;
    for (const controller of ["a", "b"])
      for (const [name, args] of [
        ["scan", { action: "view", snapshot_id: snapshot }],
        [
          "schematic",
          {
            action: "restore",
            checkpoint_id: checkpoint,
            conflict_policy: "abort",
          },
        ],
      ] as Array<[string, JsonObject]>) {
        const { status, result } = await use("admin", controller, name, args);
        const { success, message: said } = result ?? {};
        const plain =
          typeof said === "string"
            ? said
                .replaceAll(snapshot, "SNAPSHOT")
                .replaceAll(checkpoint, "CHECKPOINT")
                .slice(0, 80)
            : null;
        out.push([controller, name, status, success ?? null, plain]);
      }
    // Tools of another role do not exist.
    for (const who of ["team", "player"])
      for (const name of ["scan", "schematic", "block_query", "minecraft_wiki"])
        out.push(await use(who, "a", name, {}));
    return out;
  };
  const [a, b] = await both(pair, run);
  same("what callers can read of each other", a, b);
}

/** Streams and hang-ups of every role. */
async function roleStreams(pair: Pair): Promise<void> {
  await evenOut(pair);
  const run = async (side: Side) => {
    const out: Json[] = [];
    for (const who of Object.keys(ENDPOINTS)) {
      const listen = message("subscriptions/listen", {
        notifications: { toolsListChanged: true },
      });
      const open = [1, 2, 3].map(() => new AbortController());
      const streams = open.map(({ signal }) =>
        askAs(side, who, "s", listen, signal)
      );
      await Bun.sleep(60);
      // Three streams of seven requests are open.
      const waits = Array.from({ length: 6 }, () =>
        askAs(
          side,
          "admin",
          "w",
          message("tools/call", {
            name: "sequence",
            arguments: { steps: [{ type: "wait", wait_time: 0.25 }] },
          })
        )
      );
      const statuses = (await Promise.all(waits)).map(({ status }) => status);
      for (const client of open) client.abort();
      const ends = (await Promise.all(streams)).map(({ status }) => status);
      await Bun.sleep(40);
      const after = await askAs(side, who, "s", message("tools/list"));
      out.push([
        who,
        statuses.sort((x, y) => Number(x) - Number(y)) as Json[],
        ends,
        after.status,
      ]);
    }
    return out;
  };
  const [a, b] = await both(pair, run);
  same("streams of every role", a, b);
}

// ── What the status page tells ─────────────────────────────────────────────

/** The bytes of the task that greets a pack. */
const GREETING = 125;

/** The numbers of a sample, once they are plausible. How long things took differs. */
function samples(what: string, given: Json): Json {
  const { count, mean, max, p50, p95, p99, recentSamples } =
    given as unknown as Record<string, number>;
  assert(
    p50! <= p95! && p95! <= p99! && p99! <= max! && mean! <= max! + 1e-9,
    `${what}: ${JSON.stringify(given)}`
  );
  assert(mean! >= 0 && max! < 60_000, `${what}: ${JSON.stringify(given)}`);
  return [count!, recentSamples!];
}

/** What `/api/status` says about work so far, with samples as their numbers. */
async function performanceOf(side: Side): Promise<JsonObject> {
  const status = (await statusOf(side)) as unknown as JsonObject;
  const plain = structuredClone(status["performance"]) as JsonObject;
  const tasks = plain["tasks"] as Record<string, JsonObject>;
  // The TypeScript bridge has greeted the pack of its test harness, too.
  const greetings = side.name === "TypeScript" ? 1 : 0;
  const { cmd } = tasks;
  if (cmd) {
    for (const name of ["completed", "workUnits"])
      cmd[name] = (cmd[name] as number) - greetings;
    cmd["inputBytes"] = (cmd["inputBytes"] as number) - greetings * GREETING;
    for (const name of ["queueMs", "roundTripMs"]) {
      const of = cmd[name] as Record<string, number>;
      of["count"]! -= greetings;
      of["recentSamples"]! -= greetings;
    }
  }
  for (const [kind, stats] of Object.entries(tasks)) {
    const [queue, trip] = ["queueMs", "roundTripMs"].map(
      (name) => (stats[name] as Record<string, number>)["max"]!
    );
    assert(queue! <= trip!, `${kind} waited longer than it took`);
    for (const name of ["queueMs", "roundTripMs", "executionMs"])
      stats[name] = samples(`${side.name} ${kind} ${name}`, stats[name]!);
  }
  for (const pool of Object.values(
    plain["readAdmission"] as Record<string, JsonObject>
  ))
    pool["waitMs"] = samples(`${side.name} pool`, pool["waitMs"]!);
  return plain;
}

/**
 * The members in order, too. The bytes of tasks may differ by a few: ticking areas have other names, and
 * some numbers other texts of the same value.
 */
const sameWork = async (pair: Pair, what: string): Promise<void> => {
  const [a, b] = await both(pair, performanceOf);
  const kinds = [a, b].map((of) => of["tasks"] as Record<string, JsonObject>);
  for (const [kind, stats] of Object.entries(kinds[0]!)) {
    const [mine, other] = [stats, kinds[1]![kind] ?? {}].map(
      (of) => of["inputBytes"] as number
    ) as [number, number];
    checks++;
    if (Math.abs(mine - other) > 2 + mine * 0.05) {
      failures++;
      console.log(`MISMATCH ${what}: ${kind} has ${other} bytes, not ${mine}`);
    }
    for (const of of kinds) if (of[kind]) of[kind]["inputBytes"] = 0;
  }
  same(`${what}: counters`, JSON.stringify(a), JSON.stringify(b));
};

async function statusPage(pair: Pair): Promise<void> {
  await sameWork(pair, "a new bridge");
  const report = async (body: JsonObject) =>
    both(pair, async (side) => {
      const pack = side.pack as unknown as { token: string };
      const response = await fetch(`${side.packUrl}/api/metrics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pack.token}`,
        },
        body: JSON.stringify({ generation: side.pack.generation, ...body }),
      });
      return { status: response.status, body: (await response.json()) as Json };
    });
  const ticks = (n: number, ms: number) =>
    Array.from({ length: n }, (_, i) => ms + (i % 7) / 4);
  const work = {
    activeJobs: 1,
    bufferedOperations: 2,
    bufferedBytes: 300,
    yields: 4,
  };
  const reports: JsonObject[] = [
    { tickIntervalsMs: ticks(3, 50) },
    { tickIntervalsMs: ticks(120, 50), work },
    { tickIntervalsMs: ticks(99, 80), work: { ...work, yields: 9 } },
    {
      tickIntervalsMs: ticks(100, 80),
      work: { ...work, compactedReceipts: 5 },
    },
    {
      tickIntervalsMs: ticks(256, 74),
      work: { ...work, expiredReceipts: 0.5 },
    },
    { tickIntervalsMs: ticks(256, 76), work: { ...work, activeJobs: -1 } },
    { tickIntervalsMs: ticks(256, 76), work: { activeJobs: 1 } },
    { tickIntervalsMs: ticks(200, 50), work: { ...work, more: 1 } },
    { tickIntervalsMs: [] },
    { tickIntervalsMs: ticks(257, 50) },
    { tickIntervalsMs: [50, -1] },
    { tickIntervalsMs: [50, "a"] },
    { tickIntervalsMs: [50, null] },
    { tickIntervalsMs: 5 },
    {},
  ];
  for (const [i, body] of reports.entries()) {
    same(`report ${i}`, ...(await report(body)));
    await sameWork(pair, `report ${i}`);
  }
  // Every kind of task, one call after the other.
  for (const [name, c] of Object.entries(CALLS)) {
    const [a, b] = await both(pair, (side) => callTool(side, c));
    same(`${name} for the counters`, a, b);
    await both(pair, idle);
    await sameWork(pair, name);
  }
  // A camera that a call moved is given back by a timer of the bridge.
  await Bun.sleep(1500);
  await both(pair, idle);
  await sameWork(pair, "after a while");
  // Room in use, and tasks that wait, while the pack does nothing.
  const open = await both(pair, async (side) => {
    await side.pack.rest();
    const client = new AbortController();
    const calls = [inspect(24), inspect(8), at(1), say("x")].map((c) =>
      callTool(side, c, client.signal).catch(() => "gone")
    );
    await new Hand(side).still();
    return { client, calls };
  });
  await sameWork(pair, "while the pack rests");
  await both(pair, async (side) => {
    const { client, calls } = open[side === pair.ts ? 0 : 1];
    client.abort();
    await Promise.all(calls);
    await Bun.sleep(150);
  });
  await sameWork(pair, "after the clients hung up");
  await both(pair, async (side) => {
    side.pack.wake();
    await side.pack.settle();
  });
  // The pack goes away with tasks in its hands.
  const [a, b] = await both(pair, async (side) => {
    side.pack.world.begin(() => ({ drop: true }));
    const result = await callTool(side, inspect(24));
    side.pack.world.begin(undefined);
    await side.pack.settle();
    return result;
  });
  same("a lost scan", a, b);
  await sameWork(pair, "after a lost connection");
}

// ── Large pictures ─────────────────────────────────────────────────────────

/** Two large pictures are drawn at once, eight wait, and further ones are refused. */
async function pictures(pair: Pair): Promise<void> {
  const views = ["iso_se", "iso_sw", "iso_ne", "iso_nw"];
  const found = await both(pair, async (side) => {
    // So many different blocks that a picture takes a while.
    const kinds = ["stone", "dirt", "oak_log", "glass", "sand", "oak_stairs"];
    for (let i = 0; i < 32 ** 3; i++)
      if ((i * 7) % 5)
        side.pack.world.setBlockDirect(
          i % 32,
          (i >> 5) % 32,
          i >> 10,
          `minecraft:${kinds[(i * 13) % 6]!}`
        );
    const ask = async (args: JsonObject) =>
      (await callTool(side, { tool: "scan", args })) as JsonObject;
    // With the real name of the snapshot, which other calls of this script replace.
    const seen = await post2(side, inspect(32), "default");
    const snapshot_id = /snapshot_id\\?":\\?"([^"\\]+)/.exec(
      JSON.stringify(seen.body)
    )![1]!;
    const draw = async (cuts: number[], size = views) => {
      const said = await Promise.all(
        cuts.map((cut_y) =>
          ask({
            action: "inspect",
            snapshot_id,
            render: { format: "image", views: size, cut_y },
          })
        )
      );
      return said.map((r) =>
        r["success"] === false ? (r["message"] as string) : "drawn"
      );
    };
    // More than ten are only drawn when one is finished before all calls have come. That says nothing
    // about the limit, so the calls are made again.
    let all: string[] = [];
    for (let tries = 0; tries < 8; tries++) {
      all = await draw(Array.from({ length: 16 }, (_, i) => 16 + i));
      const drawn = all.filter((said) => said === "drawn").length;
      assert(drawn >= 10, `${side.name} drew only ${drawn} pictures`);
      if (drawn === 10) break;
    }
    return {
      // Which calls come first is luck.
      many: all.sort((x, y) => (x < y ? -1 : 1)),
      ten: await draw(Array.from({ length: 10 }, (_, i) => 16 + i)),
      // Calls for one picture share its turn.
      equal: await draw(Array(16).fill(20) as number[]),
      flat: await draw(
        Array.from({ length: 16 }, (_, i) => 16 + i),
        ["top"]
      ),
    };
  });
  const [ts] = found;
  assert.equal(
    ts.many.filter((t) => t === "drawn").length,
    10,
    String(ts.many)
  );
  assert(
    ts.many.at(-1) === "drawn" || ts.many[0]!.includes("Render queue full")
  );
  same("large pictures", ...found);
}

// ── Main ───────────────────────────────────────────────────────────────────

type Work = {
  setup?: Setup;
  env?: Record<string, string>;
  run: (pair: Pair) => Promise<void>;
  ends?: true;
};
const WORK: Record<Part, Work[]> = {
  status: [{ run: statusPage }, { run: pictures }],
  requests: [{ run: requests }, { run: access, env: ACCESS }],
  streams: [{ run: streams, ends: true }],
  hangups: [
    { run: (pair) => hangups(pair, 0) },
    { run: rawClients },
    { run: crowd },
  ],
  hangups2: [{ run: (pair) => hangups(pair, 1) }],
  turns: [
    { run: turns },
    ...[0, 1, 2].map((lane): Work => ({
      run: (pair) => randomTurns(pair, lane),
    })),
  ],
  limits: [
    {
      run: room,
      env: {
        MCP_MAX_IN_FLIGHT: String(ROOM.inFlight),
        MCP_MAX_CONTROLLERS: String(ROOM.controllers),
        MCP_CONTROLLER_IDLE_MS: String(ROOM.idle),
      },
    },
    { run: bytes },
  ],
  worlds: [
    ...[0, 1].map((half): Work => ({
      setup: { away: 12 },
      run: (pair) => worlds(pair, half),
    })),
    { run: greetings },
  ],
  roles: [
    // Room for all requests, so that the moment at which one ends decides nothing.
    ...[0, 1, 2, 3].map((lane): Work => ({
      env: { ...ROLES, MCP_MAX_IN_FLIGHT: "64", MCP_MAX_CONTROLLERS: "6" },
      run: (pair) => controllers(pair, lane),
    })),
    { env: { ...ROLES, MCP_CONTROLLER_IDLE_MS: String(IDLE_MS) }, run: expiry },
    // Every caller of this one has two controllers.
    { env: { ...ROLES, MCP_MAX_CONTROLLERS: "32" }, run: secrets },
    { env: ROLES, run: roleStreams },
  ],
};

const executable = bridgeExecutable(
  process.argv.slice(2).find((a) => !a.startsWith("--"))
);
const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
if (chosen) {
  const name = PARTS.find((p) => p === chosen);
  assert(name, `no part ${chosen}`);
  const { error } = console;
  console.error = () => {}; // The TypeScript bridge logs every connection.
  if (name === "streams")
    process.env["MCP_SSE_KEEP_ALIVE_MS"] = String(KEEP_ALIVE);
  const pairs: Pair[] = [];
  for (const { setup, env } of WORK[name])
    pairs.push(
      await withEnv(env ?? {}, () => startPair(executable, setup ?? {}))
    );
  await Promise.all(
    WORK[name].map(async ({ run, ends }, i) => {
      await run(pairs[i]!);
      if (!ends) await pairs[i]!.stop();
    })
  );
  console.error = error;
  for (const [key, { part, reason }] of Object.entries(KNOWN)) {
    if (part !== name) continue;
    console.log(`accepted: ${key}: ${reason}`);
    if (seen.has(key)) continue;
    failures++;
    console.log(`MISMATCH the difference ${key} no longer occurs`);
  }
  console.log(
    `${name}, seed ${seed}: ${checks} checks, ${failures} mismatches`
  );
  process.exit(failures ? 1 : 0);
}
const clean = await runParts(
  import.meta.path,
  PARTS.map((name) => ({
    name: name,
    args: [executable, `--part=${name}`, `--seed=${seed}`],
  }))
);
process.exit(clean ? 0 : 1);
