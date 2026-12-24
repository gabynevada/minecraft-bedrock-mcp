/**
 * Compares `bridge controller` with src/controller/cli.ts, without Minecraft and without the real
 * decision service.
 *
 *     blood build -o bridge && bun parity/controller.ts [path/to/bridge] [--only=TEXT]
 *
 * Both programs pursue the same goals against the same bridge, once the one of TypeScript and once the
 * one of Blood, with a simulated pack and world (goal-world.ts) and a fake decision service. A proxy
 * writes down what a program sends, and can send it a signal, keep an answer back or break it at any
 * message. The messages, the tasks for the pack, the questions to the service, stdout and the exit
 * status must be equal, and the character must be free afterwards. Needs `blood` in the PATH, because
 * it builds the command with the fake service (controller.blood).
 *
 * Every accepted difference is in KNOWN with its reason. The script fails when one no longer occurs.
 */
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ADMIN,
  as,
  ask,
  type Pair,
  type Side,
  startPair,
  TEAM,
  UUID,
} from "./agent-bridges.js";
import { difference } from "./delivery.js";
import { choose, type Scene, type Service, simple } from "./goal-scenes.js";
import { GoalWorld, item, type Play, point, seen } from "./goal-world.js";
import { withExecutable } from "./harness.js";
import { FakeJev, type Heard, type Question, reply } from "./jev-service.js";
import { servers } from "./ports.js";
import type { JsonObject } from "./two-bridges.js";

const CLI = resolve(import.meta.dir, "../../../src/controller/cli.ts");
const GUARD = resolve(import.meta.dir, "controller-fetch.ts");
const KEY = "parity-key";
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

const KNOWN: Record<string, string> = {
  stackTraces:
    "Without a result, TypeScript prints the stack of an uncaught error and Blood one sentence. Both must fail with the same status.",
  usage:
    "Each program names itself in its usage: `bun run controller` and `bridge controller`.",
};
const seenKnown = new Map<string, number>();
const note = (name: keyof typeof KNOWN) =>
  void seenKnown.set(name as string, (seenKnown.get(name as string) ?? 0) + 1);

let failures = 0;
const totals = { runs: 0, messages: 0, tasks: 0, questions: 0 };
const { log } = console;
function fail(text: string): void {
  failures++;
  log(`MISMATCH ${text}`);
}

// ── Cases ──────────────────────────────────────────────────────────────────

/** What the proxy does with a message, before or instead of asking the bridge. */
interface Trouble {
  /** Signals for the program, one after the other, before anything else. */
  signals?: NodeJS.Signals[];
  /** Asks the bridge only after so many milliseconds. */
  wait?: number;
  /** Never answers, but lets the bridge work. */
  silent?: true;
  /** Closes the connection instead of answering. */
  drop?: true;
  /** Answers this instead: a status, a type and a text. */
  reply?: [number, string, string];
  /** Changes the text of the answer. */
  edit?: (text: string) => string;
}
interface Case {
  name: string;
  goal?: JsonObject | string;
  /** Instead of the name and the goal. */
  args?: string[];
  play?: () => Play;
  service?: () => Service;
  env?: Record<string, string>;
  path?: string;
  /** Happens to the world before the program starts. */
  before?: (side: Side) => unknown;
  /** The nth message of the program, from 0: the greeting, the join, then looks and actions. */
  trouble?: (n: number, body: JsonObject) => Trouble | undefined;
  /** The nth question to the service, from 1, gets no answer until these signals were sent. */
  askSignals?: [number, NodeJS.Signals[]];
  status: number;
  /** A part of what TypeScript prints. */
  says: string;
  /** Takes about a minute, so it has a bridge of its own. */
  long?: true;
}

const follow = { type: "follow", entity_id: "guide" };
const guideAt = (z: number, bearing = 0) =>
  seen("guide", "player", point(0.5, 64, z), { bearing });
/** The guide is so far that the character walks for as long as it may. */
const far = (more: Play = {}): Play => ({
  setup: (s) => void (s.visible = [guideAt(200)]),
  ...more,
});
const near = (more: Play = {}): Play => ({
  setup: (s) => void (s.visible = [guideAt(5.5)]),
  ...more,
});
const nth =
  (n: number, trouble: Trouble) =>
  (at: number): Trouble | undefined =>
    at === n ? trouble : undefined;

/** The scenes of `agent_goal` whose goal needs no settings that this program lacks. */
const played: Case[] = simple
  .filter(({ more }) => {
    const { behavior, limits } = (more ?? {}) as Record<string, JsonObject>;
    return !limits && !behavior?.["threat_response"];
  })
  .map((scene: Scene) => ({
    name: scene.name,
    goal: scene.goal,
    play: scene.play,
    ...(scene.service ? { service: scene.service } : {}),
    says: scene.says,
    status: /REACHED|VERIFIED/.test(scene.says) ? 0 : 1,
  }));

const more: Case[] = [
  {
    name: "takes 64 actions at most",
    goal: follow,
    play: far,
    says: '"reason":"CONTROL_LIMIT","actions":64',
    status: 1,
  },
  {
    name: "ends after a minute",
    goal: follow,
    play: () =>
      far({
        act: (_s, { action }) => (action === "move" ? { ms: 60 } : undefined),
      }),
    // Each question takes a second, so that the time is over before the actions are.
    service: () => (asked) => ({ ...choose()(asked), late: 1050 }) as never,
    says: '"reason":"CONTROL_LIMIT"',
    status: 1,
    long: true,
  },
  {
    name: "the service answers too late three times",
    goal: follow,
    play: near,
    service: () => (asked) => ({ ...choose()(asked), late: 1700 }) as never,
    says: "needs_plan",
    status: 1,
  },
  {
    name: "a view that the bridge keeps as a resource",
    goal: follow,
    play: () =>
      near({
        setup: (s) => {
          s.visible = [guideAt(5.5)];
          s.slots = Array.from({ length: 36 }, (_, i) =>
            item(i, "wheat_seeds", undefined, {
              enchantments: Array.from({ length: 40 }, () => ({
                id: "é😀sharpness",
                level: 1,
              })),
            } as never)
          );
        },
      }),
    says: "GOAL_REACHED",
    status: 0,
  },
  {
    name: "an entity whose name needs care",
    goal: { type: "follow", entity_id: 'g"\\é😀' },
    play: () => ({
      setup: (s) =>
        void (s.visible = [
          seen('g"\\é😀', "player", point(0.5, 64, 5.5), {
            name: 'a"b\\ é😀\u2028',
          }),
        ]),
    }),
    says: "GOAL_REACHED",
    status: 0,
  },
  {
    name: "another world",
    goal: follow,
    play: () =>
      far({
        look: (_s, n, task) =>
          n === 3
            ? { data: { generation: "x", tick: 1, self: {} } }
            : void task,
      }),
    says: "needs_plan",
    status: 1,
  },
  {
    name: "a view of a broken kind",
    goal: follow,
    play: () =>
      far({
        look: (_s, n) => (n === 2 ? { data: { generation: "x" } } : undefined),
      }),
    says: "CONTROLLER_UNAVAILABLE",
    status: 1,
  },
  {
    name: "a view without a player",
    goal: follow,
    play: () =>
      far({ look: (_s, n) => (n === 2 ? { data: null as never } : undefined) }),
    says: "CONTROLLER_UNAVAILABLE",
    status: 1,
  },
];

const wrong = (
  name: string,
  args: string[],
  says: string,
  status = 1
): Case => ({
  name,
  args,
  says,
  status,
});
const goalText = JSON.stringify(follow);
const settings: Case[] = [
  wrong("no arguments", [], "Usage", 2),
  wrong("only a name", ["Ann"], "Usage", 2),
  wrong("one argument too many", ["Ann", goalText, "x"], "Usage", 2),
  ...(
    [
      ["{", "JSON"],
      ["", "JSON"],
      ["[]", "expected object"],
      ["5", "expected object"],
      ["null", "expected object"],
      ["{}", "type"],
      ['{"type":"protect","player":"Gaby"}', "type"],
      ['{"type":"hunt","players":["Gaby"]}', "type"],
      ['{"type":"follow"}', "entity_id"],
      ['{"type":"follow","entity_id":""}', "entity_id"],
      ['{"type":"follow","entity_id":5}', "entity_id"],
      ['{"type":"follow","entity_id":"a","distance":1.9}', "distance"],
      ['{"type":"follow","entity_id":"a","distance":8.1}', "distance"],
      ['{"type":"follow","entity_id":"a","more":1}', "more"],
      ['{"type":"farm"}', "position"],
      ['{"type":"farm","position":{"x":1,"y":2}}', "position"],
      ['{"type":"farm","position":{"x":1,"y":2.5,"z":3}}', "position"],
      ['{"type":"farm","position":{"x":1,"y":2,"z":3,"w":4}}', "position"],
      ['{"type":"retreat","entity_types":[]}', "entity_types"],
      ['{"type":"retreat","entity_types":["Zombie"]}', "entity_types"],
      ['{"type":"retreat","distance":17}', "distance"],
    ] as const
  ).map(([text, says]) => wrong(`goal ${text}`, ["Ann", text], says)),
  {
    name: "no key",
    goal: follow,
    env: { TYPESAFE_API_KEY: "" },
    says: "TYPESAFE_API_KEY_REQUIRED",
    status: 1,
  },
  {
    name: "a model of one's own",
    goal: follow,
    play: near,
    env: { TYPESAFE_MODEL: " jev-x " },
    says: "GOAL_REACHED",
    status: 0,
  },
  {
    name: "no address",
    goal: follow,
    env: { MCP_CONTROLLER_URL: "nonsense" },
    says: "Invalid URL",
    status: 1,
  },
  // Nothing listens there, and the bridge speaks no TLS.
  ...["http://127.0.0.1:9/mcp/agent", "https://127.0.0.1:PORT/mcp/agent"].map(
    (MCP_CONTROLLER_URL): Case => ({
      name: `the address ${MCP_CONTROLLER_URL}`,
      goal: follow,
      env: { MCP_CONTROLLER_URL },
      says: "",
      status: 1,
    })
  ),
  {
    name: "the address of administrators",
    goal: follow,
    path: "/mcp",
    says: "RESTRICTED_ENDPOINT_REQUIRED",
    status: 1,
  },
  {
    name: "the address of a player",
    goal: follow,
    path: "/mcp/player",
    says: "RESTRICTED_ENDPOINT_REQUIRED",
    status: 1,
  },
  {
    name: "an address with a question",
    goal: follow,
    play: near,
    path: "/mcp/agent?a=1",
    says: "GOAL_REACHED",
    status: 0,
  },
  {
    name: "a wrong token",
    goal: follow,
    env: { MCP_AGENT_TOKEN: "wrong" },
    says: "401",
    status: 1,
  },
  {
    name: "no token",
    goal: follow,
    env: { MCP_AGENT_TOKEN: "" },
    says: "401",
    status: 1,
  },
  {
    name: "the token of an administrator",
    goal: follow,
    env: { MCP_AGENT_TOKEN: ADMIN.token },
    says: "401",
    status: 1,
  },
  {
    name: "nobody of this name",
    args: ["Nobody", goalText],
    says: "AGENT_NOT_FOUND",
    status: 1,
  },
  {
    name: "a name in other letters",
    args: ["ANN", goalText],
    play: near,
    says: "GOAL_REACHED",
    status: 0,
  },
  { name: "an empty name", args: ["", goalText], says: "ZodError", status: 1 },
  {
    name: "a name that no character has",
    args: ["A n é😀", goalText],
    says: "ZodError",
    status: 1,
  },
  {
    name: "a character of another team",
    goal: follow,
    before: ({ pack }) => pack.world.add("agent_fake1_a", "Ann", "other"),
    says: "AGENT_ACCESS_DENIED",
    status: 1,
  },
  {
    name: "a character that is away",
    goal: follow,
    before: ({ pack }) =>
      void (pack.world.agents.get("agent_fake1_a")!.lifecycle = "absent"),
    says: "AGENT_RECOVERY_REQUIRED",
    status: 1,
  },
  {
    name: "a character that somebody has",
    goal: follow,
    before: (side) =>
      ask(
        side,
        as(TEAM, "holder"),
        "tools/call",
        '"name":"agent","arguments":{"action":"jump","agent":"Ann"},'
      ),
    says: "CONTROL_IN_USE",
    status: 1,
  },
];

/** The messages: 0 greets, 1 joins, 2 looks, 3 acts, 4 looks again. */
const lost: Case[] = [
  ...[0, 1, 2, 3, 4, 5].flatMap((n): Case[] => {
    const says = [
      "",
      "",
      "CONTROLLER_UNAVAILABLE",
      "RESULT_UNKNOWN",
      "CONTROLLER_UNAVAILABLE",
      "RESULT_UNKNOWN",
    ][n]!;
    return [
      {
        name: `the bridge drops message ${n}`,
        goal: follow,
        play: far,
        trouble: nth(n, { drop: true }),
        says,
        status: 1,
      },
      {
        name: `the bridge goes away at message ${n}`,
        goal: follow,
        play: far,
        trouble: (at) => (at >= n ? { drop: true } : undefined),
        says,
        status: 1,
      },
      {
        name: `the bridge fails at message ${n}`,
        goal: follow,
        play: far,
        trouble: nth(n, {
          reply: [500, "application/json", '{"error":"broken"}'],
        }),
        says,
        status: 1,
      },
      {
        name: `no answer in JSON to message ${n}`,
        goal: follow,
        play: far,
        trouble: nth(n, { reply: [200, "text/html", "<html>"] }),
        says,
        status: 1,
      },
      {
        name: `half an answer to message ${n}`,
        goal: follow,
        play: far,
        trouble: nth(n, { edit: (text) => text.slice(0, text.length / 2) }),
        says,
        status: 1,
      },
    ];
  }),
  {
    name: "the bridge does not answer a look",
    goal: follow,
    play: far,
    trouble: nth(2, { silent: true }),
    says: "CONTROLLER_UNAVAILABLE",
    status: 1,
  },
  {
    name: "the bridge does not answer an action",
    goal: follow,
    play: far,
    trouble: nth(3, { silent: true }),
    says: "RESULT_UNKNOWN",
    status: 1,
  },
  {
    name: "the farewell fails",
    goal: follow,
    play: near,
    trouble: (_n, body) =>
      JSON.stringify(body).includes('"release"') ? { drop: true } : undefined,
    says: "GOAL_REACHED",
    status: 1,
  },
  {
    name: "the farewell gets no answer",
    goal: follow,
    play: near,
    trouble: (_n, body) =>
      JSON.stringify(body).includes('"release"') ? { silent: true } : undefined,
    says: "GOAL_REACHED",
    status: 1,
  },
  {
    name: "the stop fails",
    goal: follow,
    play: near,
    trouble: (_n, body) =>
      JSON.stringify(body).includes('"stop"') ? { drop: true } : undefined,
    says: "GOAL_REACHED",
    status: 0,
  },
  ...(
    [
      [
        "an unknown member",
        (t: string) =>
          t.replace('"structuredContent":{', '"structuredContent":{"odd":1,'),
      ],
      [
        "no success",
        (t: string) =>
          t.replace(
            '"structuredContent":{"success":true,',
            '"structuredContent":{'
          ),
      ],
      [
        "a message that is a number",
        (t: string) =>
          t.replace(
            /("structuredContent":\{"success":true,"message":)"[^"]*"/,
            "$15"
          ),
      ],
      [
        "an error flag",
        (t: string) => t.replace('"isError":false', '"isError":true'),
      ],
      [
        "a result that is gone",
        (t: string) =>
          t.replace(
            '"structuredContent":{',
            '"structuredContent":{"delivery":{"data":"unavailable","imagesReturned":0,"imagesTotal":0},'
          ),
      ],
      [
        "a result kept elsewhere",
        (t: string) =>
          t.replace(
            '"structuredContent":{',
            '"structuredContent":{"delivery":{"data":"resource","imagesReturned":0,"imagesTotal":0,"uri":"minecraft://operations/x/index"},'
          ),
      ],
    ] as Array<[string, (text: string) => string]>
  ).flatMap(([name, edit]) =>
    [2, 3].map((n): Case => ({
      name: `${name} at message ${n}`,
      goal: follow,
      play: far,
      trouble: nth(n, { edit }),
      says: "needs_plan",
      status: 1,
    }))
  ),
  {
    name: "the pack goes away between two looks",
    goal: follow,
    play: () =>
      far({ look: (_s, n) => (n === 3 ? { drop: true } : undefined) }),
    says: "CONTROLLER_UNAVAILABLE",
    status: 1,
  },
  {
    name: "the pack goes away during an action",
    goal: follow,
    play: () =>
      far({
        task: (_s, { input }) =>
          input.action === "move" ? { drop: true } : undefined,
      }),
    says: "RESULT_UNKNOWN",
    status: 1,
  },
  {
    name: "another program takes the character",
    goal: follow,
    play: () =>
      far({
        look: (_s, n, _t, m) => void (n === 3 && (m.owner = "somebody else")),
      }),
    says: "needs_plan",
    status: 1,
  },
];

const signals: Case[] = (["SIGINT", "SIGTERM"] as const).flatMap(
  (signal): Case[] => [
    // The greeting and the join go on. The run then does nothing.
    ...[0, 1].map((n): Case => ({
      name: `${signal} at message ${n}`,
      goal: follow,
      play: far,
      trouble: nth(n, { signals: [signal], wait: 250 }),
      says: '"cancelled","reason":"CANCELLED","actions":0',
      status: 1,
    })),
    {
      name: `${signal} during a look`,
      goal: follow,
      play: far,
      trouble: nth(4, { signals: [signal], wait: 250 }),
      says: '"cancelled"',
      status: 1,
    },
    {
      name: `${signal} during an action`,
      goal: follow,
      play: far,
      trouble: nth(5, { signals: [signal], wait: 250 }),
      says: "RESULT_UNKNOWN",
      status: 1,
    },
    {
      name: `${signal} during a question`,
      goal: follow,
      play: far,
      askSignals: [2, [signal]],
      says: '"cancelled"',
      status: 1,
    },
    {
      name: `${signal} during the stop`,
      goal: follow,
      play: near,
      trouble: (_n, body) =>
        JSON.stringify(body).includes('"stop"')
          ? { signals: [signal], wait: 250 }
          : undefined,
      says: "GOAL_REACHED",
      status: 0,
    },
    {
      name: `${signal} during the farewell`,
      goal: follow,
      play: near,
      trouble: (_n, body) =>
        JSON.stringify(body).includes('"release"')
          ? { signals: [signal], wait: 250 }
          : undefined,
      says: "GOAL_REACHED",
      status: 0,
    },
    {
      name: `${signal} twice`,
      goal: follow,
      play: far,
      trouble: nth(1, { signals: [signal, signal], wait: 250 }),
      says: "",
      status: signal === "SIGINT" ? 130 : 143,
    },
  ]
);
signals.push({
  name: "one signal of each kind",
  goal: follow,
  play: far,
  trouble: nth(1, { signals: ["SIGINT", "SIGTERM"], wait: 250 }),
  says: '"cancelled"',
  status: 1,
});

// ── Running ────────────────────────────────────────────────────────────────

interface Sent {
  path: string;
  headers: Record<string, string>;
  body: JsonObject;
  /** Whether the program hung up before the answer. */
  left?: true;
}
interface Done {
  status: number;
  out: string;
  err: string;
  sent: Sent[];
  tasks: JsonObject[];
  questions: Array<{ headers: string[]; body: JsonObject }>;
  owner: string;
  took: number;
}

const OWN_HEADERS = [
  "user-agent",
  "accept-encoding",
  "connection",
  "host",
  "content-length",
];

/** Random IDs by their first appearance, and times as such. */
function steady<T>(value: T): T {
  const ids = new Map<string, string>();
  const text = JSON.stringify(value)
    .replace(UUID, (id) => {
      if (!ids.has(id)) ids.set(id, `ID${ids.size}`);
      return ids.get(id)!;
    })
    .replace(
      /(\\*"(?:expires|captured_at|server_time|elapsedMs|expiresAt)\\*":)\d+/g,
      "$10"
    );
  return JSON.parse(text) as T;
}

async function run(
  program: "TypeScript" | "Blood",
  driver: string,
  side: Side,
  jev: FakeJev,
  c: Case
): Promise<Done> {
  const world = side.pack.world as GoalWorld;
  await side.pack.settle();
  world.agents.clear();
  world.add("agent_fake1_a", "Ann", "team");
  world.begins("Ann", c.play?.() ?? {});
  await c.before?.(side);
  await side.pack.settle();
  side.pack.seen.length = 0;
  jev.heard.length = 0;
  const service = (c.service ?? (() => choose()))();
  let asked = 0;
  let kill: ((signal: NodeJS.Signals) => void) | undefined;
  const signal = async (list: NodeJS.Signals[]) => {
    for (const one of list) {
      kill!(one);
      // Two signals at once would be one.
      await Bun.sleep(150);
    }
  };
  jev.answer = async ({ body }: Heard) => {
    const { state, questions } = JSON.parse(body) as {
      state: JsonObject;
      questions: Record<string, Question>;
    };
    const n = ++asked;
    if (c.askSignals?.[0] === n) await signal(c.askSignals[1]);
    const answer = service({ n, state, questions });
    if ("late" in answer && answer.late) await Bun.sleep(answer.late);
    return reply(answer, questions) ?? undefined;
  };
  const sent: Sent[] = [];
  const release = new AbortController();
  const proxy = createServer((request, response) => {
    void serve(request, response);
  });
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    let text = "";
    for await (const part of request.setEncoding("utf8"))
      text += part as string;
    const headers = { ...request.headers } as Record<string, string>;
    const forward = new Headers(headers);
    for (const name of OWN_HEADERS) delete headers[name];
    const body = JSON.parse(text) as JsonObject;
    const message: Sent = { path: request.url!, headers, body };
    const n = sent.push(message) - 1;
    const left = new AbortController();
    response.on("close", () => {
      if (response.writableEnded || request.socket.errored) return;
      message.left = true;
      left.abort();
    });
    const t = c.trouble?.(n, body);
    if (t?.signals) await signal(t.signals);
    if (t?.wait) await Bun.sleep(t.wait);
    const finish = (status: number, type: string, said: string) =>
      response.writeHead(status, { "Content-Type": type }).end(said);
    if (t?.drop) {
      response.removeAllListeners("close");
      return void request.socket.destroy();
    }
    if (t?.reply) return finish(...t.reply);
    forward.set("host", `127.0.0.1:${side.port}`);
    forward.delete("accept-encoding");
    const answer = await fetch(`http://127.0.0.1:${side.port}${request.url!}`, {
      method: "POST",
      headers: forward,
      body: text,
      signal: AbortSignal.any([left.signal, release.signal]),
    }).then(
      async (a) => ({ a, said: await a.text() }),
      () => undefined
    );
    // The program is gone, or it stays without an answer.
    if (!answer || t?.silent) return;
    const { a, said } = answer;
    return finish(
      a.status,
      a.headers.get("content-type") ?? "",
      t?.edit ? t.edit(said) : said
    );
  };
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const { port } = proxy.address() as AddressInfo;
  const args = c.args ?? [
    "Ann",
    typeof c.goal === "string" ? c.goal : JSON.stringify(c.goal),
  ];
  const started = Date.now();
  try {
    const child = Bun.spawn(
      [
        ...(program === "TypeScript"
          ? [process.execPath, "--preload", GUARD, CLI]
          : [driver]),
        ...args,
      ],
      {
        env: {
          PATH: process.env["PATH"]!,
          HOME: process.env["HOME"]!,
          MCP_CONTROLLER_URL: `http://127.0.0.1:${port}${c.path ?? "/mcp/agent"}`,
          MCP_AGENT_TOKEN: TEAM.token,
          TYPESAFE_API_KEY: KEY,
          PARITY_JEV_URL: `http://127.0.0.1:${jev.port}/v1/systemone`,
          ...Object.fromEntries(
            Object.entries(c.env ?? {}).map(([key, value]) => [
              key,
              value.replace("PORT", String(port)),
            ])
          ),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 90_000,
      }
    );
    servers.add(child);
    kill = (one) => child.kill(one);
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const code = await child.exited;
    servers.delete(child);
    const took = Date.now() - started;
    release.abort();
    await Bun.sleep(30);
    await side.pack.settle();
    const secret = [KEY, TEAM.token, "SECRET-IN-BODY"].find(
      (s) => out.includes(s) || (program === "Blood" && err.includes(s))
    );
    assert(!secret, `${secret} got out: ${out}${err}`);
    const questions = jev.heard.map(({ headers, body }) => ({
      headers: [headers["authorization"]!, headers["content-type"]!],
      body: JSON.parse(body) as JsonObject,
    }));
    const tasks = side.pack.seen
      .filter(({ task }) => task.type === "agentOp" && task.op !== "lease")
      .map(({ task }) => {
        const { id: _id, ...plain } = task as unknown as JsonObject;
        return { ...plain, text: JSON.stringify(plain["input"]) };
      });
    const status = child.signalCode
      ? 128 + (child.signalCode === "SIGINT" ? 2 : 15)
      : code;
    const { owner } = world.agents.get("agent_fake1_a")!;
    return { status, out, err, sent, tasks, questions, owner, took };
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}

/**
 * Runs both programs and compares them. `twin` is another bridge of the same kind, on which the second
 * program can run at the same time.
 */
async function compare(
  side: Side,
  driver: string,
  jev: FakeJev,
  c: Case,
  twin?: Side
): Promise<void> {
  const label = `${side.name} bridge: ${c.name}`;
  try {
    const first = run("TypeScript", driver, side, jev, c);
    if (!twin) await first;
    const other = twin ? await FakeJev.start() : jev;
    const second = run("Blood", driver, twin ?? side, other, c);
    const [ts, blood] = await Promise.all([first, second]);
    if (twin) other.stop();
    totals.runs++;
    totals.messages += ts.sent.length;
    totals.tasks += ts.tasks.length;
    totals.questions += ts.questions.length;
    assert.equal(
      ts.status,
      c.status,
      `TypeScript: ${ts.status} ${ts.out} ${ts.err.slice(0, 900)}`
    );
    assert(
      `${ts.out}${ts.err}`.includes(c.says),
      `TypeScript says ${ts.out} ${ts.err}`
    );
    assert.equal(blood.status, ts.status, `status: ${blood.out} ${blood.err}`);
    for (const part of [
      "out",
      "sent",
      "questions",
      "tasks",
      "owner",
    ] as const) {
      const [a, b] = [ts, blood].map((done) => steady({ v: done[part] }).v);
      assert(isDeepStrictEqual(a, b), `${part}${difference(a, b)}`);
    }
    const spans = [ts, blood].map(({ out }) =>
      Number(/"elapsedMs":(\d+)/.exec(out)?.[1] ?? 0)
    );
    assert(
      Math.abs(spans[0]! - spans[1]!) < 700,
      `ran for ${spans[1]} ms, not ${spans[0]} ms`
    );
    if (ts.err || blood.err) {
      if (ts.status === 2) {
        assert.equal(
          blood.err,
          ts.err.replace("bun run controller", "bridge controller")
        );
        note("usage");
      } else {
        assert.equal(!!blood.err, !!ts.err, `stderr: ${blood.err} ${ts.err}`);
        assert.match(blood.err, /^bridge controller: [^\n]+\n$/);
        note("stackTraces");
      }
    }
  } catch (error) {
    fail(`${label}\n${String((error as Error).message).slice(0, 2500)}`);
  }
}

async function main(driver: string): Promise<void> {
  const all = [...played, ...more, ...settings, ...lost, ...signals].filter(
    ({ name }) => !only || name.includes(only)
  );
  const executable = resolve(
    process.argv.slice(2).find((a) => !a.startsWith("--")) ??
      resolve(import.meta.dir, "../bridge")
  );
  console.log = console.error = () => {};
  // Two pairs of bridges share the work, and one more is for what takes a minute.
  const brief = all.filter((c) => !c.long);
  const lanes = [0, 1].map((half) => brief.filter((_, i) => i % 2 === half));
  const long = all.filter((c) => c.long);
  const start = () =>
    startPair(executable, {
      world: (generation) => new GoalWorld(generation),
    });
  const pairs: Pair[] = [];
  for (const _ of [...lanes, long, long]) pairs.push(await start());
  const kinds = ["ts", "blood"] as const;
  const work = async (cases: Case[], side: Side, twin?: Side) => {
    const jev = await FakeJev.start();
    for (const c of cases) await compare(side, driver, jev, c, twin);
    jev.stop();
  };
  await Promise.all(
    kinds.flatMap((kind) => [
      ...lanes.map((cases, i) => work(cases, pairs[i]![kind])),
      work(long, pairs[2]![kind], pairs[3]![kind]),
    ])
  );
  for (const pair of pairs) await pair.stop();
  console.log = log;
  // The word itself, which the driver leaves out.
  const usage = Bun.spawnSync([executable, "controller", "Ann"], { env: {} });
  if (
    usage.exitCode !== 2 ||
    !usage.stderr.toString().startsWith("Usage: bridge controller")
  )
    fail(`usage: ${usage.exitCode} ${usage.stderr.toString()}`);
}

await withExecutable(
  "bridge.parity.controller.main",
  ["controller"],
  main,
  true
);
for (const [name, reason] of Object.entries(KNOWN)) {
  const count = seenKnown.get(name) ?? 0;
  if (count) log(`known difference ${name} (${count}): ${reason}`);
  else if (!only) fail(`known difference ${name} no longer occurs`);
}
log(
  `${totals.runs} runs of both programs with ${totals.messages} messages, ${totals.tasks} tasks and ${totals.questions} questions, ${failures} mismatches`
);
process.exit(failures ? 1 : 0);
