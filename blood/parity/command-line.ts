/**
 * Compares `bridge call` and the other uses of the command line with src/cli.ts, without Minecraft.
 *
 *     blood build -o bridge && bun parity/command-line.ts [path/to/bridge]
 *
 * Both clients ask both bridges, each through a proxy that writes down what they send. What they
 * send, print and return must be equal. Servers that answer badly come last, and then bridges that are
 * told to stop again and again.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bridgeExecutable } from "./harness.js";
import { ADMIN, type Side, startPair } from "./agent-bridges.js";
import { difference } from "./delivery.js";
import { PlayerWorld, randomScene } from "./player-world.js";
import { freePorts } from "./ports.js";
import { type JsonObject, random } from "./two-bridges.js";

const CLI = resolve(import.meta.dir, "../../src/cli.ts");
const executable = bridgeExecutable(
  process.argv.slice(2).find((a) => !a.startsWith("--"))
);

/** The accepted difference. The script fails when it no longer occurs. */
const STACK_TRACES =
  "When there is no result, TypeScript prints the stack of an uncaught error and Blood one sentence. Both must fail with the same status, and name the same error of the bridge.";
let stackTraces = 0;

let failures = 0;
let checks = 0;
const { log } = console;
function fail(text: string): void {
  failures++;
  log(`MISMATCH ${text}`);
}

interface Case {
  args: string[];
  /** On top of the address and the token of the administrator. */
  env?: Record<string, string>;
  /** The endpoint, if it is not the administrator's. */
  path?: string;
  status: number;
  /** What the TypeScript client prints on stdout or stderr. */
  says?: string;
}

const pip = { MCP_PLAYER_TOKEN: "parity-player" };
const PLAYER = "/mcp/player";
const CASES: Case[] = [
  { args: ["call"], status: 0, says: '"tools": [' },
  { args: ["call", ""], status: 0, says: '"tools": [' },
  { args: ["call", "world", '{"action":"get_time"}'], status: 0, says: "Dawn" },
  // A tool that fails is a result.
  {
    args: ["call", "world", '{"action":"x"}'],
    status: 0,
    says: '"isError": true',
  },
  { args: ["call", "world"], status: 0, says: '"isError": true' },
  { args: ["call", "nope"], status: 1, says: "Tool nope not found" },
  { args: ["call", "né 😀", "{}"], status: 1, says: "not found" },
  { args: ["call", "world", "{"], status: 1 },
  { args: ["call", "world", ""], status: 1 },
  { args: ["call", "world", "[1]"], status: 1 },
  { args: ["call", "world", "5"], status: 1 },
  { args: ["call", "world", "null"], status: 1 },
  {
    args: [
      "call",
      "world",
      '{"action":"x","action":"get_time","2":1.50,"1":"\\u00e9"}',
    ],
    status: 0,
  },
  {
    args: ["call", "agent", '{"action":"list"}', "extra"],
    env: { MCP_CONTROLLER_ID: "mine" },
    status: 0,
    says: "agent_fake1_a",
  },
  // The controller ends with the call, so the next call can use the player.
  ...["a", "b"].map((request_id) => ({
    args: [
      "call",
      "agent",
      JSON.stringify({ action: "jump", agent: "Pip", request_id }),
    ],
    status: 0,
    says: "completed",
  })),
  { args: ["call"], path: PLAYER, env: pip, status: 0, says: '"observe"' },
  {
    args: ["call", "status"],
    path: PLAYER,
    env: pip,
    status: 0,
    says: '"Pip"',
  },
  { args: ["call", "status"], path: `${PLAYER}?a=1`, env: pip, status: 0 },
  {
    args: ["call", "observe", '{"quality":"glance"}'],
    path: PLAYER,
    env: pip,
    status: 0,
    says: "image/png",
  },
  // So much that the bridge keeps it and links to it.
  {
    args: ["call", "observe", '{"image":false}'],
    path: PLAYER,
    env: pip,
    status: 0,
    says: '"resource_link"',
  },
  {
    args: ["call", "agent"],
    path: PLAYER,
    env: pip,
    status: 1,
    says: "Tool agent not found",
  },
  {
    args: ["call", "agent", '{"action":"list"}'],
    path: "/mcp/agent",
    env: { MCP_BRIDGE_TOKEN: "parity-team" },
    status: 0,
  },
  { args: ["call"], path: "/nowhere", status: 1 },
  // Settings.
  {
    args: ["call"],
    path: PLAYER,
    status: 1,
    says: "Set MCP_PLAYER_TOKEN in the client environment",
  },
  {
    args: ["call"],
    env: { MCP_BRIDGE_TOKEN: "" },
    status: 1,
    says: "Set MCP_BRIDGE_TOKEN in the client environment",
  },
  { args: ["call"], env: { MCP_BRIDGE_TOKEN: "wrong" }, status: 1 },
  { args: ["call"], env: { MCP_CONTROLLER_ID: "bad id" }, status: 1 },
  { args: ["call"], env: { MCP_URL: "nonsense" }, status: 1 },
  { args: ["call"], env: { MCP_URL: "" }, status: 1 },
  // Other words.
  {
    args: ["frob"],
    status: 2,
    says: 'Unknown command: frob. Use "call" or server flags.\n',
  },
  {
    args: [""],
    status: 2,
    says: 'Unknown command: . Use "call" or server flags.\n',
  },
  {
    args: ["-h"],
    status: 2,
    says: 'Unknown command: -h. Use "call" or server flags.\n',
  },
  { args: ["Call", "world"], status: 2, says: "Unknown command: Call." },
];

interface Sent {
  path: string;
  headers: Record<string, string>;
  body: JsonObject;
}
interface Done {
  status: number;
  out: string;
  err: string;
  sent: Sent[];
}

/** What each HTTP library adds for itself. */
const OWN_HEADERS = [
  "user-agent",
  "accept-encoding",
  "connection",
  "host",
  "content-length",
];

/** Runs a client against `target` and writes down what it asks. */
async function run(
  client: "ts" | "blood",
  c: Case,
  target: (request: Request, body: string) => Promise<Response>
): Promise<Done> {
  const sent: Sent[] = [];
  const proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const body = await request.text();
      const headers = Object.fromEntries(request.headers) as Record<
        string,
        string
      >;
      for (const name of OWN_HEADERS) delete headers[name];
      sent.push({
        path: pathname + search,
        headers,
        body: JSON.parse(body) as JsonObject,
      });
      return target(request, body);
    },
  });
  try {
    const child = Bun.spawn(
      [
        ...(client === "ts" ? [process.execPath, CLI] : [executable]),
        ...c.args,
      ],
      {
        env: {
          PATH: process.env["PATH"]!,
          HOME: process.env["HOME"]!,
          MCP_URL: `http://127.0.0.1:${proxy.port}${c.path ?? "/mcp"}`,
          MCP_BRIDGE_TOKEN: ADMIN.token,
          ...c.env,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        // Longer than any of these calls takes.
        timeout: 20_000,
      }
    );
    const [out, err, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    // The random controller must be the same in every message of a call.
    const controllers = new Set(
      sent.map(({ headers }) => headers["x-mcp-controller-id"])
    );
    assert(controllers.size <= 1, "a call used several controllers");
    if (!c.env?.["MCP_CONTROLLER_ID"])
      for (const { headers } of sent) {
        assert.match(headers["x-mcp-controller-id"]!, /^[0-9a-f-]{36}$/);
        headers["x-mcp-controller-id"] = "RANDOM";
      }
    for (const token of [ADMIN.token, "parity-player", "parity-team", "wrong"])
      // TypeScript shows its own source, which has no token.
      assert(
        !`${out}${client === "blood" ? err : ""}`.includes(token),
        "a token got out"
      );
    return { status, out, err, sent };
  } finally {
    await proxy.stop(true);
  }
}

/** Times and random IDs, which differ between two calls. */
const steady = (text: string) =>
  text
    .replace(/(\\?"(?:timestamp|elapsed_ms|expiresAt)\\?": ?)\d+/g, "$10")
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g,
      "RANDOM"
    );

async function compare(
  name: string,
  c: Case,
  target: (request: Request, body: string) => Promise<Response>
): Promise<void> {
  const label = `${name}: ${JSON.stringify(c.args)} ${JSON.stringify(c.env ?? {})} ${c.path ?? ""}`;
  try {
    const ts = await run("ts", c, target);
    const blood = await run("blood", c, target);
    checks++;
    assert.equal(
      ts.status,
      c.status,
      `TypeScript: ${ts.status} ${ts.err.slice(0, 900)}`
    );
    if (c.says)
      assert(
        `${ts.out}${ts.err}`.includes(c.says),
        `TypeScript says ${ts.out} ${ts.err}`
      );
    assert.equal(blood.status, ts.status, `status: ${blood.err}`);
    const [a, b] = [steady(ts.out), steady(blood.out)];
    assert(a === b, `stdout${difference(a, b)}`);
    assert(
      isDeepStrictEqual(ts.sent, blood.sent),
      `messages${difference(ts.sent, blood.sent)}`
    );
    if (ts.status !== 1) assert.equal(blood.err, ts.err, "stderr");
    else {
      assert.match(blood.err, /^bridge call: [^\n].*\n$/s);
      stackTraces++;
      const theirs = /ProtocolError: .*|Set \w+ in the client environment/.exec(
        ts.err
      )?.[0];
      if (theirs)
        assert(blood.err.includes(theirs), `${blood.err} instead of ${theirs}`);
    }
  } catch (error) {
    fail(`${label}\n${String((error as Error).message).slice(0, 2500)}`);
  }
}

// ── Servers that answer badly ──────────────────────────────────────────────

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const hello = {
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: {} },
  resultType: "complete",
  ttlMs: 0,
  cacheScope: "private",
};
const events = (...messages: unknown[]) =>
  new Response(
    messages
      .map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } }
  );
const done = {
  content: [{ type: "text", text: "hi" }],
  resultType: "complete",
};
type Odd = (body: JsonObject) => Response;
const reply = (body: JsonObject, result: unknown) => ({
  jsonrpc: "2.0",
  id: body["id"],
  result,
});
/** Answers the greeting well, and everything else like this. */
const after =
  (odd: Odd): Odd =>
  (body) =>
    body["method"] === "server/discover" ? json(reply(body, hello)) : odd(body);
const isRelease = (body: JsonObject) =>
  JSON.stringify(body["params"]).includes("release");
const ODD: Array<[string, Odd, number]> = [
  ["streams", after((body) => events(reply(body, done))), 0],
  [
    "a stream with other messages first",
    after((body) =>
      events(
        {
          jsonrpc: "2.0",
          method: "notifications/message",
          params: { level: "info", data: "x" },
        },
        reply(body, done)
      )
    ),
    0,
  ],
  [
    "a failing release",
    after((body) =>
      isRelease(body)
        ? json({
            jsonrpc: "2.0",
            id: body["id"],
            error: { code: -32603, message: "no release" },
          })
        : json(reply(body, done))
    ),
    1,
  ],
  ["a server error", after(() => json({ error: "broken" }, 500)), 1],
  [
    "no JSON",
    after(
      () =>
        new Response("<html>", {
          headers: { "Content-Type": "application/json" },
        })
    ),
    1,
  ],
  ["no greeting", () => json({ error: "Not Found" }, 404), 1],
  [
    "another version",
    (body) =>
      json(reply(body, { ...hello, supportedVersions: ["2027-01-01"] })),
    1,
  ],
  [
    "a greeting that fails",
    (body) =>
      json({
        jsonrpc: "2.0",
        id: body["id"],
        error: { code: -32601, message: "Method not found" },
      }),
    1,
  ],
];

/** Signals that come while a bridge already stops change nothing, up to its last moment. */
async function stopRepeatedly(): Promise<void> {
  const commands = [[process.execPath, CLI], [executable]];
  await Promise.all(
    commands.map(async (command, i) => {
      // The moment that matters is short, so Blood gets many tries.
      for (let n = 0; n < (i ? 60 : 5); n++) {
        const [pack, mcp] = await freePorts(2);
        const bridge = Bun.spawn(
          [...command, `--port=${pack}`, `--mcp-port=${mcp}`],
          {
            env: {
              ...process.env,
              MCP_BRIDGE_TOKEN: ADMIN.token,
              TYPESAFE_API_KEY: "",
            },
            stdout: "ignore",
            stderr: "ignore",
          }
        );
        const url = `http://127.0.0.1:${mcp}/health`;
        while (bridge.exitCode === null && !(await answers(url)))
          await Bun.sleep(5);
        const signal = n % 2 ? "SIGINT" : "SIGTERM";
        while (bridge.exitCode === null && bridge.signalCode === null) {
          bridge.kill(signal);
          await Bun.sleep(1);
        }
        checks++;
        const status = await bridge.exited;
        if (status !== 0)
          fail(`${command.at(-1)} ended with ${status} on many ${signal}`);
      }
    })
  );
}
const answers = (url: string) =>
  fetch(url).then(
    () => true,
    () => false
  );

// ── Running ────────────────────────────────────────────────────────────────

console.log = console.error = () => {};
const pair = await startPair(executable, {
  world: (generation) => {
    const world = new PlayerWorld(generation);
    world.add("agent_fake1_a", "Pip");
    world.scene = randomScene(random(9), 900);
    return world;
  },
});
const toBridge =
  ({ port }: Side) =>
  async (request: Request, body: string) => {
    const { pathname, search } = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set("host", `127.0.0.1:${port}`);
    headers.delete("accept-encoding");
    const answer = await fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
      method: request.method,
      headers,
      body,
    });
    return new Response(await answer.arrayBuffer(), {
      status: answer.status,
      headers: { "Content-Type": answer.headers.get("content-type") ?? "" },
    });
  };
await Promise.all([
  ...[pair.ts, pair.blood].map(async (side) => {
    for (const c of CASES)
      await compare(`${side.name} bridge`, c, toBridge(side));
  }),
  (async () => {
    for (const [name, odd, status] of ODD)
      await compare(
        name,
        { args: ["call", "world"], status },
        async (_, body) => odd(JSON.parse(body) as JsonObject)
      );
    const [port] = await freePorts(1);
    await compare(
      "nobody listens",
      {
        args: ["call"],
        env: { MCP_URL: `http://127.0.0.1:${port}/mcp` },
        status: 1,
      },
      async () => new Response()
    );
  })(),
]);
await pair.stop();
await stopRepeatedly();
console.log = log;
if (stackTraces) log(`known difference (${stackTraces}): ${STACK_TRACES}`);
else fail("the known difference no longer occurs");
log(`${checks} calls compared, ${failures} mismatches`);
process.exit(failures ? 1 : 0);
