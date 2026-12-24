/**
 * Compares `sequence`, `batch`, `camera`, `system` and the `sequence` actions of `world`, `blocks`,
 * `player` and `system` with the TypeScript bridge, without Minecraft.
 *
 *     blood build -o bridge && bun parity/sequence.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * `--only=TEXT` runs the groups of a part whose names contain the text.
 *
 * The same calls go to both bridges, each with its own simulated pack and world (two-bridges.ts).
 * The tasks, their order and timing, and the results must be equal. The parts are independent:
 * `tools`, `steps`, `lost` and `random`. Without `--part` they run side by side, in processes of
 * their own.
 *
 * Every accepted difference is in KNOWN with its reason. One that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Task } from "../../../src/transport/pack-bridge.js";
import { decodePng, option } from "./harness.js";
import {
  readRetained,
  rpc,
  startPair,
  type Json,
  type JsonObject,
  type Pair,
  type Reply,
  type Script,
  type Setup,
  type Side,
} from "./two-bridges.js";

const PARTS = ["tools", "steps", "lost", "random"] as const;
type Part = (typeof PARTS)[number];

interface Case {
  tool: string;
  args: JsonObject | string;
  /** `same` only requires that both bridges agree; generated cases use it. */
  expect: "success" | "failure" | "invalid" | "same";
  script?: Script;
  /** Differences that must show up in this case. */
  known?: Array<keyof typeof KNOWN>;
  /** How long to watch for tasks after the result, in milliseconds. */
  watch?: number;
  /** The busy pack makes the number of status requests a matter of luck. */
  manyLooks?: true;
}

interface Result {
  /** Set when the arguments were refused. */
  invalid?: string;
  envelope?: JsonObject;
  images: string[];
  tasks: JsonObject[];
  /** When each task arrived, in milliseconds after the call. */
  times: number[];
  elapsed: number;
}

/** The most that the same moment may differ between the bridges, in milliseconds. */
const LEEWAY = 350;
/**
 * What a task may add to that. Blood looks for answers every millisecond and gathers new tasks for
 * four more, while this pack answers in none. In the game every step takes a tick of 50 ms.
 */
const TASK_LEEWAY = 10;

const messageOf = (r: Result) => r.envelope!["message"] as string;

/**
 * Accepted differences. `applies` recognises one that any call may show. `settle` checks it and
 * makes both results equal in that respect.
 */
const KNOWN: Record<
  string,
  {
    reason: string;
    parts: readonly Part[];
    applies?: (ts: Result, blood: Result) => boolean;
    settle: (ts: Result, blood: Result) => void;
  }
> = {
  noReceipt: {
    reason:
      "Blood keeps no operation receipts and cannot name one, so a missing answer is worded differently. The outcome, the code and the kind of loss must match.",
    parts: ["tools", "steps", "lost", "random"],
    applies: (ts) =>
      JSON.stringify(ts.envelope ?? null).includes("minecraft://operations/"),
    settle: (ts, blood) => {
      const receipt = String.raw`\. Reconcile receipt: minecraft://operations/[\w-]+`;
      const change = (r: Result, ...rules: Array<[RegExp, string]>) => {
        let text = JSON.stringify(r.envelope);
        for (const [from, to] of rules) text = text.replace(from, to);
        r.envelope = JSON.parse(text) as JsonObject;
      };
      change(
        ts,
        [/PackTaskError: /g, ""],
        [
          new RegExp(
            String.raw`Task timed out \(10000ms\); outcome (\w+): \w+${receipt}`,
            "g"
          ),
          "<timeout $1>",
        ],
        [
          new RegExp(String.raw`Pack disconnected: [\w ]+${receipt}`, "g"),
          "<disconnected>",
        ],
        [new RegExp(receipt, "g"), ""]
      );
      const time = "The pack did not answer in time";
      change(
        blood,
        [
          new RegExp(`${time}\\. The effect is unknown\\.`, "g"),
          "<timeout unknown>",
        ],
        [
          new RegExp(`${time}\\. It had not started the task\\.`, "g"),
          "<timeout not_started>",
        ],
        [
          /The pack disconnected\. (?:The effect is unknown|It had not started the task)\./g,
          "<disconnected>",
        ]
      );
    },
  },
  noPortInMessage: {
    reason:
      "Blood's tools do not know the pack port, so a command without a pack says 'this bridge' instead.",
    parts: ["lost"],
    applies: (ts) => /can reach port \d+/.test(JSON.stringify(ts.envelope)),
    settle: (ts) => {
      ts.envelope = JSON.parse(
        JSON.stringify(ts.envelope).replace(
          /can reach port \d+/g,
          "can reach this bridge"
        )
      ) as JsonObject;
    },
  },
  stepWording: {
    reason:
      "TypeScript shows zod's list of problems with a step, Blood one sentence. Both must name the same tool, and nothing may have run.",
    parts: ["steps", "random"],
    applies: (ts) =>
      /^Invalid \S+ step: \[/.test(
        (ts.envelope?.["message"] as string | undefined) ?? ""
      ),
    settle: (ts, blood) => {
      const start = /^Invalid \S+ step: /.exec(messageOf(ts))![0];
      assert(messageOf(blood).startsWith(start), messageOf(blood));
      ts.envelope!["message"] = blood.envelope!["message"] = start;
      assert.deepEqual([ts.tasks, blood.tasks], [[], []]);
    },
  },
  unsupported: {
    reason:
      "Blood lacks some tools (agent, agent_goal, jobs, schematic, minecraft_wiki) and options (managed players, block_query read, scan plans, spawns that are not owned). It refuses a sequence with such a step before anything runs.",
    parts: ["steps"],
    settle: (ts, blood) => {
      assert(ts.envelope, "TypeScript accepts the arguments");
      assert.doesNotMatch(messageOf(ts), /^Invalid \S+ step/);
      assert.deepEqual(blood.tasks, []);
      if (blood.envelope) {
        assert.equal(blood.envelope["success"], false);
        assert.match(
          messageOf(blood),
          /^Tool '\w+' is not supported by this bridge$|^Invalid \w+ step: /
        );
      } else assert.match(blood.invalid!, /Unrecognized key: \\?"agent/);
      Object.assign(ts, structuredClone(blood));
      if (!blood.envelope) delete ts.envelope;
    },
  },
  largeResultInline: {
    reason:
      "Blood has no MCP resources, so it sends results over 32 KB and more than four pictures inline. The retained TypeScript result must hold the same.",
    parts: ["steps", "tools", "random"],
    applies: (ts) => ts.envelope?.["delivery"] !== undefined,
    settle: () => {
      throw new Error("call() has already fetched the retained result");
    },
  },
  snapshots: {
    reason:
      "TypeScript keeps what a scan saw for a while and names it. Blood keeps no snapshots.",
    parts: ["steps"],
    applies: (ts) => JSON.stringify(ts.envelope).includes('"snapshot_id"'),
    settle: (ts) => {
      const text = JSON.stringify(ts.envelope);
      const id = String.raw`[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`;
      ts.envelope = JSON.parse(
        text
          .replace(new RegExp(`Snapshot: ${id}\\. `, "g"), "")
          .replace(new RegExp(`"snapshot_id":"${id}",?`, "g"), "")
          .replace(/"expires_at":\d+,?/g, "")
          .replaceAll(",}", "}")
      ) as JsonObject;
    },
  },
  halfCharacter: {
    reason:
      "TypeScript can cut a character that counts double in half where the 4,096 characters of step messages end. Blood leaves it out.",
    parts: ["steps"],
    settle: (ts, blood) => {
      assert.match(messageOf(ts), /\ud83d$/);
      assert.equal(messageOf(ts).slice(0, -1), messageOf(blood));
      ts.envelope!["message"] = messageOf(blood);
    },
  },
  lostBatch: {
    reason:
      "When the connection ends during a batch with a loading area, TypeScript drops what it knows: the call reports an exception and a step reports that it was cancelled, although commands may have run. Blood reports an unknown outcome, or that nothing started.",
    parts: ["lost"],
    settle: (ts, blood) => {
      const inner = (r: Result) =>
        ((r.envelope!["data"] as JsonObject | undefined)?.["results"] as
          | JsonObject[]
          | undefined) ?? [];
      const [a, b] = [inner(ts), inner(blood)];
      if (a.length) {
        const last = a.at(-1)!;
        assert.equal(last["message"], "Sequence cancelled");
        assert.equal(b.at(-1)!["outcome"], "unknown");
        assert.equal(blood.envelope!["outcome"], "unknown");
      } else {
        assert.equal(ts.envelope!["code"], "TOOL_EXCEPTION");
        assert.equal(
          messageOf(ts),
          "Tool execution exception: World connection changed"
        );
        assert.match(
          blood.envelope!["outcome"] as string,
          /^(?:unknown|not_started)$/
        );
      }
      assert.equal(blood.envelope!["success"], false);
      assert.equal(blood.envelope!["retryable"], false);
      ts.envelope = structuredClone(blood.envelope!);
    },
  },
  clearedAtOnce: {
    reason:
      "TypeScript ties the timer that ends an animation to the request, and the end of the request cancels it. So it clears the camera as soon as the call returns. Blood clears it half a second after the animation, as both descriptions say.",
    parts: ["tools", "lost"],
    settle: (ts, blood) => {
      // A connection that ends meanwhile takes Blood's timer with it.
      if (blood.tasks.length < ts.tasks.length) {
        const { cmd } = ts.tasks.pop()!;
        assert.match(cmd as string, / clear$/);
        ts.times.pop();
      }
      for (const [i, time] of ts.times.entries()) {
        const { cmd } = ts.tasks[i]!;
        if (typeof cmd !== "string" || !cmd.endsWith(" clear")) continue;
        assert(time - ts.elapsed < LEEWAY, "TypeScript no longer hurries");
        assert(blood.times[i] !== undefined, `Blood did not send ${cmd}`);
        const seconds = Number(
          / ease ([\d.]+)/.exec(JSON.stringify(ts.tasks))![1]
        );
        const due = blood.elapsed + (seconds + 0.5) * 1000;
        assert(
          Math.abs(blood.times[i] - due) < LEEWAY,
          `cleared after ${blood.times[i]} ms, not ${due} ms`
        );
        ts.times[i] = blood.times[i];
      }
    },
  },
  namedLikeAnObjectMember: {
    reason:
      "TypeScript looks the first word of a command up in a plain object, so a batch with the command `constructor` ends in a JavaScript error. Blood runs it.",
    parts: ["tools"],
    settle: (ts, blood) => {
      assert.equal(ts.envelope!["code"], "TOOL_EXCEPTION");
      assert.deepEqual(ts.tasks, []);
      assert.equal(blood.envelope!["success"], true);
      Object.assign(ts, structuredClone(blood));
    },
  },
  malformedReply: {
    reason:
      "When a part of the pack's reply is missing or has the wrong type, TypeScript shows a JavaScript error or a made-up value. Blood reports an invalid result.",
    parts: ["tools"],
    settle: (ts, blood) => {
      assert.equal(blood.envelope!["success"], false);
      assert(messageOf(blood).endsWith("The pack returned an invalid result"));
      Object.assign(ts, structuredClone(blood));
    },
  },
};

/** Differences outside single results. */
const OTHER_DIFFERENCES = [
  "TypeScript greets the world when a pack connects. The simulated pack answers that itself.",
  "Task, job and ticking-area names differ. The script checks that each is used throughout.",
  "TypeScript ends a sequence when its caller hangs up. Blood does not notice that.",
  "tools.ts compares the schemas and descriptions, scan.ts and first-person.ts the pictures.",
];

// ── Calls ──────────────────────────────────────────────────────────────────

/** Replaces what must differ, after checking it. `ids` are the tasks of this call. */
function settleValues(
  value: Json,
  ids: Set<string>,
  since: number,
  jobs: string[]
): Json {
  if (Array.isArray(value))
    return value.map((v) => settleValues(v, ids, since, jobs));
  if (typeof value !== "object" || !value) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (key === "id" && typeof v === "string" && ids.has(v))
        return [key, "TASK"];
      if (/^(?:timestamp|startedAt|completedAt)$/.test(key)) {
        assert(typeof v === "number");
        assert(v >= since - 2 && v <= Date.now() + 2, `odd time ${v}`);
        return [key, "NOW"];
      }
      if (key === "durationMs") {
        assert(typeof v === "number" && Number.isInteger(v) && v >= 0);
        assert(
          v <= Date.now() - since + 2,
          `odd duration ${JSON.stringify(v)}`
        );
        return [key, "TIME"];
      }
      if (key === "job_id" && typeof v === "string") {
        assert.match(v, /^\d{13}_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
        if (!jobs.includes(v)) jobs.push(v);
        return [key, `JOB_${jobs.indexOf(v)}`];
      }
      // A scan says when it began and ended.
      if (key === "message" && typeof v === "string")
        return [
          key,
          v.replace(/Captured [\d.:TZ-]+ to [\d.:TZ-]+\./g, "Captured NOW."),
        ];
      return [key, settleValues(v, ids, since, jobs)];
    })
  );
}

const seenKnown = new Map<string, number>();
const note = (name: string) =>
  void seenKnown.set(name, (seenKnown.get(name) ?? 0) + 1);

async function call(side: Side, c: Case): Promise<Result> {
  const { pack } = side;
  pack.seen.length = 0;
  pack.world.begin(c.script);
  const started = Date.now();
  const reply = (await rpc(
    side,
    "tools/call",
    `"name":"${c.tool}","arguments":${typeof c.args === "string" ? c.args : JSON.stringify(c.args)},`
  )) as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ type: string; text?: string; data?: string }>;
  };
  const elapsed = Date.now() - started;
  if (c.watch) await Bun.sleep(c.watch);
  await pack.settle();
  const seen = pack.seen.splice(0);
  pack.world.begin(undefined);
  const ids = new Set(seen.map(({ task }) => task.id));
  const areas: string[] = [];
  const jobs: string[] = [];
  const tasks = seen.map(({ task }) => {
    const { id: _id, ...rest } = settleValues(
      structuredClone(task) as unknown as JsonObject,
      new Set(),
      started,
      jobs
    ) as JsonObject;
    if (typeof rest["cmd"] === "string")
      rest["cmd"] = rest["cmd"].replace(/\bmcpld_[a-z0-9]+_[a-z0-9]+$/, (n) => {
        if (!areas.includes(n)) areas.push(n);
        return `AREA_${areas.indexOf(n)}`;
      });
    return rest;
  });
  const times = seen.map(({ at }) => at - started);
  const base = { tasks, times, elapsed };
  let envelope = reply.structuredContent;
  if (!envelope) {
    assert.equal(reply.isError, true, `${side.name} gave no result object`);
    const text = reply.content[0]!.text!;
    const start = `Input validation error: Invalid arguments for tool ${c.tool}: `;
    assert(text.startsWith(start), `${side.name}: ${text}`);
    return { ...base, invalid: text, images: [] };
  }
  assert.deepEqual(JSON.parse(reply.content[0]!.text!), envelope);
  assert.equal(reply.isError, envelope["success"] !== true);
  let images = reply.content
    .filter((part) => part.type === "image")
    .map((part) => part.data!);
  const delivery = envelope["delivery"] as JsonObject | undefined;
  if (delivery) {
    assert.equal(side.name, "TypeScript");
    ({ envelope, images } = await readRetained(
      side,
      delivery["uri"] as string
    ));
    note("largeResultInline");
  }
  envelope = settleValues(envelope, ids, started, jobs) as JsonObject;
  return { ...base, envelope, images };
}

/** Leaves out the looks at a running job, for cases where their number is luck. */
function dropLooks(r: Result): void {
  const kept = r.tasks.flatMap((task, i) =>
    (task["input"] as JsonObject | undefined)?.["action"] === "status"
      ? []
      : [i]
  );
  r.times = kept.map((i) => r.times[i]!);
  r.tasks = kept.map((i) => r.tasks[i]!);
}

function assertSame(ts: Result, blood: Result, c: Case): void {
  for (const [name, { applies, settle }] of Object.entries(KNOWN)) {
    const wanted = c.known?.includes(name) ?? false;
    if (!wanted && !(ts.envelope && applies?.(ts, blood))) continue;
    if (name === "largeResultInline") continue;
    settle(ts, blood);
    note(name);
  }
  if (c.manyLooks) for (const r of [ts, blood]) dropLooks(r);
  if (ts.invalid && blood.invalid)
    return assert.deepEqual([ts.tasks, blood.tasks], [[], []], "a task ran");
  assert.deepEqual(blood.tasks, ts.tasks, "tasks");
  assert.deepEqual(blood.envelope, ts.envelope, "result");
  assert.equal(blood.images.length, ts.images.length, "pictures");
  for (const [i, image] of blood.images.entries()) {
    const [a, b] = [ts.images[i]!, image].map((data) =>
      decodePng(Buffer.from(data, "base64"))
    );
    assert.deepEqual([b!.width, b!.height], [a!.width, a!.height]);
    assert(Buffer.compare(a!.pixels, b!.pixels) === 0, `picture ${i}`);
  }
  // An exception ends the call of TypeScript early, but not the job.
  if (c.known?.includes("lostBatch")) return;
  for (const [i, time] of blood.times.entries())
    assert(
      Math.abs(time - ts.times[i]!) < LEEWAY + i * TASK_LEEWAY,
      `task ${i} came after ${time} ms, not ${ts.times[i]} ms`
    );
  assert(
    Math.abs(blood.elapsed - ts.elapsed) <
      LEEWAY + ts.tasks.length * TASK_LEEWAY,
    `took ${blood.elapsed} ms, not ${ts.elapsed} ms`
  );
}

let failures = 0;
/** Reports a mismatch at once, so that a run that hangs has already said what it found. */
function fail(text: string): void {
  failures++;
  process.stderr.write(`\nMISMATCH ${text}\n`);
}
const kinds = { success: 0, failure: 0, invalid: 0 };
let tasksCompared = 0;

async function compare(
  { ts, blood }: Pair,
  group: string,
  cases: Case[]
): Promise<void> {
  let matched = 0;
  for (const c of cases) {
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
          `TypeScript: ${JSON.stringify(a).slice(0, 900)}`
        );
      kinds[kind]++;
      tasksCompared += a.tasks.length;
      assertSame(a, b, c);
      matched++;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
      fail(`${group}: ${c.tool} ${args.slice(0, 400)}\n${why.slice(0, 2500)}`);
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

// ── Writing cases ──────────────────────────────────────────────────────────

const ok = (tool: string, args: Case["args"], more: Partial<Case> = {}): Case =>
  ({ tool, args, expect: "success", ...more }) as Case;
const fails = (
  tool: string,
  args: Case["args"],
  more: Partial<Case> = {}
): Case => ({ tool, args, expect: "failure", ...more }) as Case;
const invalid = (tool: string, ...list: Case["args"][]): Case[] =>
  list.map((args) => ({ tool, args, expect: "invalid" }));

const refuse = (statusMessage: string): Reply => ({
  statusCode: -1,
  statusMessage,
});
/** Both packs run the same script, so it must not keep a count of its own. */
const nthTask =
  (nth: number, reply: Reply): Script =>
  (_task, n) =>
    n === nth ? reply : undefined;
const onType =
  (type: Task["type"], reply: Reply): Script =>
  (task) =>
    task.type === type ? reply : undefined;

const seq = (...steps: Json[]): JsonObject => ({ steps });
const run = (command: string, more: JsonObject = {}): JsonObject => ({
  tool: "execute_command",
  arguments: { command },
  ...more,
});
const step = (
  tool: string,
  args: JsonObject,
  more: JsonObject = {}
): JsonObject => ({ tool, arguments: args, ...more });
const wait = (seconds?: number): JsonObject => ({
  type: "wait",
  ...(seconds === undefined ? {} : { wait_time: seconds }),
});

const at = { x: 1, y: 70, z: 2 };
const setBlock = { action: "set_block", ...at, block_id: "stone" };

// ── batch ──────────────────────────────────────────────────────────────────

const many = (count: number, text = "say"): string[] =>
  Array.from({ length: count }, (_, i) => `${text} ${i}`);

const batchCases: Case[] = [
  ok("batch", { commands: ["say hi"] }),
  ok("batch", { commands: ["say a", "say b", "time set 5"], other: 1 }),
  ok("batch", { commands: many(25) }),
  ok("batch", { commands: many(26) }),
  ok("batch", { commands: ["/say with a slash", "  say spaced  "] }),
  ok("batch", {
    commands: ['say "é" 😀 \\ \u2028 \u0001\b\f\t\u007f', "say \r\n"],
  }),
  fails("batch", { commands: [""] }),
  fails("batch", { commands: ["say a", "", "say b"] }),
  fails("batch", { commands: ["say a", "", "say b"], stop_on_error: true }),
  fails("batch", { commands: ["", ...many(40)], stop_on_error: false }),
  fails(
    "batch",
    { commands: ["say a", "say b", "say c"] },
    {
      script: (task, _n, same) =>
        task.id === "job" && same === 1
          ? refuse("Unknown block: x")
          : undefined,
    }
  ),
  // The bounding box of every absolute position.
  ok("batch", {
    commands: ["setblock 0 64 0 stone", "fill 5 60 -5 9 61 -9 dirt"],
  }),
  ok("batch", { commands: ["clone 0 60 0 5 65 5 100 70 -100"] }),
  ok("batch", { commands: ["summon pig 5.5 64.9 -5.5"] }),
  ok("batch", { commands: ["structure load house 7 8 9 90_degrees"] }),
  ok("batch", { commands: ["SETBLOCK 1 2 3 stone", "/Fill 1 2 3 4 5 6 air"] }),
  ok("batch", { commands: ["\u00a0 setblock\u30001\t2\u20283 stone"] }),
  ok("batch", { commands: ["setbloc\u212a 1 2 3 stone"] }),
  ok("batch", { commands: ["setblock -0 -0.5 -1.0 stone"] }),
  ok(
    "batch",
    { commands: ["setblock 1e3 2 3 stone", "fill 1 2 3 4 5"] },
    { expect: "same" }
  ),
  ok(
    "batch",
    { commands: ["setblock ~ ~ ~ stone", "setblock 1 ~1 2 stone"] },
    { expect: "same" }
  ),
  ok(
    "batch",
    { commands: ["setblock 1. .5 3 stone", "summon pig @p"] },
    { expect: "same" }
  ),
  ok("batch", { commands: [`setblock ${"9".repeat(30)} 2 3 stone`] }),
  ok(
    "batch",
    { commands: [`setblock ${"9".repeat(400)} 2 3 stone`] },
    { expect: "same" }
  ),
  ok(
    "batch",
    { commands: ["fill 1 2 3 ~ ~ ~ stone", "fill ~ ~ ~ 7 8 9 air"] },
    { expect: "same" }
  ),
  fails(
    "batch",
    { commands: ["constructor"] },
    { known: ["namedLikeAnObjectMember"] }
  ),
  fails(
    "batch",
    { commands: ["setblock 1 2 3 stone", "", "say x"], stop_on_error: true },
    {}
  ),
  // The area is refused, or never confirmed as loaded.
  ok(
    "batch",
    { commands: ["setblock 1 2 3 stone"] },
    { script: nthTask(0, refuse("Too many ticking areas")) }
  ),
  ok(
    "batch",
    { commands: ["setblock 1 2 3 stone"] },
    { script: onType("blockQueryOp", { data: { loaded: false } }) }
  ),
  // The job is refused.
  fails(
    "batch",
    { commands: ["say a"] },
    { script: nthTask(0, refuse("JOB_CAPACITY")) }
  ),
  fails(
    "batch",
    { commands: ["say a"] },
    { script: nthTask(1, refuse("JOB_CAPACITY")) }
  ),
  fails(
    "batch",
    { commands: ["setblock 1 2 3 stone"] },
    { script: onType("jobOp", refuse("JOB_CAPACITY")) }
  ),
  ...[0, 1, 2].map((n) =>
    fails(
      "batch",
      { commands: ["say a"] },
      {
        script: (task, _n, same) =>
          task.type === "jobOp" && same === n
            ? {
                ...refuse("Batch interrupted"),
                notStarted: true,
              }
            : undefined,
      }
    )
  ),
  ...[0, 1, 2].map((n) =>
    fails(
      "batch",
      { commands: ["say a"] },
      {
        script: (task, _n, same) =>
          task.type === "jobOp" && same === n
            ? { statusCode: 0, detailUnavailable: true }
            : undefined,
      }
    )
  ),
  fails(
    "batch",
    { commands: ["say a"] },
    { script: nthTask(0, { data: null }), known: ["malformedReply"] }
  ),
  ...invalid(
    "batch",
    {},
    { commands: [] },
    { commands: "say hi" },
    { commands: [1] },
    { commands: [null] },
    { commands: ["a"], stop_on_error: "true" },
    { commands: many(1001) },
    { commands: ["x".repeat(8193)] },
    { commands: ["😀".repeat(8193)] }
  ),
  // The schema counts these as 4,097 characters, but a job as twice as many.
  fails("batch", { commands: ["😀".repeat(4097)] }),
  fails("batch", { commands: ["setblock 1 2 3 a", "😀".repeat(8192)] }),
  ok("batch", { commands: ["😀".repeat(4096)] }),
];

/** These need several tasks to hand over their commands. */
const pagedCases: Case[] = [
  ok("batch", { commands: many(512) }, { manyLooks: true }),
  ok("batch", { commands: many(513) }, { manyLooks: true }),
  ok("batch", { commands: many(1000) }, { manyLooks: true }),
  // Exactly as much as one page holds, and one letter more.
  ok(
    "batch",
    { commands: Array.from({ length: 9 }, () => "x".repeat(7370)) },
    { manyLooks: true }
  ),
  ok(
    "batch",
    { commands: Array.from({ length: 9 }, () => `"${"é".repeat(7371)}`) },
    { manyLooks: true }
  ),
  fails(
    "batch",
    { commands: [...many(600), "", ...many(300)], stop_on_error: true },
    { manyLooks: true }
  ),
  fails(
    "batch",
    {
      commands: Array.from({ length: 200 }, (_, i) => (i % 3 ? "say" : "")),
    },
    { manyLooks: true }
  ),
];
const oldJobCases: Case[] = [
  ok("batch", { commands: ["say a", "say b"] }, { manyLooks: true }),
  ok("batch", { commands: many(30) }, { manyLooks: true }),
  fails(
    "batch",
    { commands: ["say a", "", "say b"], stop_on_error: true },
    { manyLooks: true }
  ),
  fails("batch", { commands: ["say a", "", "say b"] }, { manyLooks: true }),
  ok("batch", { commands: ["setblock 1 2 3 stone"] }, { manyLooks: true }),
  ok("batch", { commands: many(600) }, { manyLooks: true }),
  fails(
    "batch",
    { commands: ["say a"] },
    {
      script: (task) =>
        task.type === "jobOp" && task.input.action === "append"
          ? refuse("JOB_NOT_FOUND")
          : undefined,
    }
  ),
  ok(
    "batch",
    { commands: ["say a"] },
    {
      script: (task, _n, same) =>
        task.type === "jobOp" && task.input.action === "append" && same < 4
          ? refuse("BACKPRESSURE")
          : undefined,
      manyLooks: true,
    }
  ),
];

// ── system ─────────────────────────────────────────────────────────────────

const score = (action: string, more: JsonObject = {}): JsonObject => ({
  category: "scoreboard",
  action,
  ...more,
});
const screen = (action: string, more: JsonObject = {}): JsonObject => ({
  category: "screen",
  action,
  ...more,
});
const kills = { objective_id: "kills" };

const systemCases: Case[] = [
  ok("system", score("list_objectives")),
  ok("system", score("create_objective", { objective_id: "deaths" })),
  ok(
    "system",
    score("create_objective", { objective_id: "a", display_name: 'A "b" é' })
  ),
  ok(
    "system",
    score("create_objective", { objective_id: "b", display_name: "" })
  ),
  ok("system", score("list_objectives")),
  ok("system", score("get_score", kills)),
  ok("system", score("get_score", { ...kills, player_name: "Ann Lee" })),
  ok("system", score("get_score", { ...kills, player_name: "" })),
  fails("system", score("get_score", { objective_id: 'no "such" \\ one' })),
  ...["set_score", "add_score", "remove_score"].flatMap((action) =>
    [5, -3, 0, 2.5, 1e21, 1e-7].map((n) =>
      ok("system", score(action, { ...kills, score: n, player_name: "Gaby" }))
    )
  ),
  ok("system", score("set_score", { ...kills, score: 1 })),
  ok("system", score("get_all_scores")),
  ok("system", score("get_all_scores", { player_name: "Nobody 😀" })),
  ok("system", score("reset_score")),
  ok("system", score("reset_score", { ...kills, player_name: "Ann Lee" })),
  ok("system", score("reset_score", { objective_id: "" })),
  ...["sidebar", "list", "belowname"].flatMap((display_slot) => [
    ok("system", score("set_display", { display_slot })),
    ok("system", score("set_display", { display_slot, ...kills })),
    ok(
      "system",
      score("set_display", { display_slot, ...kills, sort_order: "ascending" })
    ),
    ok(
      "system",
      score("set_display", { display_slot, sort_order: "descending" })
    ),
  ]),
  ok("system", score("remove_objective", { objective_id: "deaths" })),
  ok("system", screen("show_title", { title: "Hi" })),
  ok("system", screen("show_title", { title: 'é "q" \\ \n 😀', subtitle: "" })),
  ok(
    "system",
    screen("show_title", {
      title: "Hi",
      subtitle: "there",
      fade_in: 0,
      stay: 12.5,
      fade_out: -0.4,
      player_name: "Ann Lee",
    })
  ),
  ok("system", screen("update_subtitle", { subtitle: "s" })),
  ok("system", screen("show_action_bar", { message: "@a {}" })),
  ok(
    "system",
    screen("set_title_duration", { fade_in: 0, stay: 2.5, fade_out: 1e21 })
  ),
  ...["clear_title", "reset_title", "check_screen_valid"].flatMap((action) => [
    ok("system", screen(action)),
    ok("system", screen(action, { player_name: 'a"b\\c' })),
    fails("system", screen(action, { player_name: "Nobody" })),
  ]),
  // Refused, garbled and missing answers.
  ...[
    score("list_objectives"),
    score("get_score", kills),
    score("get_all_scores"),
  ].flatMap((args) => [
    fails("system", args, {
      script: onType("scoreboardOp", refuse("Objective not found")),
    }),
    fails("system", args, { script: onType("scoreboardOp", { data: null }) }),
    fails("system", args, {
      script: onType("scoreboardOp", { data: null, statusMessage: "why" }),
    }),
    {
      ...fails("system", args, {
        script: onType("scoreboardOp", { data: {} }),
        known: ["malformedReply"],
      }),
      expect: "same" as const,
    },
  ]),
  ...[0, 1, 2].map((n) =>
    fails("system", screen("show_title", { title: "a", subtitle: "b" }), {
      script: nthTask(n, refuse("No targets matched selector")),
    })
  ),
  fails("system", score("create_objective", { objective_id: "x" }), {
    script: nthTask(0, refuse("Syntax error: unexpected")),
  }),
  ...invalid(
    "system",
    {},
    { category: "screen" },
    { category: "scoreboard", action: "show_title", title: "x" },
    { category: "nope", action: "get_score" },
    score("nope"),
    score("list_objectives", { player_name: "Gaby" }),
    score("create_objective"),
    score("create_objective", { objective_id: "" }),
    score("set_score", kills),
    score("set_score", { ...kills, score: "5" }),
    score("set_display"),
    score("set_display", { display_slot: "tab" }),
    score("set_display", { display_slot: "list", sort_order: "up" }),
    screen("show_title"),
    screen("show_title", { title: "" }),
    screen("show_title", { title: "a", stay: null }),
    screen("update_subtitle", { subtitle: "" }),
    screen("set_title_duration", { fade_in: 1, stay: 1 }),
    screen("clear_title", { title: "a" })
  ),
  // Its own sequences, whose steps give the category as their type or beside it.
  ok("system", {
    category: "sequence",
    action: "anything",
    steps: [
      { type: "screen", action: "show_title", title: "a", wait_time: 0.2 },
      { type: "x", category: "screen", action: "clear_title" },
      { type: "scoreboard", category: "screen", action: "reset_title" },
      {
        type: "scoreboard",
        category: "scoreboard",
        ...score("get_all_scores"),
      },
      { type: "wait\n", ...score("list_objectives") },
      wait(0.1),
    ],
  }),
  fails("system", {
    category: "sequence",
    action: "",
    steps: [
      { type: "screen", action: "clear_title", player_name: "Nobody" },
      { type: "screen", action: "clear_title" },
    ],
  }),
  ...invalid(
    "system",
    { category: "sequence", steps: [wait(0)] },
    { category: "sequence", action: "a" },
    { category: "sequence", action: "a", steps: [] },
    ...[
      { type: "wait", action: "clear_title", category: "screen" },
      { type: "x", action: "clear_title" },
      { type: "", action: "clear_title", category: "screen" },
      { action: "clear_title", category: "screen" },
      { type: "screen", action: "get_score", objective_id: "a" },
      { type: "screen", action: "clear_title", retry_count: 0 },
      { type: "x", category: "sequence", action: "a", steps: [wait(0)] },
      { type: "sequence", action: "a", steps: [wait(0)] },
    ].map((bad) => ({
      category: "sequence",
      action: "a",
      steps: [wait(0), bad],
    }))
  ),
];

const nobodyCases: Case[] = [
  fails("system", score("get_score", kills)),
  ok("system", score("get_score", { ...kills, player_name: "Gaby" })),
  fails("system", screen("clear_title")),
  fails("system", screen("clear_title", { player_name: "Gaby" })),
  ok("system", score("list_objectives")),
  fails("camera", { action: "reset", all_players: true }),
  fails("camera", { action: "reset", player_name: "Gaby" }),
  fails("player", {
    action: "sequence",
    steps: [{ type: "list_all_players" }],
  }),
  fails("player", {
    action: "sequence",
    player_name: "Gaby",
    steps: [{ type: "list_all_players" }],
  }),
  ok("sequence", seq(step("player", { action: "list_all_players" }))),
];

// ── camera ─────────────────────────────────────────────────────────────────

const gaby = { player_name: "Gaby" };
const both = { players: ["Gaby", "Ann Lee"] };
const point = { x: 1.5, y: 70, z: -2 };
const shots = (list: Json[], more: JsonObject = {}): JsonObject => ({
  action: "sequence",
  shots: list,
  ...gaby,
  ...more,
});

const cameraCases: Case[] = [
  ok("camera", { action: "move_to", ...point, ...gaby }),
  ok("camera", { action: "move_to", ...point, player_name: 'a"b\\c' }),
  ok("camera", { action: "move_to", ...point, players: ["Gaby", "Gaby"] }),
  ok("camera", { action: "move_to", ...point, all_players: true }),
  ok("camera", {
    action: "move_to",
    ...point,
    ...gaby,
    look_at_x: 0,
    look_at_y: 64.25,
    look_at_z: 1e-7,
  }),
  ok("camera", { action: "move_to", ...point, ...gaby, entity: "@e[c=1]" }),
  ok("camera", { action: "move_to", ...point, ...gaby, pitch: -90, yaw: 180 }),
  ...["linear", "smooth", "bounce", "elastic"].map((easing) =>
    ok("camera", {
      action: "smooth_move",
      ...point,
      ...gaby,
      easing,
      duration: 0.1,
      auto_clear: false,
    })
  ),
  ok("camera", {
    action: "track_entity",
    entity: "@p",
    ...gaby,
    auto_clear: false,
  }),
  ok("camera", {
    action: "track_entity",
    entity: "@p",
    ...point,
    ...both,
    auto_clear: false,
  }),
  ok("camera", { action: "fade", ...gaby }),
  ...["black", "white", "red", "green", "blue"].map((color) =>
    ok("camera", {
      action: "fade",
      ...gaby,
      color,
      fade_in: 0,
      fade_hold: 0.5,
      fade_out: 60,
    })
  ),
  ok("camera", { action: "reset", ...both }),
  ...[
    "first_person",
    "third_person",
    "front_view",
    "enable_movement",
    "disable_movement",
    "enable_camera_control",
    "disable_camera_control",
  ].map((mode) => ok("camera", { action: "set_mode", mode, ...gaby })),
  fails("camera", { action: "reset", player_name: "Nobody" }),
  fails("camera", { action: "reset", player_name: "😀".repeat(64) }),
  fails("camera", { action: "reset", players: ["Gaby", "No", "One, two"] }),
  // The first player's command fails, so the second gets none.
  fails(
    "camera",
    { action: "reset", ...both },
    { script: nthTask(0, refuse("No targets matched")) }
  ),
  fails(
    "camera",
    { action: "reset", ...both },
    { script: nthTask(1, { data: { successCount: 0 } }) }
  ),
  ...invalid(
    "camera",
    {},
    { action: "reset" },
    { action: "reset", ...gaby, players: ["Gaby"] },
    { action: "reset", ...gaby, all_players: true },
    { action: "reset", all_players: false },
    { action: "reset", players: [] },
    { action: "reset", players: Array.from({ length: 101 }, () => "a") },
    { action: "reset", players: "Gaby" },
    { action: "reset", players: ["Gaby", "@a"] },
    { action: "reset", players: ["Gaby", 1] },
    { action: "reset", player_name: "@a" },
    { action: "reset", player_name: "" },
    { action: "reset", player_name: "a\nb" },
    { action: "reset", player_name: "a\u0000b" },
    { action: "reset", player_name: "x".repeat(65) },
    { action: "reset", player_name: "😀".repeat(65) },
    { action: "reset", ...gaby, mode: "first_person" },
    { action: "reset", ...gaby, auto_clear: true },
    { action: "set_mode", ...gaby },
    { action: "set_mode", ...gaby, mode: "nope" },
    { action: "move_to", ...gaby, x: 1, y: 2 },
    { action: "move_to", ...gaby, ...point, y: 320.5 },
    { action: "move_to", ...gaby, ...point, x: 30_000_001 },
    { action: "move_to", ...gaby, ...point, duration: 1 },
    { action: "move_to", ...gaby, ...point, look_at_x: 1, look_at_y: 2 },
    { action: "move_to", ...gaby, ...point, pitch: 1 },
    { action: "move_to", ...gaby, ...point, yaw: 1 },
    { action: "move_to", ...gaby, ...point, pitch: 1, yaw: 1, entity: "@p" },
    { action: "move_to", ...gaby, ...point, pitch: 91, yaw: 1 },
    { action: "move_to", ...gaby, ...point, entity: "" },
    { action: "move_to", ...gaby, ...point, entity: "a\rb" },
    { action: "move_to", ...gaby, ...point, entity: "x".repeat(513) },
    { action: "smooth_move", ...gaby, ...point, duration: 0.05 },
    { action: "smooth_move", ...gaby, ...point, easing: "in" },
    { action: "track_entity", ...gaby },
    { action: "track_entity", ...gaby, entity: "@p", x: 1 },
    { action: "track_entity", ...gaby, entity: "@p", pitch: 1, yaw: 1 },
    { action: "fade", ...gaby, color: "pink" },
    { action: "fade", ...gaby, fade_in: 61 },
    shots([]),
    shots(Array.from({ length: 101 }, () => ({ type: "reset" }))),
    shots([{ type: "sequence", shots: [] }]),
    shots([
      { type: "reset" },
      { type: "smooth_move", ...point, auto_clear: true },
    ]),
    shots([{ type: "wait", wait_time: 61 }]),
    shots([{ type: "reset", ...gaby }]),
    { action: "sequence", ...gaby }
  ),
  ok("camera", { action: "reset", player_name: "Gaby" }),
  ok(
    "camera",
    shots([
      { type: "move_to", ...point },
      { type: "wait", wait_time: 0.2 },
      { type: "smooth_move", ...point, duration: 0.3 },
      { type: "fade", fade_in: 0.1, fade_hold: 0, fade_out: 0.1 },
      { type: "set_mode", mode: "disable_movement" },
      { type: "track_entity", entity: "@p", duration: 0.1 },
      { type: "reset" },
    ])
  ),
  ok("camera", shots([{ type: "reset" }], { auto_clear: false })),
  ok("camera", {
    ...shots([{ type: "reset" }, { type: "wait" }]),
    player_name: "Ann Lee",
  }),
  fails("camera", shots([{ type: "reset" }, { type: "reset" }]), {
    script: nthTask(0, refuse("No such player")),
  }),
  fails("camera", shots([{ type: "reset" }]), {
    script: nthTask(1, refuse("cannot clear")),
  }),
  fails("camera", shots([{ type: "reset" }], { auto_clear: false }), {
    script: nthTask(0, refuse("No such player")),
  }),
  fails("camera", shots([{ type: "reset" }]), {
    script: (_task, n) => (n < 2 ? refuse("cannot clear") : undefined),
  }),
];

/** Animations are cleared some time after their call, unless a newer one has the camera. */
const animate = (
  seconds: number,
  targets: JsonObject,
  more: Partial<Case> = {}
): Case =>
  ok(
    "camera",
    { action: "smooth_move", ...point, ...targets, duration: seconds },
    { watch: 1300, known: ["clearedAtOnce"], ...more }
  );
const smooth = (seconds: number, targets: JsonObject): JsonObject =>
  step("camera", {
    action: "smooth_move",
    ...point,
    ...targets,
    duration: seconds,
  });
const timedCameraCases: Case[] = [
  animate(0.2, both),
  animate(0.1, gaby),
  animate(0.1, { all_players: true }),
  animate(0.1, gaby, { script: nthTask(1, refuse("cannot clear")) }),
  // The timer of an earlier step runs while the sequence goes on.
  ok("sequence", seq(smooth(0.1, gaby), wait(1))),
  ok("sequence", seq(smooth(0.1, both), wait(1)), {
    script: nthTask(2, refuse("cannot clear")),
  }),
  // Newer steps take over two of the four players, and then one camera twice.
  ok(
    "sequence",
    seq(
      smooth(0.5, { all_players: true }),
      step("camera", { action: "move_to", ...point, ...both }),
      wait(1.4)
    )
  ),
  ok("sequence", seq(smooth(0.3, gaby), smooth(0.6, gaby), wait(1.5))),
  ok(
    "sequence",
    seq(
      smooth(0.2, both),
      step("camera", { action: "set_mode", mode: "first_person", ...gaby }),
      run("a", { wait_time: 1.2 }),
      wait(0)
    )
  ),
  fails("sequence", seq(smooth(0.2, gaby), run("a"), wait(1.2)), {
    script: nthTask(1, refuse("no")),
    watch: 1300,
    known: ["clearedAtOnce"],
  }),
];

/** A second call takes cameras over while a sequence of the first one runs. */
async function compareOvertaking({ ts, blood }: Pair): Promise<void> {
  const long = shots(
    [
      { type: "reset" },
      { type: "wait", wait_time: 0.6 },
      { type: "reset" },
      { type: "reset" },
    ],
    { players: ["Gaby", "Ann Lee"] }
  );
  delete long["player_name"];
  for (const taken of [["Gaby"], ["Gaby", "Ann Lee"]]) {
    const play = async (side: Side) => {
      side.pack.seen.length = 0;
      side.pack.world.begin(undefined);
      const use = (args: JsonObject) =>
        rpc(
          side,
          "tools/call",
          `"name":"camera","arguments":${JSON.stringify(args)},`
        );
      const first = use(long);
      await Bun.sleep(300);
      const second = await use({ action: "move_to", ...point, players: taken });
      const results = [await first, second].map(
        (r) => (r as JsonObject)["structuredContent"]!
      );
      const ids = new Set(side.pack.seen.map(({ task }) => task.id));
      return {
        results: settleValues(results, ids, 0, []),
        commands: side.pack.seen.map(({ task }) =>
          task.type === "cmd" ? task.cmd : task.type
        ),
      };
    };
    await compareRuns(`camera taken over for ${taken.length}`, play, [
      ts,
      blood,
    ]);
  }
}

/** Compares something other than a single call. */
async function compareRuns(
  name: string,
  play: (side: Side) => Promise<unknown>,
  sides: [Side, Side]
): Promise<void> {
  try {
    const [a, b] = await Promise.all(sides.map(play));
    assert.deepEqual(b, a);
    console.log(`${name}: 1/1 match`);
  } catch (error) {
    fail(`${name}\n${String(error).slice(0, 2500)}`);
  }
}

// ── Sequences ──────────────────────────────────────────────────────────────

/** One step for each tool, as `arguments` and with its type inline. */
const everyTool: Array<[string, JsonObject, string?]> = [
  ["execute_command", { command: "say hi" }],
  ["world", { action: "set_time", time: 6000 }, "action"],
  ["world", { action: "get_time" }, "action"],
  ["world", { action: "send_message", message: "a", target: "Gaby" }, "action"],
  ["effects", { op: "add", player: "Gaby", effect: "speed" }, "op"],
  ["sounds", { op: "play_world", sound: "a", ...at }, "op"],
  ["blocks", setBlock, "action"],
  ["blocks", { action: "get_top_solid_block", x: 3, z: 4 }, "action"],
  ["block_query", { op: "get", x: 3, y: 70, z: 4 }, "op"],
  ["block_query", { op: "get_many", locations: [at] }, "op"],
  ["entities", { op: "count", closest: 1 }, "op"],
  ["biome", { op: "get", ...at }, "op"],
  ["player", { action: "get_location", player_name: "Ann Lee" }, "action"],
  ["player", { action: "give_item", item_id: "dirt", amount: 3 }, "action"],
  ["persistent_data", { op: "set", scope: "world", key: "k", value: 1 }, "op"],
  ["persistent_data", { op: "get", scope: "world", key: "k" }, "op"],
  ["build_shape", { shape: "line", action: "describe" }, "action"],
  ["system", screen("clear_title"), "action"],
  ["camera", { action: "reset", ...gaby }, "action"],
  ["batch", { commands: ["say a", "say b"] }],
];
const inline = ([tool, args, key]: (typeof everyTool)[number]): JsonObject => {
  const { [key ?? ""]: kind, ...rest } = args;
  return { tool, type: kind ?? "execute", ...rest };
};

const pictures = step("scan", {
  action: "inspect",
  bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 5, y: 72, z: 5 } },
  render: { views: ["top", "iso_ne"] },
});
const look = step("look", {
  ...point,
  yaw: 45,
  pitch: 10,
});

const stepCases: Case[] = [
  ...everyTool.map(([tool, args]) => ok("sequence", seq(step(tool, args)))),
  ...everyTool.map((entry) => ok("sequence", seq(inline(entry)))),
  ok("sequence", {
    ...seq(...everyTool.map(([tool, args]) => step(tool, args))),
    description: "everything",
  }),
  ok(
    "sequence",
    seq({
      tool: "build_shape",
      type: "execute",
      shape: "line",
      params: { x1: 0, y1: 64, z1: 0, x2: 3, y2: 64, z2: 0 },
    })
  ),
  ok("sequence", seq({ tool: "execute_command", type: "x", command: "say" })),
  ok("sequence", seq(step("execute_command", { command: "say", extra: 1 }))),
  ok("sequence", seq({ tool: "world", type: "get_day", action: "nope" })),
  // Pictures keep their place among the results. The second case has more than four.
  ok("sequence", seq(run("say a"), pictures, run("say b"), look)),
  ok("sequence", seq(pictures, look, pictures, pictures)),
  // Waits.
  ok("sequence", seq(wait())),
  ok("sequence", seq(wait(0), wait(0.25))),
  ok("sequence", seq({ ...wait(0.1), on_error: "retry", retry_count: 2 })),
  ok("sequence", seq(run("say a", { wait_time: 0.6 }), run("say b"))),
  ok("sequence", seq(run("say a"), wait(0.5), run("say b", { wait_time: 9 }))),
  // Failures.
  ...(["stop", "continue", "retry"] as const).flatMap((on_error) => [
    fails("sequence", seq(run("say a", { on_error }), run("say b"), run("c")), {
      script: nthTask(0, refuse("Unknown item: x")),
    }),
    fails("sequence", seq(run("say a"), run("say b", { on_error }), run("c")), {
      script: nthTask(1, { data: { successCount: 0 } }),
    }),
    fails(
      "sequence",
      seq(run("a", { on_error, wait_time: 0.5 }), run("b", { on_error })),
      { script: () => refuse("player Gaby is not connected") }
    ),
  ]),
  fails("sequence", seq(run("a", { on_error: "retry" }), run("b")), {
    script: nthTask(0, { ...refuse("interrupted"), notStarted: true }),
  }),
  fails(
    "sequence",
    seq(run("a", { on_error: "retry" }), run("b", { on_error: "continue" })),
    { script: nthTask(0, { statusCode: 0, detailUnavailable: true }) }
  ),
  fails(
    "sequence",
    seq(
      step("block_query", { op: "get", ...at }, { on_error: "continue" }),
      step("batch", { commands: ["a", ""] }, { on_error: "retry" })
    )
  ),
  fails(
    "sequence",
    seq(step("world", { action: "send_message", message: "x" })),
    {
      script: nthTask(0, refuse("")),
    }
  ),
  // Long messages.
  ok(
    "sequence",
    seq(...Array.from({ length: 100 }, (_, i) => run(`say ${i}`)))
  ),
  ok("sequence", seq(run("a"), run("b"), run("c")), {
    script: () => ({ statusCode: 0, statusMessage: "x".repeat(2040) }),
  }),
  ok("sequence", seq(run("a"), run("b")), {
    script: () => ({ statusCode: 0, statusMessage: `${"é".repeat(4085)}😀b` }),
  }),
  ok("sequence", seq(run("a"), run("b")), {
    script: () => ({ statusCode: 0, statusMessage: `${"é".repeat(4086)}😀b` }),
    known: ["halfCharacter"],
  }),
  // Too much for the 31 MiB that one sequence keeps.
  ok("sequence", seq(run("a"), run("b"), run("c"), run("d")), {
    script: (_task, n) =>
      n === 3
        ? undefined
        : { statusCode: 0, statusMessage: `${n}${"x".repeat(7_000_000)}` },
  }),
];

const refusedCases: Case[] = [
  ...invalid(
    "sequence",
    {},
    { steps: [] },
    { steps: Array.from({ length: 101 }, () => wait(0)) },
    { steps: {} },
    { steps: [wait(0)], extra: 1 },
    { steps: [wait(0)], description: 5 },
    seq(1),
    seq(null),
    seq({}),
    seq({ type: "get_time" }),
    seq({ tool: "world" }),
    seq({ tool: "", type: "get_time" }),
    seq({ tool: "world", type: "" }),
    seq({ tool: "world", type: 5 }),
    seq({ tool: "world", type: "wait" }),
    seq({ type: "wait", arguments: {} }),
    seq({ tool: "world", arguments: [] }),
    seq({ tool: "world", arguments: null }),
    seq({ tool: "world", arguments: "x" }),
    seq({ tool: "world", type: "get_time", arguments: {} }),
    seq({ tool: "world", arguments: { action: "get_time" }, time: 1 }),
    seq(wait(-1)),
    seq(wait(60.5)),
    seq(run("a", { on_error: "ignore" })),
    seq(run("a", { retry_count: 11 })),
    seq(run("a", { retry_count: 1.5 })),
    seq(run("a", { wait_time: "1" })),
    seq({ tool: "world", type: "get_time", wait_time: null })
  ),
  // One bad step among good ones: nothing may run.
  ...[
    step("world", { action: "set_time" }),
    step("world", { action: "set_time", time: -1 }),
    step("blocks", { ...setBlock, y: 400 }),
    step("blocks", {}),
    step("execute_command", {}),
    step("look", { fov: 1 }),
    step("scan", {}),
    step("persistent_data", { op: "get" }),
    step("batch", { commands: [] }),
    step("camera", { action: "reset" }),
    step("system", { category: "screen", action: "show_title" }),
    step("entities", { op: "count" }),
    step("biome", { op: "locate" }),
    step("build_shape", { shape: "cube" }),
    { tool: "persistent_data", type: "get", scope: "world" },
    { tool: "look", type: "sequence", fov: 1 },
    { tool: "world", type: "set_time", time: "noon" },
    { tool: "effects", type: "clear" },
  ].map((bad) => fails("sequence", seq(run("say a"), wait(0), bad, run("b")))),
  ...[
    step("nope", {}),
    { tool: "embodied_agent", type: "run" },
    { tool: "World", type: "get_time" },
    step("sequence", { steps: [wait(0)] }),
    step("sequence", {}),
    step("world", { action: "sequence", steps: [{ type: "get_time" }] }),
    step("camera", { action: "sequence", shots: [], ...gaby }),
    step("system", { category: "sequence", action: "a", steps: [] }),
    step("execute_command", { command: "a", category: "sequence" }),
    { tool: "blocks", type: "sequence", steps: [] },
  ].map((bad) => fails("sequence", seq(run("say a"), bad))),
  // The first problem counts.
  fails("sequence", seq(step("nope", {}), step("world", {}))),
  fails("sequence", seq(step("world", {}), step("nope", {}))),
];

/** The first step fails, so TypeScript runs none of the steps that Blood lacks. */
const unsupportedCases: Case[] = [
  step("agent", { action: "list" }),
  step("agent_goal", { action: "list" }),
  step("jobs", { action: "capabilities" }),
  step("schematic", {
    action: "discard_checkpoint",
    checkpoint_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  }),
  step("minecraft_wiki", { action: "search", query: "a" }),
  step("player", { action: "get_info", agent: "a" }),
  step("player", { action: "get_info", agent_id: "a" }),
  step("block_query", { op: "read", bounds: { min: at, max: at } }),
  step("scan", {
    action: "inspect",
    bounds: { min: at, max: at },
    render: { format: "plans" },
  }),
  step("entities", { op: "spawn", entityType: "pig", count: 1, ...at }),
].map((bad) => ({
  tool: "sequence",
  args: seq(run("say a"), bad),
  expect: "same" as const,
  script: nthTask(0, refuse("no")),
  known: ["unsupported"],
}));
unsupportedCases.push(
  ...[
    { steps: [{ type: "get_info", agent: "a" }] },
    { steps: [wait(0)], agent_id: "a" },
  ].map((args): Case => ({
    tool: "player",
    args: { action: "sequence", ...args },
    expect: "same",
    known: ["unsupported"],
  }))
);

/** The `sequence` actions of the tools. */
const own = (tool: string, steps: Json[], more: JsonObject = {}): JsonObject =>
  tool === "" ? {} : { action: "sequence", steps, ...more };
const ownCases: Case[] = [
  ok(
    "world",
    own("world", [
      { type: "set_time", time: 1000, wait_time: 0.4 },
      { type: "get_time" },
      { type: "get_day" },
      { type: "set_weather", weather: "rain", duration: 5 },
      { type: "get_weather" },
      { type: "get_players" },
      wait(0.1),
      { type: "send_message", message: "hi" },
      { type: "send_message", message: "hi", target: "Gaby" },
    ])
  ),
  fails(
    "world",
    own("world", [
      { type: "set_time", time: 1, on_error: "continue" },
      { type: "set_time", time: 2, on_error: "retry", retry_count: 1 },
      { type: "get_day" },
    ]),
    { script: () => refuse("permission denied") }
  ),
  ok(
    "blocks",
    own("blocks", [
      { type: "set_block", ...at, block_id: "stone" },
      { type: "set_block", ...at, block_id: "a:B".toLowerCase(), mode: "keep" },
      {
        type: "fill_area",
        ...at,
        x2: 3,
        y2: 71,
        z2: 0,
        block_id: "glass",
        states: { a: 1 },
        mode: "hollow",
        wait_time: 0.2,
      },
      { type: "get_top_solid_block" },
      { type: "get_top_solid_block", x: 3, z: 4, y: 80 },
      wait(0),
    ])
  ),
  fails(
    "blocks",
    own("blocks", [
      { type: "get_top_solid_block", on_error: "continue" },
      { type: "get_top_solid_block" },
      { type: "set_block", ...at, block_id: "stone" },
    ]),
    { script: onType("dimQuery", { data: null }) }
  ),
  ok(
    "player",
    own("player", [
      { type: "get_info" },
      { type: "get_location", player_name: "Ann Lee" },
      { type: "teleport", ...at, y_rot: 5, wait_time: 0.1 },
      { type: "face", face_direction: "east" },
      { type: "send_message", message: "a" },
      { type: "give_item", item_id: "dirt", can_destroy: ["stone"] },
      { type: "set_gamemode" },
      { type: "check_tag", tag: "vip" },
      { type: "list_all_players" },
      wait(0),
    ])
  ),
  ok(
    "player",
    own("player", [{ type: "get_info" }, { type: "get_info", ...gaby }], {
      player_name: "Ann Lee",
    })
  ),
  ok("player", own("player", [{ type: "get_info" }], { player_name: "" })),
  fails(
    "player",
    own("player", [{ type: "get_info" }], { player_name: "Nobody" })
  ),
  fails(
    "player",
    own("player", [
      { type: "get_info", player_name: "Nobody" },
      { type: "get_info" },
    ])
  ),
  ...["world", "blocks", "player"].flatMap((tool) =>
    invalid(
      tool,
      { action: "sequence" },
      own(tool, []),
      own(tool, [1]),
      own(tool, [{}]),
      own(tool, [{ type: "nope" }]),
      own(tool, [{ type: "sequence", steps: [wait(0)] }]),
      own(tool, [{ ...wait(0), x: 1 }]),
      own(tool, [wait(61)]),
      own(tool, [wait(0)], { extra: 1 }),
      own(
        tool,
        Array.from({ length: 101 }, () => wait(0))
      )
    )
  ),
  ...invalid(
    "world",
    own("world", [{ type: "get_time" }, { type: "set_time" }]),
    own("world", [{ type: "get_time", action: "get_time" }]),
    own("world", [{ type: "get_time", retry_count: 11 }]),
    own("world", [{ type: "get_time" }], { time: 5 })
  ),
  ...invalid(
    "blocks",
    own("blocks", [{ type: "set_block", ...at }]),
    own("blocks", [{ type: "get_top_solid_block", x: 1 }]),
    own("blocks", [
      {
        type: "fill_area",
        x: 0,
        y: 0,
        z: 0,
        x2: 99,
        y2: 99,
        z2: 99,
        block_id: "stone",
      },
    ])
  ),
  ...invalid(
    "player",
    own("player", [{ type: "get_info" }], { player_name: 5 }),
    own("player", [{ type: "give_item" }])
  ),
];

/** What an older pack lacks fails before anything is sent, which may be tried again. */
const oldPackCases: Case[] = [
  fails(
    "sequence",
    seq(
      step(
        "entities",
        {
          op: "group_query",
          group_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
        },
        { on_error: "retry", retry_count: 2 }
      ),
      run("never")
    )
  ),
  ok("blocks", setBlock),
  ok("blocks", { ...setBlock, mode: "replace" }),
  ok("sequence", seq(step("batch", { commands: ["setblock 1 2 3 stone"] }))),
];
const oldModeCases: Case[] = [
  fails("blocks", { ...setBlock, mode: "keep" }),
  fails(
    "blocks",
    own("blocks", [
      { type: "set_block", ...at, block_id: "a", mode: "destroy" },
    ])
  ),
];

const offlineCases: Case[] = [
  fails("batch", { commands: ["say a"] }),
  fails("batch", { commands: ["setblock 1 2 3 stone"] }),
  fails("system", score("list_objectives")),
  fails("system", { category: "sequence", action: "a", steps: [wait(0)] }),
  fails("camera", { action: "reset", ...gaby }),
  fails("camera", { action: "reset", all_players: true }),
  fails("world", own("world", [wait(0)])),
  fails("blocks", own("blocks", [wait(0)])),
  fails("player", own("player", [wait(0)])),
  ok("sequence", seq(wait(0.1))),
  fails(
    "sequence",
    seq(
      step("world", { action: "get_time" }, { on_error: "continue" }),
      step("world", { action: "get_time" }, { on_error: "retry" })
    )
  ),
  fails("sequence", seq(run("say hi")), { known: ["noPortInMessage"] }),
  ...invalid("sequence", { steps: [] }),
];

// ── Lost answers and connections ───────────────────────────────────────────

/** Each takes ten seconds or more, so each runs beside the others. */
const silentCases: Case[] = [
  // Unknown outcomes are never tried again.
  fails("sequence", seq(run("a", { on_error: "retry" }), run("b")), {
    script: nthTask(0, { silent: true }),
  }),
  fails(
    "sequence",
    seq(
      step("world", { action: "set_time", time: 1 }, { on_error: "continue" }),
      run("b")
    ),
    { script: nthTask(0, { silent: true }) }
  ),
  fails(
    "batch",
    { commands: ["say a"] },
    {
      script: nthTask(1, { silent: true }),
    }
  ),
  fails(
    "batch",
    { commands: ["setblock 1 2 3 stone"] },
    {
      script: (task, _n, same) =>
        task.type === "jobOp" && same === 2 ? { silent: true } : undefined,
    }
  ),
  // An area that nobody confirmed is removed all the same.
  ok(
    "batch",
    { commands: ["setblock 1 2 3 stone"] },
    {
      script: nthTask(0, { silent: true }),
    }
  ),
  fails("camera", shots([{ type: "reset" }]), {
    script: nthTask(0, { silent: true }),
  }),
  fails("camera", shots([{ type: "reset" }]), {
    script: nthTask(1, { silent: true }),
  }),
  // The pack stops polling: the next task never leaves the bridge, so it may be tried again.
  ok("sequence", seq(run("a"), run("b", { on_error: "retry" }), run("c")), {
    script: nthTask(0, { pause: 11_200 }),
  }),
  fails("sequence", seq(run("a"), run("b"), run("c")), {
    script: nthTask(0, { pause: 10_600 }),
  }),
  fails(
    "sequence",
    seq(run("a"), run("b", { on_error: "continue" }), run("c")),
    { script: nthTask(0, { pause: 10_600 }) }
  ),
];

const droppedCases: Case[] = [
  // During a step, whose effect is then unknown.
  fails("sequence", seq(run("a", { on_error: "continue" }), run("b")), {
    script: nthTask(0, { drop: true }),
  }),
  fails("sequence", seq(run("a", { on_error: "retry" }), run("b")), {
    script: nthTask(0, { drop: true }),
  }),
  fails("sequence", seq(run("a"), step("world", { action: "get_time" })), {
    script: nthTask(1, { drop: true }),
  }),
  // During a wait, a pause after a step and the pause before another try.
  fails("sequence", seq(run("a"), wait(1), run("b")), {
    script: nthTask(0, { dropAfter: 300 }),
  }),
  fails("sequence", seq(run("a", { wait_time: 1 }), run("b")), {
    script: nthTask(0, { dropAfter: 300 }),
  }),
  fails("sequence", seq({ ...wait(1), on_error: "continue" }, run("b")), {
    script: nthTask(0, { dropAfter: 300 }),
    expect: "same",
  }),
  fails("sequence", seq(run("a"), { ...wait(1), on_error: "continue" }), {
    script: nthTask(0, { dropAfter: 300 }),
  }),
  // The tools' own sequences.
  fails(
    "world",
    own("world", [
      { type: "set_time", time: 1, on_error: "continue" },
      { type: "get_time" },
    ]),
    { script: nthTask(0, { drop: true }) }
  ),
  fails(
    "world",
    own("world", [{ type: "get_time" }, wait(1), { type: "get_time" }]),
    { script: nthTask(0, { dropAfter: 300 }) }
  ),
  fails(
    "player",
    own("player", [{ type: "get_location" }, { type: "get_location" }]),
    { script: nthTask(1, { drop: true }) }
  ),
  fails("system", screen("show_title", { title: "a" }), {
    script: nthTask(1, { drop: true }),
  }),
  // Blocks: while the area is added, while it is checked, and with the write.
  ...[0, 1, 2].flatMap((n) => [
    fails("blocks", setBlock, { script: nthTask(n, { drop: true }) }),
    fails(
      "blocks",
      own("blocks", [
        { type: "set_block", ...at, block_id: "stone", on_error: "continue" },
        { type: "get_top_solid_block" },
      ]),
      { script: nthTask(n, { drop: true }) }
    ),
  ]),
  ok("blocks", setBlock, { script: nthTask(3, { drop: true }) }),
  fails("blocks", setBlock, {
    script: (task) =>
      task.type === "blockQueryOp"
        ? { data: { loaded: false }, dropAfter: 300 }
        : undefined,
  }),
  // Batches, with and without an area.
  ...[0, 1, 2].map((n) =>
    fails(
      "batch",
      { commands: ["say a"] },
      { script: nthTask(n, { drop: true }) }
    )
  ),
  ...[0, 1, 2, 3, 4].map((n) =>
    fails(
      "batch",
      { commands: ["setblock 1 2 3 stone"] },
      {
        script: nthTask(n, { drop: true }),
        known: ["lostBatch"],
      }
    )
  ),
  fails(
    "sequence",
    seq(step("batch", { commands: ["setblock 1 2 3 stone"] }), run("b")),
    { script: nthTask(3, { drop: true }), known: ["lostBatch"] }
  ),
  fails("sequence", seq(step("batch", { commands: ["say a"] }), run("b")), {
    script: nthTask(1, { drop: true }),
  }),
  // Cameras: with a command, during a shot, and while they are cleared.
  fails(
    "camera",
    { action: "reset", ...both },
    {
      script: nthTask(0, { drop: true }),
    }
  ),
  fails("camera", shots([{ type: "reset" }, { type: "wait" }]), {
    script: nthTask(0, { dropAfter: 300 }),
  }),
  fails(
    "camera",
    { ...shots([{ type: "fade" }]), player_name: "Ann Lee", auto_clear: false },
    { script: nthTask(0, { dropAfter: 300 }) }
  ),
  fails("camera", shots([{ type: "reset" }]), {
    script: nthTask(0, { drop: true }),
  }),
  fails("camera", shots([{ type: "reset" }]), {
    script: nthTask(1, { drop: true }),
  }),
  // A lost connection takes the timer with it.
  ok(
    "camera",
    { action: "smooth_move", ...point, ...gaby, duration: 0.3 },
    {
      script: nthTask(0, { dropAfter: 200 }),
      watch: 1500,
      known: ["clearedAtOnce"],
    }
  ),
  ok("sequence", seq(run("still works"))),
];

// ── Generated cases ────────────────────────────────────────────────────────

/** A small seeded generator (mulberry32), so that a seed always gives the same calls. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Calls of the new tools that are fine as they are. */
const newTools: Array<[string, JsonObject]> = [
  ["batch", { commands: ["say a", "", "say b"], stop_on_error: true }],
  ["batch", { commands: ["setblock 1 2 3 stone", "fill 4 5 6 7 8 9 air"] }],
  [
    "system",
    score("create_objective", { objective_id: "o", display_name: "O" }),
  ],
  ["system", score("get_score", { ...kills, ...gaby })],
  ["system", score("set_score", { ...kills, ...gaby, score: 4 })],
  [
    "system",
    score("set_display", {
      ...kills,
      display_slot: "list",
      sort_order: "ascending",
    }),
  ],
  [
    "system",
    screen("show_title", { title: "a", subtitle: "b", stay: 5, ...gaby }),
  ],
  [
    "system",
    screen("set_title_duration", { fade_in: 1, stay: 2, fade_out: 3 }),
  ],
  [
    "system",
    {
      category: "sequence",
      action: "a",
      steps: [{ type: "screen", action: "clear_title" }],
    },
  ],
  ["camera", { action: "move_to", ...point, ...gaby, pitch: 1, yaw: 2 }],
  [
    "camera",
    {
      action: "smooth_move",
      ...point,
      ...both,
      duration: 0.2,
      easing: "linear",
      auto_clear: false,
    },
  ],
  [
    "camera",
    {
      action: "track_entity",
      entity: "@p",
      ...point,
      ...gaby,
      auto_clear: false,
    },
  ],
  ["camera", { action: "fade", ...gaby, fade_in: 1, color: "red" }],
  ["camera", { action: "set_mode", mode: "front_view", all_players: true }],
  ["camera", shots([{ type: "reset" }, { type: "wait", wait_time: 0 }])],
  ["world", own("world", [{ type: "set_time", time: 5 }, wait(0)])],
  ["blocks", own("blocks", [{ type: "get_top_solid_block", x: 1, z: 2 }])],
  ["player", own("player", [{ type: "face", y_rot: 5 }], gaby)],
];
const oddValues: Json[] = [
  null,
  true,
  false,
  "",
  "x",
  "Gaby",
  "wait",
  "sequence",
  "screen",
  "continue",
  0,
  1,
  -1,
  0.05,
  1.5,
  61,
  320,
  321,
  1e21,
  [],
  ["Gaby"],
  [wait(0)],
  {},
  { type: "reset" },
];
const oddKeys = [
  "x",
  "yaw",
  "pitch",
  "entity",
  "look_at_x",
  "duration",
  "auto_clear",
  "all_players",
  "players",
  "player_name",
  "score",
  "title",
  "category",
  "action",
  "type",
  "steps",
  "wait_time",
  "on_error",
  "retry_count",
  "tool",
  "arguments",
  "description",
];

/** Changes one to three members, here or further inside. */
function mutate(
  value: JsonObject,
  next: () => number,
  pick: <T>(list: readonly T[]) => T
): JsonObject {
  const out = structuredClone(value);
  for (let i = Math.ceil(next() * 3); i > 0; i--) {
    let target = out;
    for (;;) {
      const inner = Object.values(target)
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .filter((v): v is JsonObject => !!v && typeof v === "object")
        .filter((v) => !Array.isArray(v));
      if (!inner.length || next() < 0.4) break;
      target = pick(inner);
    }
    const names = Object.keys(target);
    const change = next();
    if (change < 0.25 && names.length) delete target[pick(names)];
    else if (change < 0.75 && names.length)
      target[pick(names)] = structuredClone(pick(oddValues));
    else target[pick(oddKeys)] = structuredClone(pick(oddValues));
  }
  return out;
}

/** Whether a call neither waits long nor leaves a timer that acts during later calls. */
const isQuick = (args: JsonObject) => {
  const text = JSON.stringify(args);
  if (
    /"(?:action|type)":"(?:smooth_move|track_entity)"/.test(text) &&
    !text.includes('"auto_clear":false')
  )
    return false;
  const waits = [
    ...text.matchAll(/"(?:wait_time|duration|fade_\w+)":([\d.]+)/g),
  ];
  return (
    waits.every(([, n]) => Number(n) <= 0.3) || !/"(?:shots|steps)"/.test(text)
  );
};

function mutatedCases(count: number, seed: number): Case[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const out: Case[] = [];
  while (out.length < count) {
    const [tool, args] = pick(newTools);
    const changed = mutate(args, next, pick);
    if (isQuick(changed)) out.push({ tool, args: changed, expect: "same" });
  }
  return out;
}

/** Sequences of random steps, sometimes damaged, on a pack that refuses some of the work. */
function randomSequences(count: number, seed: number, drops = false): Case[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const steps: JsonObject[] = [
    ...everyTool.map(([tool, args]) => step(tool, args)),
    ...everyTool.map(inline),
    ...newTools
      .filter(([, args]) => !JSON.stringify(args).includes('"sequence"'))
      .map(([tool, args]) => step(tool, args)),
    wait(0),
    wait(0.1),
  ];
  const makeStep = (): JsonObject => {
    const out = structuredClone(pick(steps));
    if (next() < 0.3) out["wait_time"] = pick([0, 0.05, 0.1]);
    if (next() < 0.6)
      out["on_error"] = pick(["stop", "continue", "continue", "retry"]);
    if (next() < 0.2) out["retry_count"] = pick([1, 2, 10]);
    return next() < 0.02 ? mutate(out, next, pick) : out;
  };
  const out: Case[] = [];
  while (out.length < count) {
    const args = seq(
      ...Array.from({ length: 1 + Math.floor(next() * 7) }, makeStep)
    );
    if (!isQuick(args)) continue;
    if (drops) {
      // `lostBatch` covers the batches with a loading area.
      if (/"commands":\["setblock/.test(JSON.stringify(args))) continue;
      const when = Math.floor(next() * 8);
      const script = nthTask(when, { drop: true });
      out.push({ tool: "sequence", args, expect: "same", script });
      continue;
    }
    const trouble = Math.floor(next() * 2 ** 31);
    const script: Script = (task, nth) => {
      const luck = random(trouble + nth * 7919)();
      if (task.type === "jobOp" || luck > 0.14) return;
      if (luck < 0.02) return { statusCode: 0, detailUnavailable: true };
      // A refused write in a loaded area is tried again for almost nine seconds.
      if (task.type === "blockWriteOp") return;
      if (luck < 0.04) return { ...refuse("interrupted"), notStarted: true };
      // tools.ts compares the malformed replies to other tasks.
      if (luck < 0.06 && task.type === "cmd")
        return { statusCode: 0, data: { successCount: 0 } };
      return refuse(
        ["Unknown block: x", "syntax error", "player A is not connected", ""][
          nth % 4
        ]!
      );
    };
    out.push({
      tool: "sequence",
      args,
      expect: "same",
      ...(next() < 0.7 ? { script } : {}),
    });
  }
  return out;
}

// ── Running ────────────────────────────────────────────────────────────────

interface Lane {
  setup?: Setup;
  groups: Array<[string, Case[]]>;
  /** Runs once the pack is gone. */
  offline?: Case[];
  after?: (pair: Pair) => Promise<void>;
}

const chunks = (name: string, cases: Case[], lanes: number): Lane[] => {
  const size = Math.ceil(cases.length / lanes);
  return Array.from({ length: lanes }, (_, i) => ({
    groups: [[`${name} ${i + 1}`, cases.slice(i * size, (i + 1) * size)]],
  }));
};
const alone = (name: string, cases: Case[], setup: Setup = {}): Lane[] =>
  cases.map((c, i) => ({ setup, groups: [[`${name} ${i + 1}`, [c]]] }));

/** An offline sequence is cancelled when a pack connects, because that changes the world. */
async function compareArrival({ ts, blood }: Pair): Promise<void> {
  const play = async (side: Side) => {
    await side.pack.drop();
    const reply = (await rpc(
      side,
      "tools/call",
      `"name":"sequence","arguments":${JSON.stringify(seq(wait(1.5)))},`
    )) as JsonObject;
    await side.pack.settle();
    return settleValues(reply["structuredContent"]!, new Set(), 0, []);
  };
  await compareRuns("a pack arrives", play, [ts, blood]);
}

/** A bridge that is told to stop must not wait for a sequence to end. */
async function checkShutdown(pair: Pair): Promise<void> {
  const running = rpc(
    pair.blood,
    "tools/call",
    `"name":"sequence","arguments":${JSON.stringify(seq(wait(60)))},`
  ).catch(() => null);
  await Bun.sleep(300);
  const started = Date.now();
  pair.server.kill("SIGTERM");
  await pair.server.exited;
  const took = Date.now() - started;
  await running;
  if (took > 4000) fail(`Blood took ${took} ms to stop`);
  console.log(`stops during a sequence: after ${took} ms`);
}

const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const lanesOf: Record<Part, () => Lane[]> = {
  tools: () => [
    { groups: [["batch", batchCases]] },
    { groups: [["batch, several pages", pagedCases]] },
    { setup: { legacy: true }, groups: [["batch, old protocol", batchCases]] },
    {
      setup: { noSubmit: true },
      groups: [["batch, old jobs", oldJobCases]],
    },
    {
      setup: { noSubmit: true, legacy: true },
      groups: [["batch, oldest jobs", oldJobCases]],
    },
    { groups: [["system", systemCases]] },
    { setup: { players: [] }, groups: [["nobody online", nobodyCases]] },
    ...chunks("camera", cameraCases, 2),
    {
      groups: [["camera, later", timedCameraCases]],
      after: compareOvertaking,
    },
  ],
  steps: () => [
    ...chunks("sequence", stepCases, 4),
    { groups: [["refused sequences", refusedCases]] },
    { groups: [["not in Blood", unsupportedCases]] },
    { groups: [["the tools' own sequences", ownCases]] },
  ],
  lost: () => [
    ...alone("lost answer", silentCases),
    ...chunks("dropped connection", droppedCases, 4),
    ...chunks("dropped connection, old protocol", droppedCases, 4).map(
      (lane) => ({ ...lane, setup: { legacy: true } })
    ),
    {
      setup: {
        capabilities: {
          ownedEntityGroups: false,
          blockWriteModes: false,
          regionReadiness: false,
        },
      },
      groups: [["old pack", oldPackCases]],
    },
    ...alone("old pack, block modes", oldModeCases, {
      capabilities: { blockWriteModes: false },
    }),
    {
      groups: [["online", [ok("sequence", seq(wait(0)))]]],
      offline: offlineCases,
    },
    {
      setup: { away: 700 },
      groups: [["arrival", []]],
      after: compareArrival,
    },
    { groups: [["shutdown", []]], after: checkShutdown },
  ],
  random: () => [
    ...[0, 1].map((i): Lane => ({
      groups: [[`changed calls ${i + 1}`, mutatedCases(350, seed * 100 + i)]],
    })),
    ...[0, 1, 2, 3, 4, 5].map((i): Lane => ({
      setup: i % 3 === 2 ? { legacy: true } : {},
      groups: [
        [
          `random sequences ${i + 1}`,
          randomSequences(120, seed * 100 + 10 + i),
        ],
      ],
    })),
    ...[0, 1, 2].map((i): Lane => ({
      setup: i === 2 ? { legacy: true } : {},
      groups: [
        [
          `random drops ${i + 1}`,
          randomSequences(100, seed * 100 + 20 + i, true),
        ],
      ],
    })),
  ],
};

async function runPart(part: Part, executable: string): Promise<boolean> {
  // The TypeScript bridge logs every connection.
  const { error } = console;
  console.error = () => {};
  const lanes = lanesOf[part]().filter(({ groups }) =>
    groups.some(([name]) => !only || name.includes(only))
  );
  // One at a time and before any call, because a free port that a bridge is about to use could go
  // to another bridge or to a call.
  const pairs: Pair[] = [];
  for (const lane of lanes)
    pairs.push(await startPair(executable, lane.setup ?? {}));
  await Promise.all(
    lanes.map(async (lane, i) => {
      const pair = pairs[i]!;
      for (const [group, cases] of lane.groups)
        await compare(pair, group, cases);
      await lane.after?.(pair);
      if (lane.offline) {
        await pair.disconnect();
        for (const side of [pair.ts, pair.blood])
          side.pack.settle = () => Promise.resolve();
        await compare(pair, "no pack", lane.offline);
      }
      if (pair.server.exitCode === null) await pair.stop();
    })
  );
  console.error = error;
  console.log(`\nKnown differences in part ${part}:`);
  for (const [name, { reason, parts }] of Object.entries(KNOWN)) {
    const count = seenKnown.get(name) ?? 0;
    if (count) console.log(`- ${name} (${count} results): ${reason}`);
    if (count && !parts.includes(part))
      fail(`Known difference ${name} is new in part ${part}`);
    // Which random calls come up depends on the seed.
    if (!count && parts.includes(part) && part !== "random" && !only)
      fail(`Known difference ${name} no longer occurs in ${part}`);
  }
  const total = kinds.success + kinds.failure + kinds.invalid;
  console.log(
    `\n${part}, seed ${seed}: ${total} calls (${kinds.success} succeed, ${kinds.failure} fail, ${kinds.invalid} invalid on TypeScript), ${tasksCompared} tasks, ${failures} mismatches`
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
for (const text of OTHER_DIFFERENCES) console.log(`- ${text}`);
process.exit(codes.every((code) => code === 0) ? 0 : 1);
