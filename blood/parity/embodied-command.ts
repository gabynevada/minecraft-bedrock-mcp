/**
 * Compares `bridge embodied` with src/controller/embodied/cli.ts, without Minecraft and without the
 * real decision service.
 *
 *     blood build -o bridge && bun parity/embodied-command.ts [path/to/bridge] [--seed=1] [--only=TEXT]
 *
 * Both programs play the same scenes (embodied-plays.ts) through the same bridge with the token of one
 * player, once the one of TypeScript and once the one of Blood. A proxy between them and the bridge
 * sends signals, drops connections and breaks answers (terminal.ts). The messages, the tasks for the
 * pack, the questions to the service with their pictures, the memory files with their names, texts and
 * rights, stdout, stderr and the exit status must be equal, and the player must be free afterwards.
 * Needs `blood` in the PATH, because it builds the command with the fake service (controller.blood).
 * addresses.ts, which this runs too, compares how both read addresses.
 *
 * Every accepted difference is in KNOWN with its reason. The script fails when one no longer occurs.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { compareAddresses } from "./addresses.js";
import {
  ADMIN,
  as,
  ask,
  type Pair,
  PLAYER,
  type Side,
  startPair,
  TEAM,
} from "./agent-bridges.js";
import { difference } from "./delivery.js";
import {
  type EmbodiedScene,
  randomRun,
  type Service,
  troubles,
  usual,
} from "./embodied-plays.js";
import {
  body as creature,
  EmbodiedWorld,
  type Play,
  quiet,
} from "./embodied-stage.js";
import { option, withExecutable } from "./harness.js";
import { FakeJev, type Question, reply } from "./jev-service.js";
import {
  assertDiscreet,
  type Ended,
  type Program,
  programs,
  runTerminal,
  steady,
  tasksOf,
  type Trouble,
} from "./terminal.js";
import type { JsonObject } from "./two-bridges.js";

const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

const KNOWN: Record<string, string> = {
  usage:
    "Each program names itself in its usage: `bun run agent:embodied` and `bridge embodied`.",
};
const seenKnown = new Map<string, number>();
const note = (name: keyof typeof KNOWN) =>
  void seenKnown.set(name as string, (seenKnown.get(name as string) ?? 0) + 1);

let failures = 0;
const totals = {
  runs: 0,
  messages: 0,
  tasks: 0,
  questions: 0,
  files: 0,
  again: 0,
};
const { log } = console;
function fail(text: string): void {
  failures++;
  log(`MISMATCH ${text}`);
}

// ── Cases ──────────────────────────────────────────────────────────────────

interface Case {
  name: string;
  plan?: JsonObject;
  /** Instead of the plan. */
  args?: string[];
  play?: Play;
  service?: Service;
  env?: Record<string, string>;
  path?: string;
  before?: (side: Side) => unknown;
  /** What happens to the directory of the program before it starts. */
  files?: (dir: string) => unknown;
  trouble?: (n: number, body: JsonObject) => Trouble | undefined;
  /** The n-th question gets no answer until these signals were sent. */
  askSignals?: [number, NodeJS.Signals[]];
  /** What is sent when the n-th action of the player has begun. */
  actSignals?: [number, NodeJS.Signals[]];
  /** How often it runs, with the same directory. */
  times?: number;
  status: number;
  /** A part of what TypeScript prints, or of the file that it leaves. */
  says: string;
  /** How long both may take apart, in milliseconds. */
  slack?: number;
}

const CALM = { self_defense: false } as const;
const EXPLORE = { ...CALM, objective: "explore", max_actions: 3 } as const;
const prefer =
  (...names: string[]): Service =>
  ({ options }) => ({
    pick: { action: names.find((n) => options.includes(n)) ?? options[0]! },
  });
const scan = prefer("scan_left");
const listen = prefer("listen");

/** CONTROL_LIMIT is no failure for plans without an end. */
const statusOf = ({ plan, says }: EmbodiedScene): number => {
  const { objective, intent } = plan ?? {};
  const isEndless =
    intent !== undefined || !["gather", "craft"].includes(objective as string);
  return /OBJECTIVE_VERIFIED|found_player/.test(says) || isEndless ? 0 : 1;
};
/** Without a claim there is one look less, so that some scenes go another way than in the bridge. */
const SAYS: Record<string, string> = {
  "crafts and eats for an intent": '"last_skill":"craft_stick"',
  "looks around while the service thinks": '"perception_polls":1',
};
const played: Case[] = usual.map((scene) => ({
  name: scene.name,
  plan: scene.plan!,
  // More than a hundred steps add up.
  slack: ((scene.plan!["max_actions"] as number) ?? 0) > 100 ? 4000 : 1200,
  ...(scene.play ? { play: scene.play } : {}),
  ...(scene.service ? { service: scene.service } : {}),
  says: SAYS[scene.name] ?? scene.says,
  status: /PLANNER_REQUESTED|MODEL_CALL_LIMIT|ACTION_UNVERIFIED|NOT_ALIVE/.test(
    scene.says
  )
    ? 1
    : statusOf(scene),
}));
const troubled: Case[] = troubles.map((scene) => ({
  name: scene.name,
  plan: scene.plan!,
  ...(scene.play ? { play: scene.play } : {}),
  service: scene.service!,
  says: scene.says,
  status: scene.says === "CONTROL_LIMIT" ? 0 : 1,
}));
const randoms: Case[] = Array.from({ length: 40 }, (_, i) => {
  const scene = randomRun(seed * 1000 + i);
  return {
    name: scene.name,
    plan: scene.plan!,
    play: scene.play!,
    service: scene.service!,
    says: '"reason":',
    // Whatever TypeScript says.
    status: -1,
  };
});

const wrong = (name: string, args: string[], says: string): Case => ({
  name,
  args,
  says,
  status: 1,
});
const HINT = "Check the plan, player endpoint and credentials.\n";
const REFUSED = "PLAYER_ENDPOINT_AND_TOKEN_REQUIRED\n";
const text = JSON.stringify(EXPLORE);
const settings: Case[] = [
  wrong("no arguments", [], "Usage"),
  wrong("two arguments", [text, "x"], "Usage"),
  ...[
    "",
    "{",
    "[]",
    "null",
    "5",
    '{"objective":"fly"}',
    '{"mode":"role"}',
    '{"objective":"explore","more":1}',
    '{"objective":"shelter"}',
    '{"intent":""}',
    '{"max_actions":0}',
    '{"duration_ms":1}',
    '{"players":["a b"]}',
  ].map((given) => wrong(`plan ${given}`, [given], HINT)),
  {
    name: "a plan with everything left out",
    args: ["{}"],
    play: { view: () => ({ scene: quiet() }) },
    env: { TYPESAFE_API_KEY: "" },
    says: "TYPESAFE_API_KEY_REQUIRED\n",
    status: 1,
  },
  ...(
    [
      ["nonsense", HINT],
      ["", HINT],
      ["http://127.0.0.1:PORT/mcp", REFUSED],
      ["http://127.0.0.1:PORT/mcp/agent", REFUSED],
      ["http://127.0.0.1:PORT/mcp/player/", REFUSED],
      ["http://127.0.0.1:PORT/mcp/player?a", REFUSED],
      ["http://127.0.0.1:PORT/mcp/player#a", REFUSED],
      ["http://a:b@127.0.0.1:PORT/mcp/player", REFUSED],
      ["ftp://127.0.0.1:PORT/mcp/player", REFUSED],
      ["127.0.0.1:PORT/mcp/player", HINT],
      ["http://127.0.0.1:9/mcp/player", HINT],
      ["https://127.0.0.1:PORT/mcp/player", HINT],
    ] as const
  ).map(([MCP_PLAYER_URL, says]): Case => ({
    name: `the address ${MCP_PLAYER_URL}`,
    plan: EXPLORE,
    env: { MCP_PLAYER_URL },
    says,
    status: 1,
  })),
  ...[
    "HTTP://LOCALHOST:PORT/mcp/./player",
    " http://127.1:PORT/x/../mcp/player\n",
    "http:\\\\@0x7f.0.0.1:PORT\\mcp\\player?",
    "http:127.0.0.1:PORT//../mcp/%2e/player#",
  ].map((MCP_PLAYER_URL): Case => ({
    name: `the odd address ${MCP_PLAYER_URL}`,
    plan: EXPLORE,
    service: scan,
    env: { MCP_PLAYER_URL },
    says: "CONTROL_LIMIT",
    status: 0,
  })),
  ...(
    [
      ["", REFUSED],
      [" \t", REFUSED],
      ["wrong", HINT],
      [ADMIN.token, HINT],
      [TEAM.token, HINT],
    ] as const
  ).map(([MCP_PLAYER_TOKEN, says]): Case => ({
    name: `the token ${JSON.stringify(MCP_PLAYER_TOKEN)}`,
    plan: EXPLORE,
    env: { MCP_PLAYER_TOKEN },
    says,
    status: 1,
  })),
  {
    name: "a model of one's own",
    plan: EXPLORE,
    service: scan,
    env: { TYPESAFE_MODEL: " jev-x " },
    says: "CONTROL_LIMIT",
    status: 0,
  },
  {
    name: "somebody else has the player",
    plan: EXPLORE,
    service: scan,
    before: (side) =>
      ask(
        side,
        as(ADMIN, "holder"),
        "tools/call",
        '"name":"agent","arguments":{"action":"jump","agent":"Pip"},'
      ),
    says: "needs_plan",
    status: 1,
  },
  {
    name: "the player is away",
    plan: EXPLORE,
    service: scan,
    before: ({ pack }) =>
      void (pack.world.agents.get("agent_fake1_a")!.lifecycle = "absent"),
    says: "needs_plan",
    status: 1,
  },
  {
    name: "the player does not exist",
    plan: EXPLORE,
    service: scan,
    before: ({ pack }) => pack.world.agents.clear(),
    says: "needs_plan",
    status: 1,
  },
];

const OLD = JSON.stringify({
  version: 1,
  episodes: [{ at: 1, skill: "scan_left", result: "completed" }],
  sightings: [{ at: 2, block: "minecraft:oak_log", yaw: 1.5, distance: 3 }],
  people: [{ name: "Quin", at: 3, yaw: -4, distance: 5 }],
  conversations: [{ at: 4, from: 'Q"é', message: "hi 😀" }],
  experience: [{ skill: "scan_left", completed: 1, failed: 0 }],
});
/** Puts a memory where the program looks for it. OWNED stands for the name of its file. */
const holding = (memory: string) => (dir: string) => {
  mkdirSync(join(dir, "memory"));
  writeFileSync(join(dir, "memory", "OWNED"), memory);
};
const memories: Case[] = [
  {
    name: "it remembers from run to run",
    plan: { ...EXPLORE, intent: undefined as never },
    service: scan,
    times: 3,
    says: "CONTROL_LIMIT",
    status: 0,
  },
  {
    name: "it reads an old memory",
    plan: EXPLORE,
    service: scan,
    files: holding(OLD),
    says: "CONTROL_LIMIT",
    status: 0,
  },
  {
    name: "it does not go on after an action that nobody checked",
    plan: EXPLORE,
    service: scan,
    files: holding(OLD.replace('"result":"completed"', '"result":"unknown"')),
    says: '"reason":"RESULT_UNKNOWN"',
    status: 1,
  },
  ...[
    "",
    "{",
    "[]",
    OLD.slice(0, -1),
    OLD.replace('"version":1', '"version":2'),
  ].map((memory, i): Case => ({
    name: `a damaged memory ${i}`,
    plan: EXPLORE,
    service: scan,
    files: holding(memory),
    says: "PLAYER_MEMORY_UNREADABLE",
    status: 1,
  })),
  {
    name: "the directory is a file",
    plan: EXPLORE,
    service: scan,
    files: (dir) => writeFileSync(join(dir, "memory"), "x"),
    says: "PLAYER_MEMORY_UNREADABLE",
    status: 1,
  },
  {
    name: "nobody may write into the directory",
    plan: EXPLORE,
    service: scan,
    files: (dir) => {
      mkdirSync(join(dir, "memory"));
      chmodSync(join(dir, "memory"), 0o500);
    },
    says: "needs_plan",
    status: 1,
  },
  {
    name: "a directory inside others that are not there",
    plan: EXPLORE,
    service: scan,
    env: { JEV_MEMORY_DIR: "DIR/a/b//./c/../memory" },
    says: "CONTROL_LIMIT",
    status: 0,
  },
  {
    name: "a directory relative to where it runs",
    plan: EXPLORE,
    service: scan,
    env: { JEV_MEMORY_DIR: "some/place é" },
    says: "CONTROL_LIMIT",
    status: 0,
  },
  {
    name: "the usual directory",
    plan: EXPLORE,
    service: scan,
    env: { JEV_MEMORY_DIR: "", HOME: "DIR" },
    says: "CONTROL_LIMIT",
    status: 0,
  },
];

const nth =
  (n: number, trouble: Trouble) =>
  (at: number): Trouble | undefined =>
    at === n ? trouble : undefined;
const RELEASE = /"name":"release"/;
/** The messages: 0 greets, 1 looks, 2 looks again after the answer or acts. */
const lost: Case[] = [
  ...[0, 1, 2, 3, 4].flatMap((n): Case[] =>
    (
      [
        ["drops", nth(n, { drop: true })],
        ["goes away at", (i: number) => (i >= n ? { drop: true } : undefined)],
        ["fails at", nth(n, { reply: [500, "application/json", "{}"] })],
        ["says nonsense to", nth(n, { reply: [200, "text/html", "<html>"] })],
        [
          "cuts its answer to",
          nth(n, { edit: (t) => t.slice(0, t.length / 2) }),
        ],
      ] as Array<[string, NonNullable<Case["trouble"]>]>
    ).map(([what, trouble]) => ({
      name: `the bridge ${what} message ${n}`,
      plan: EXPLORE,
      service: scan,
      trouble,
      says: n === 0 ? HINT : "needs_plan",
      status: 1,
    }))
  ),
  {
    name: "an action without an answer",
    plan: EXPLORE,
    service: listen,
    trouble: nth(2, { silent: true }),
    says: "RESULT_UNKNOWN",
    status: 1,
  },
  {
    name: "a look without an answer",
    plan: { ...EXPLORE, duration_ms: 1500 },
    service: scan,
    trouble: nth(1, { silent: true }),
    says: "CONTROL_LIMIT",
    status: 0,
  },
  {
    name: "the pack goes away during an action",
    plan: EXPLORE,
    service: listen,
    play: {
      reply: (kind, n) =>
        kind === "act" && n === 2 ? { drop: true } : undefined,
    },
    says: "RESULT_UNKNOWN",
    status: 1,
  },
];
const farewells: Array<[Trouble, string]> = [
  [{ drop: true }, "the farewell fails"],
  [{ reply: [500, "application/json", "{}"] }, "the farewell is refused"],
];

const GLANCE = /"quality":"glance"/;
/** A scene with a glance. */
const door: Pick<Case, "plan" | "service" | "play"> = (() => {
  const { plan, service, play } = usual.find(({ name }) =>
    name.startsWith("asks with a picture")
  )!;
  return { plan: plan!, service: service!, play: play! };
})();

/** Actions that take long, so that a signal comes in the middle of one. */
const busy: Pick<Case, "plan" | "service" | "play"> = {
  plan: { ...EXPLORE, max_actions: 50 },
  service: listen,
  play: { act: () => ({ ms: 700 }) },
};
const signals: Case[] = (["SIGINT", "SIGTERM"] as const).flatMap(
  (signal): Case[] => [
    {
      name: `${signal} during the greeting`,
      plan: EXPLORE,
      service: scan,
      trouble: nth(0, { signals: [signal], wait: 250 }),
      says: '"state":"cancelled"',
      status: 1,
    },
    {
      name: `${signal} during a look`,
      plan: EXPLORE,
      service: scan,
      trouble: nth(1, { signals: [signal], wait: 250 }),
      says: '"state":"cancelled"',
      status: 1,
    },
    {
      name: `${signal} during a question`,
      plan: EXPLORE,
      service: scan,
      askSignals: [2, [signal]],
      says: '"state":"cancelled"',
      status: 1,
    },
    {
      // The action goes on to its end, and the memory says how it went.
      name: `${signal} during an action`,
      ...busy,
      actSignals: [2, [signal]],
      says: '"actions":2',
      status: 1,
    },
    {
      name: `${signal} during a glance`,
      ...door,
      trouble: (_n, body) =>
        GLANCE.test(JSON.stringify(body["params"]))
          ? { signals: [signal], wait: 250 }
          : undefined,
      says: '"state":"cancelled"',
      status: 1,
    },
    {
      name: `${signal} during an action whose answer gets lost`,
      ...busy,
      actSignals: [1, [signal]],
      trouble: nth(2, { silent: true }),
      says: '"actions":1',
      status: 1,
    },
    {
      name: `${signal} during the farewell`,
      plan: EXPLORE,
      service: scan,
      trouble: (_n, body) =>
        RELEASE.test(JSON.stringify(body["params"]))
          ? { signals: [signal], wait: 250 }
          : undefined,
      says: "CONTROL_LIMIT",
      status: 0,
    },
    {
      name: `${signal} twice during an action`,
      ...busy,
      actSignals: [1, [signal, signal]],
      says: "",
      status: signal === "SIGINT" ? 130 : 143,
    },
  ]
);
signals.push(
  {
    name: "one signal of each kind during an action",
    ...busy,
    actSignals: [1, ["SIGINT", "SIGTERM"]],
    says: '"actions":1',
    status: 1,
  },
  {
    name: "a signal while a zombie comes",
    plan: { max_actions: 20 },
    play: {
      view: () => ({ scene: quiet({ visible: [creature("zombie", 5)] }) }),
      act: () => ({ ms: 300 }),
    },
    service: scan,
    actSignals: [2, ["SIGTERM"]],
    says: '"actions":2',
    status: 1,
  }
);

// ── Running ────────────────────────────────────────────────────────────────

interface File {
  name: string;
  mode: string;
  text: string;
}
interface Done extends Ended {
  tasks: JsonObject[];
  owner: string | undefined;
  files: File[];
  took: number;
}

const digest = (value: string) =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");
/** The name of the memory file, as memory.ts makes it. */
const ownedName = (url: string, token: string) =>
  `${digest(JSON.stringify([new URL(url).href, token]))}.json`;

/** Everything below a directory. The program's own file is called OWNED. */
function filesIn(dir: string, owned: string): File[] {
  return (
    (readdirSync(dir, { recursive: true }) as string[])
      // Bun keeps what it has compiled in the home directory.
      .filter((path) => !path.startsWith("Library"))
      .sort((a, b) => (a < b ? -1 : 1))
      .map((path) => {
        const stat = statSync(join(dir, path));
        return {
          name: path.replace(owned, "OWNED"),
          mode: (stat.mode & 0o777).toString(8),
          text: stat.isFile() ? readFileSync(join(dir, path), "utf8") : "",
        };
      })
  );
}

async function run(
  program: Program,
  driver: string,
  side: Side,
  jev: FakeJev,
  c: Case,
  dir: string
): Promise<Done> {
  const world = side.pack.world as EmbodiedWorld;
  await side.pack.settle();
  world.agents.clear();
  world.forget();
  world.add("agent_fake1_a", "Pip");
  world.begins("Pip", c.play ?? {});
  await c.before?.(side);
  await side.pack.settle();
  side.pack.seen.length = 0;
  const service = c.service;
  const token = c.env?.["MCP_PLAYER_TOKEN"] ?? PLAYER.token;
  const url =
    c.env?.["MCP_PLAYER_URL"] ??
    `http://127.0.0.1:PORT${c.path ?? "/mcp/player"}`;
  // The name of the file depends on the port of the proxy, which nobody knows before.
  const placeholder = join(dir, "memory", "OWNED");
  let signalled = false;
  const trouble = c.trouble;
  const ended = await runTerminal({
    command: [
      ...programs(driver, "embodied")[program],
      ...(c.args ?? [JSON.stringify(c.plan)]),
    ],
    port: side.port,
    jev,
    cwd: dir,
    env: {
      MCP_PLAYER_URL: url,
      MCP_PLAYER_TOKEN: token,
      JEV_MEMORY_DIR: join(dir, "memory"),
      ...Object.fromEntries(
        Object.entries(c.env ?? {}).map(([key, value]) => [
          key,
          value.replace("DIR", dir),
        ])
      ),
    },
    starting: (port) => {
      if (existsSync(placeholder)) {
        const name = ownedName(url.replace("PORT", String(port)), token);
        writeFileSync(join(dir, "memory", name), readFileSync(placeholder));
        rmSync(placeholder);
      }
    },
    trouble,
    during: async (signal) => {
      // An action has begun once the pack has it.
      const [nth, list] = c.actSignals ?? [];
      if (!nth) return;
      const stage = world.stages.get("Pip")!;
      while (stage.acts < nth) await Bun.sleep(2);
      await Bun.sleep(150);
      signalled = true;
      await signal(list!);
    },
    answer: async (n, { body }, signal) => {
      const parsed = JSON.parse(body) as JsonObject;
      const questions = parsed["questions"] as unknown as Record<
        string,
        Question
      >;
      const given = parsed["state"] as JsonObject;
      const state = (given["observation"] as JsonObject | undefined) ?? given;
      if (c.askSignals?.[0] === n) await signal(c.askSignals[1]);
      if (!service) return reply({ status: 500 }, questions);
      const options = Object.keys(Object.values(questions)[0]!.criteria);
      const answer = service({ n, options, state });
      if (answer.late) await Bun.sleep(answer.late);
      return reply(answer, questions);
    },
  });
  // Without its start, which takes Bun more than a second on a slow machine.
  const took = ended.began ? performance.now() - ended.began : 0;
  assert(!c.actSignals || signalled, "no signal was sent");
  await side.pack.settle();
  assertDiscreet([ended.out, ended.err], [PLAYER.token, ADMIN.token]);
  const actual = url.replace("PORT", String(ended.port));
  const owned = URL.canParse(actual) ? ownedName(actual, token) : "none";
  // The next run of this case has another proxy, and must find what this one left.
  const files = filesIn(dir, owned);
  const file = join(dir, "memory", owned);
  if ((c.times ?? 1) > 1 && existsSync(file)) {
    writeFileSync(placeholder, readFileSync(file));
    rmSync(file);
  }
  return {
    ...ended,
    tasks: tasksOf(side),
    owner: world.agents.get("agent_fake1_a")?.owner,
    files,
    took,
  };
}

const TIMES = [
  "started_at",
  "observed_at",
  "strategy_started_at",
  "at",
  "now",
  "elapsed_ms",
  "decision_ms",
  "observation_after_ms",
];

/** How often a case is played at most, when the programs took different times. */
const TRIES = 5;

/**
 * Runs both programs and compares them. They also have to take about the same time. On a busy machine
 * either can be late, so a case is then played again, and the best time of each counts. Everything else
 * has to match every time.
 */
async function compare(
  side: Side,
  driver: string,
  jev: FakeJev,
  c: Case
): Promise<void> {
  const best: Array<[number, number]> = [];
  try {
    for (let tries = 1; ; tries++) {
      const took = await playBoth(side, driver, jev, c);
      for (const [i, [a, b]] of took.entries()) {
        const [x, y] = best[i] ?? [Infinity, Infinity];
        best[i] = [Math.min(a, x), Math.min(b, y)];
      }
      const late = best.find(([a, b]) => Math.abs(a - b) >= (c.slack ?? 1200));
      if (!late) return;
      assert(tries < TRIES, `took ${late[1]} ms, not ${late[0]} ms`);
      totals.again++;
    }
  } catch (error) {
    fail(
      `${side.name} bridge: ${c.name}\n${String((error as Error).message).slice(0, 2500)}`
    );
  }
}

/** Plays a case with both programs, and returns how long each of its runs took them. */
async function playBoth(
  side: Side,
  driver: string,
  jev: FakeJev,
  c: Case
): Promise<Array<[number, number]>> {
  const took: Array<[number, number]> = [];
  const dirs = [0, 1].map(() => mkdtempSync(join(tmpdir(), "embodied-")));
  try {
    for (const dir of dirs) c.files?.(dir);
    for (let i = 0; i < (c.times ?? 1); i++) {
      const ts = await run("TypeScript", driver, side, jev, c, dirs[0]!);
      const blood = await run("Blood", driver, side, jev, c, dirs[1]!);
      totals.runs++;
      totals.messages += ts.sent.length;
      totals.tasks += ts.tasks.length;
      totals.questions += ts.questions.length;
      totals.files += ts.files.length;
      if (c.status >= 0)
        assert.equal(
          ts.status,
          c.status,
          `TypeScript: ${ts.status} ${ts.out} ${ts.err}`
        );
      assert(
        `${ts.out}${ts.err}${JSON.stringify(ts.files)}`.includes(c.says),
        `TypeScript says ${ts.out} ${ts.err}`
      );
      assert.equal(
        blood.status,
        ts.status,
        `status: ${blood.out} ${blood.err}`
      );
      if (ts.err.startsWith("Usage")) {
        note("usage");
        blood.err = blood.err.replace(
          "bridge embodied",
          "bun run agent:embodied"
        );
      }
      for (const part of [
        "err",
        "out",
        "sent",
        "tasks",
        "questions",
        "files",
        "owner",
      ] as const) {
        const [a, b] = [ts, blood].map((done) =>
          steady(done[part] ?? null, TIMES)
        );
        assert(isDeepStrictEqual(a, b), `${part}${difference(a, b)}`);
      }
      took.push([ts.took, blood.took]);
    }
    return took;
  } finally {
    for (const dir of dirs) {
      if (existsSync(join(dir, "memory")))
        chmodSync(join(dir, "memory"), 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const LANES = 6;

async function main(driver: string): Promise<void> {
  const lasts: Case[] = farewells.map(([trouble, name]) => ({
    name,
    plan: EXPLORE,
    service: scan,
    trouble: (_n, body) =>
      RELEASE.test(JSON.stringify(body["params"])) ? trouble : undefined,
    says: "CONTROL_LIMIT",
    status: 1,
  }));
  const all = [
    ...played,
    ...troubled,
    ...settings,
    ...memories,
    ...lost,
    ...lasts,
    ...signals,
    ...randoms,
  ].filter(({ name }) => !only || name.includes(only));
  const executable = resolve(
    process.argv.slice(2).find((a) => !a.startsWith("--")) ??
      resolve(import.meta.dir, "../bridge")
  );
  if (!only && (await compareAddresses(driver, log))) failures++;
  console.log = console.error = () => {};
  const pairs: Pair[] = [];
  for (let i = 0; i < LANES; i++)
    pairs.push(
      await startPair(executable, {
        world: (generation) => new EmbodiedWorld(generation),
      })
    );
  // Whoever is free takes the next case.
  const left = { ts: [...all], blood: [...all] };
  await Promise.all(
    pairs.flatMap((pair) =>
      (["ts", "blood"] as const).map(async (kind) => {
        const jev = await FakeJev.start();
        for (let c = left[kind].shift(); c; c = left[kind].shift())
          await compare(pair[kind], driver, jev, c);
        jev.stop();
      })
    )
  );
  for (const pair of pairs) await pair.stop();
  console.log = log;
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
if (totals.again) log(`played again for the time: ${totals.again}`);
log(
  `${totals.runs} runs of both programs with ${totals.messages} messages, ${totals.tasks} tasks, ${totals.questions} questions and ${totals.files} files, ${failures} mismatches`
);
process.exit(failures ? 1 : 0);
