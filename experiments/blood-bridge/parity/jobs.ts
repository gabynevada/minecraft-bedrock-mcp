/**
 * Compares `jobs`, and `entities` spawns that no group owns, with the TypeScript bridge, without
 * Minecraft.
 *
 *     blood build -o bridge && bun parity/jobs.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * The same calls go to both bridges, each with its own simulated pack and world (two-bridges.ts).
 * The tasks, their order and timing, the results, and the worlds that the jobs leave must be equal.
 * The parts are independent: `requests`, `streams`, `spawns`, `lost` and `random`. Without `--part`
 * they run side by side, in processes of their own.
 *
 * Every accepted difference is in KNOWN with its reason. One that no longer shows up fails its part.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { coalesceSets, JobsClient } from "../../../src/client/jobs.js";
import type { JobOperation } from "../../../src/jobs/protocol.js";
import { option } from "./harness.js";
import {
  GENERATION,
  hiddenOutcome,
  hideReceipts,
  random,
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

const PARTS = ["requests", "streams", "spawns", "lost", "random"] as const;
type Part = (typeof PARTS)[number];

interface Case {
  tool: string;
  /** `"$a"` stands for the ID of job `a`, which is made when it is first used. */
  args: JsonObject | string;
  /** `same` only requires that both bridges agree; generated cases use it. */
  expect: "success" | "failure" | "invalid" | "same";
  /** What the message of a failure on TypeScript starts with. */
  says?: string;
  /** How many tasks TypeScript sends. */
  sends?: number;
  script?: Script;
  /** Differences that must show up in this case. */
  known?: Array<keyof typeof KNOWN>;
  /** Happens to each side just before the call. */
  before?: (side: Side, ids: JobIds) => unknown;
  /** The number of looks at a running job is a matter of luck. */
  manyLooks?: true;
}

interface Result {
  /** Set when the arguments were refused. */
  invalid?: string;
  envelope?: JsonObject;
  tasks: JsonObject[];
  /** When each task arrived, in milliseconds after the call. */
  times: number[];
  elapsed: number;
  world: string[];
}

/** The most that the same moment may differ between the bridges, in milliseconds. */
const LEEWAY = 350;
const TASK_LEEWAY = 10;

const messageOf = (r: Result) => r.envelope!["message"] as string;
const dataOf = (r: Result) => r.envelope!["data"] as JsonObject;

const KNOWN: Record<
  string,
  {
    reason: string;
    parts: readonly Part[];
    /** Recognises a difference that any call may show. */
    applies?: (ts: Result, blood: Result) => boolean;
    /** Checks the difference and makes both results equal in that respect. */
    settle: (ts: Result, blood: Result) => void;
  }
> = {
  noReceipt: {
    reason:
      "Blood keeps no operation receipts and cannot name one, so a missing answer is worded differently. The outcome, the code and the kind of loss must match.",
    parts: ["requests", "spawns", "lost", "random"],
    applies: (ts) =>
      JSON.stringify(ts.envelope ?? null).includes("minecraft://operations/"),
    settle: (ts, blood) => {
      [ts.envelope, blood.envelope] = hideReceipts(
        ts.envelope!,
        blood.envelope!
      );
    },
  },
  needsPlayer: {
    reason:
      "Jobs of kind `agent`, blueprints, and the operations `agent` and `build` need managed players, which Blood does not have. It says so and sends nothing.",
    parts: ["requests"],
    settle: (ts, blood) => {
      assert(ts.envelope, "TypeScript accepts the arguments");
      assert.match(
        blood.invalid ?? messageOf(blood),
        /needs a managed player, which this bridge does not have/
      );
      assert.deepEqual(blood.tasks, []);
      Object.assign(ts, structuredClone(blood));
      if (!blood.envelope) delete ts.envelope;
    },
  },
  stepWording: {
    reason:
      "TypeScript shows zod's list of problems with a step, Blood one sentence. Both must name the same tool, and nothing may have run.",
    parts: ["requests", "random"],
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
  largeResultInline: {
    reason:
      "Blood has no MCP resources, so it sends results over 32 KB inline. The retained TypeScript result must hold the same.",
    parts: ["requests", "random"],
    applies: (ts) => ts.envelope?.["delivery"] !== undefined,
    settle: () => {
      throw new Error("call() has already fetched the retained result");
    },
  },
  halfCharacter: {
    reason:
      "A JavaScript string may hold half of a surrogate pair. Blood's strings are always valid Unicode, so it reads U+FFFD instead.",
    parts: ["requests"],
    settle: (ts, blood) => {
      const text = JSON.stringify(ts.tasks);
      assert(text.includes("\\ud800"));
      ts.tasks = JSON.parse(
        text.replaceAll("\\ud800", "\ufffd")
      ) as JsonObject[];
      ts.world = ts.world.map((line) => line.replaceAll("\ud800", "\ufffd"));
      // The pack counts three bytes for each character of the JSON text.
      const [a, c] = [ts, blood].map((r) => dataOf(r));
      const more = "\\ud800".length - "\ufffd".length;
      const free = a!["available_bytes"] as number;
      assert.equal(c!["available_bytes"], free + more * 3);
      a!["available_bytes"] = c!["available_bytes"]!;
      // Each hash must still be that of the operations beside it.
      for (const { tasks } of [ts, blood])
        for (const task of tasks) if (task["hash"]) task["hash"] = "HASH";
    },
  },
  malformedReply: {
    reason:
      "When the pack's reply holds something other than an object, TypeScript spreads its characters or items into the result. Blood reports an invalid result.",
    parts: ["requests"],
    settle: (ts, blood) => {
      assert.equal(ts.envelope!["success"], true);
      assert.equal(blood.envelope!["success"], false);
      assert.equal(messageOf(blood), "The pack returned an invalid result");
      ts.envelope = structuredClone(blood.envelope!);
    },
  },
  hiddenOutcome: { ...hiddenOutcome, parts: ["lost", "random"] },
  randomScatter: {
    reason:
      "A scatter without a seed is random on both bridges. Each must keep its points within the radius and load the box around them.",
    parts: ["spawns"],
    settle: (ts, blood) => {
      for (const r of [ts, blood]) {
        const job = r.tasks.find((t) => t["hash"])!;
        const input = job["input"] as { operations: JsonObject[] };
        const points = input.operations.map((op) => {
          const [, x, y, z] =
            /^summon pig (-?\d+) (\d+) (-?\d+)$/.exec(
              op["command"] as string
            ) ?? assert.fail(JSON.stringify(op));
          return [Number(x), Number(y), Number(z)];
        });
        assert.equal(points.length, 40);
        assert(new Set(points.map(String)).size > 20);
        for (const [x, , z] of points)
          // Rounding down moves a point by less than one block each way.
          assert(Math.hypot(x! + 0.5, z! + 0.5) <= 9 + Math.SQRT1_2);
        const box = [Math.min, Math.max].flatMap((most) =>
          [0, 1, 2].map((i) => most(...points.map((p) => p[i]!)))
        );
        assert.equal(
          r.tasks[0]!["cmd"],
          `tickingarea add ${box.join(" ")} AREA_0`
        );
        r.tasks[0]!["cmd"] = "RANDOM";
        r.tasks[1]!["from"] = r.tasks[1]!["to"] = "RANDOM";
        input.operations = [];
        job["hash"] = "RANDOM";
        r.world = [];
      }
    },
  },
};

/** Differences outside single results. */
const OTHER_DIFFERENCES = [
  "The IDs of the jobs that spawns make, and the names of ticking areas, differ. The script checks that each is used throughout.",
  "TypeScript refuses more than 8 MiB of tasks that wait at once. Blood limits their number only.",
  "tools.ts compares the schemas and descriptions, sequence.ts what `batch` does with its jobs.",
];

// ── Calls ──────────────────────────────────────────────────────────────────

/** The IDs of the jobs of one lane, the same on both sides. */
class JobIds {
  private readonly ids = new Map<string, string>();
  get(name: string): string {
    const id = this.ids.get(name) ?? `${Date.now()}_parity-${name}-0000`;
    this.ids.set(name, id);
    return id;
  }
  /** Whether a call named this ID itself. */
  has(id: string): boolean {
    return [...this.ids.values()].includes(id);
  }
}

/** Replaces what must differ, after checking it. */
function settleValues(
  value: Json,
  since: number,
  ids: JobIds,
  made: string[]
): Json {
  if (Array.isArray(value))
    return value.map((v) => settleValues(v, since, ids, made));
  if (typeof value !== "object" || !value) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (key === "id") return [key, "TASK"];
      if (key === "server_time" || key === "timestamp") {
        assert(typeof v === "number" && v >= since - 2 && v <= Date.now() + 2);
        return [key, "NOW"];
      }
      if (key === "elapsed_ms" || key === "durationMs") {
        assert(
          typeof v === "number" && v >= 0 && v < 120_000,
          `odd time ${JSON.stringify(v)}`
        );
        return [key, "TIME"];
      }
      if (
        key === "job_id" &&
        typeof v === "string" &&
        /^\d{13}_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v) &&
        !ids.has(v)
      ) {
        if (!made.includes(v)) made.push(v);
        return [key, `JOB_${made.indexOf(v)}`];
      }
      return [key, settleValues(v, since, ids, made)];
    })
  );
}

const seenKnown = new Map<string, number>();
const note = (name: string) =>
  void seenKnown.set(name, (seenKnown.get(name) ?? 0) + 1);

const textOf = (c: Case, ids: JobIds): string =>
  (typeof c.args === "string" ? c.args : JSON.stringify(c.args)).replace(
    /"\$(\w+)"/g,
    (_all, name: string) => JSON.stringify(ids.get(name))
  );

async function call(side: Side, c: Case, args: string, ids: JobIds) {
  const { pack } = side;
  pack.seen.length = 0;
  pack.world.begin(c.script);
  await c.before?.(side, ids);
  const started = Date.now();
  const reply = (await rpc(
    side,
    "tools/call",
    `"name":"${c.tool}","arguments":${args},`
  )) as {
    isError?: boolean;
    structuredContent?: JsonObject;
    content: Array<{ text: string }>;
  };
  const elapsed = Date.now() - started;
  await pack.settle();
  pack.world.finishJobs();
  const seen = pack.seen.splice(0);
  pack.world.begin(undefined);
  const areas: string[] = [];
  const made: string[] = [];
  const tasks = seen.map(({ task }) => {
    if (task.type === "jobOp") {
      assert.equal(task.scope, "admin:admin");
      if (task.input.operations && !JSON.stringify(task).includes("\\ud800"))
        assert.equal(
          task.hash,
          createHash("sha256")
            .update(JSON.stringify(task.input.operations))
            .digest("hex")
        );
    }
    const { id: _id, ...rest } = settleValues(
      structuredClone(task) as unknown as JsonObject,
      started,
      ids,
      made
    ) as JsonObject;
    if (typeof rest["cmd"] === "string")
      rest["cmd"] = rest["cmd"].replace(/\bmcpld_[a-z0-9]+_[a-z0-9]+$/, (n) => {
        if (!areas.includes(n)) areas.push(n);
        return `AREA_${areas.indexOf(n)}`;
      });
    return rest;
  });
  const result: Result = {
    tasks,
    times: seen.map(({ at }) => at - started),
    elapsed,
    world: pack.world
      .contents()
      .map((line) => line.replace(/\bmcpld_\w+$/, "AREA")),
  };
  let envelope = reply.structuredContent;
  if (!envelope) {
    assert.equal(reply.isError, true, `${side.name} gave no result object`);
    const text = reply.content[0]!.text;
    const start = `Input validation error: Invalid arguments for tool ${c.tool}: `;
    assert(text.startsWith(start), `${side.name}: ${text}`);
    result.invalid = text;
    return result;
  }
  assert.deepEqual(JSON.parse(reply.content[0]!.text), envelope);
  assert.equal(reply.isError, envelope["success"] !== true);
  const delivery = envelope["delivery"] as JsonObject | undefined;
  if (delivery) {
    assert.equal(side.name, "TypeScript");
    ({ envelope } = await readRetained(side, delivery["uri"] as string));
    note("largeResultInline");
  }
  result.envelope = settleValues(envelope, started, ids, made) as JsonObject;
  return result;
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
  assert.deepEqual(blood.world, ts.world, "world");
  if (ts.invalid && blood.invalid)
    return assert.deepEqual([ts.tasks, blood.tasks], [[], []], "a task ran");
  assert.deepEqual(blood.tasks, ts.tasks, "tasks");
  assert.deepEqual(blood.envelope, ts.envelope, "result");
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
  cases: Case[],
  ids: JobIds
): Promise<void> {
  let matched = 0;
  for (const c of cases) {
    const args = textOf(c, ids);
    try {
      const [a, b] = await Promise.all([
        call(ts, c, args, ids),
        call(blood, c, args, ids),
      ]);
      const kind = a.invalid
        ? "invalid"
        : a.envelope!["success"] === true
          ? "success"
          : "failure";
      const seen = () => `TypeScript: ${JSON.stringify(a).slice(0, 900)}`;
      if (c.expect !== "same") assert.equal(kind, c.expect, seen());
      if (c.says) assert(messageOf(a).startsWith(c.says), seen());
      if (c.sends !== undefined) assert.equal(a.tasks.length, c.sends, seen());
      kinds[kind]++;
      tasksCompared += a.tasks.length;
      assertSame(a, b, c);
      matched++;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      fail(`${group}: ${c.tool} ${args.slice(0, 400)}\n${why.slice(0, 2500)}`);
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

// ── Writing cases ──────────────────────────────────────────────────────────

const world = { generation: GENERATION };
/** One call of `jobs` about job `name`. */
const job = (action: string, name: string, more: JsonObject = {}) => ({
  action,
  job_id: `$${name}`,
  ...world,
  ...more,
});
const ok = (args: Case["args"], more: Partial<Case> = {}): Case => ({
  tool: "jobs",
  args,
  expect: "success",
  ...more,
});
const fails = (
  args: Case["args"],
  says: string,
  more: Partial<Case> = {}
): Case => ({ tool: "jobs", args, expect: "failure", says, ...more });
const same = (args: Case["args"], more: Partial<Case> = {}): Case => ({
  ...ok(args, more),
  expect: "same",
});
const invalid = (...list: Case["args"][]): Case[] =>
  list.map((args) => ({ tool: "jobs", args, expect: "invalid" }));
const unsupported = (args: Case["args"], tool = "jobs"): Case => ({
  tool,
  args,
  expect: "same",
  known: ["needsPlayer"],
});

const refuse = (statusMessage: string): Reply => ({
  statusCode: -1,
  statusMessage,
});
const onJob =
  (same: number, reply: Reply): Script =>
  (task, _nth, n) =>
    task.type === "jobOp" && n === same ? reply : undefined;
const onAction =
  (action: string, reply: Reply, from = 0, to = Infinity): Script =>
  (task, _nth, same) =>
    task.type === "jobOp" &&
    task.input.action === action &&
    same >= from &&
    same < to
      ? reply
      : undefined;

const create = (name: string, more: JsonObject = {}) =>
  job("create", name, { kind: "commands", ...more });
const append = (name: string, sequence: number, operations: Json[]) =>
  job("append", name, { sequence, operations });
const say = (text: string): JsonObject => ({ type: "command", command: text });
const many = (count: number, text = "say"): JsonObject[] =>
  Array.from({ length: count }, (_, i) => say(`${text} ${i}`));
const at = { x: 1, y: 70, z: 2 };
const set = (more: JsonObject = {}): JsonObject => ({
  type: "set",
  position: at,
  block: "stone",
  ...more,
});
const fill = (more: JsonObject = {}): JsonObject => ({
  type: "fill",
  from: { x: 0, y: 64, z: 0 },
  to: { x: 3, y: 66, z: 3 },
  block: "minecraft:glass",
  ...more,
});
const seq = (...steps: Json[]): JsonObject => ({ steps });
const step = (
  tool: string,
  args: JsonObject,
  more: JsonObject = {}
): JsonObject => ({ tool, arguments: args, ...more });

// ── Requests ───────────────────────────────────────────────────────────────

const lifeCases: Case[] = [
  ok({ action: "capabilities" }),
  ok(create("a")),
  ok(create("a")),
  ok(create("a", { on_error: "stop" })),
  fails(create("a", { on_error: "continue" }), "JOB_ID_CONFLICT"),
  ok(append("a", 0, [say("say 1"), set(), fill()])),
  ok(append("a", 0, [say("say 1"), set(), fill()])),
  fails(append("a", 0, [say("say 2"), set(), fill()]), "APPEND_CONFLICT"),
  fails(append("a", 2, [say("say 3")]), "APPEND_OUT_OF_ORDER"),
  ok(job("status", "a")),
  ok(job("status", "a", { wait_ms: 0 })),
  ok(job("status", "a", { wait_ms: 120 })),
  ok(job("results", "a")),
  ...[-1, 0, 1, 2, 99].map((after) => ok(job("results", "a", { after }))),
  // The same page, with its members in another order and its numbers written differently.
  ok(append("a", 1, [set({ states: { b: 2, a: "x", c: true } }), fill()])),
  ok(
    `{"operations":[{"states":{"b":2.0,"\\u0061":"\\u0078","c":true},"block":"stone","position":{"z":0.2e1,"y":70.0,"x":1},"type":"set"},{"block":"minecraft:glass","to":{"y":66,"x":3,"z":3},"from":{"x":-0,"y":64,"z":0.0},"type":"fill"}],"sequence":1.0,"generation":"${GENERATION}","job_id":"$a","action":"append"}`
  ),
  fails(
    append("a", 1, [set({ states: { a: "x", b: 2, c: true } }), fill()]),
    "APPEND_CONFLICT"
  ),
  ok(job("seal", "a")),
  ok(job("seal", "a")),
  fails(append("a", 2, [say("late")]), "JOB_CLOSED"),
  ok(job("status", "a", { wait_ms: 1000 })),
  ok(job("results", "a")),
  ok(job("cancel", "a")),
  ok(create("a")),
  // Unknown, expired and foreign jobs.
  fails(job("status", "none"), "JOB_NOT_FOUND: expired or lost"),
  fails(job("status", "none", { wait_ms: 200 }), "JOB_NOT_FOUND"),
  fails(job("seal", "none"), "JOB_NOT_FOUND"),
  fails(append("none", 0, [say("a")]), "JOB_NOT_FOUND"),
  fails(job("status", "a", { generation: "older" }), "WORLD_RESTARTED"),
  fails(
    job("status", "a", { generation: "older", wait_ms: 900 }),
    "WORLD_RESTARTED"
  ),
  ...[
    "1700000000000_abcdefgh",
    "9900000000000_abcdefgh",
    "x",
    "1700000000000_a b",
    'é😀"\\\u2028',
  ].map((job_id) => fails({ ...create("a"), job_id }, "JOB_ID_EXPIRED")),
  // Jobs that fail, go on, end empty and are cancelled.
  ok(create("stops")),
  ok(append("stops", 0, [say("a"), say(""), say("never")])),
  ok(job("status", "stops", { wait_ms: 1000 })),
  ok(job("results", "stops")),
  fails(append("stops", 1, [say("a")]), "JOB_CLOSED"),
  ok(create("goes", { on_error: "continue" })),
  ok(append("goes", 0, [say("a"), say(""), say("b"), say("")])),
  ok(job("seal", "goes")),
  ok(job("status", "goes")),
  ok(job("results", "goes", { after: 1 })),
  ok(create("empty")),
  ok(job("seal", "empty")),
  ok(job("results", "empty")),
  ok(create("dies")),
  ok(append("dies", 0, [say("a"), say("hold 60000"), say("never")])),
  ok(job("status", "dies")),
  ok(job("cancel", "dies")),
  ok(job("status", "dies", { wait_ms: 1000 })),
  ok(job("results", "dies")),
  // More receipts than the pack keeps, and more failures than it lists.
  ok(create("long", { on_error: "continue" })),
  ok(append("long", 0, many(1024))),
  ok(
    append(
      "long",
      1,
      Array.from({ length: 60 }, () => say(""))
    )
  ),
  ok(job("results", "long")),
  ok(job("results", "long", { after: 900 })),
  ok(job("results", "long", { after: 1070 })),
  ok(job("results", "long", { after: 9007199254740991 })),
  ok(job("cancel", "long")),
];

/** Waits, whose length is compared too. */
const waitCases: Case[] = [
  ok(create("w")),
  ok(append("w", 0, [say("hold 500")])),
  // Too short for the job, then long enough, then needless.
  ok(job("status", "w", { wait_ms: 100 })),
  ok(job("seal", "w")),
  ok(job("status", "w", { wait_ms: 1000 })),
  ok(job("status", "w", { wait_ms: 1000 })),
  // The end of a job that has this ID, but another owner, is not the end of this one.
  ok(create("x")),
  ok(append("x", 0, [say("hold 60000")])),
  ok(job("status", "x", { wait_ms: 600 }), {
    before: (side, ids) =>
      side.pack.reportEnds([{ id: ids.get("x"), scope: "agent:other" }]),
  }),
  // A report that comes too early ends the wait, but not the job.
  ok(job("status", "x", { wait_ms: 1000 }), {
    before: (side, ids) =>
      side.pack.reportEnds([{ id: ids.get("x"), scope: "admin:admin" }]),
  }),
  ok(job("cancel", "x")),
];

const text = (length: number) => say("x".repeat(length));
/** One page whose task has exactly so many bytes on the TypeScript bridge. */
const pageOfBytes = (bytes: number): Case["args"] => {
  const commands = Array.from({ length: 256 }, () => 8000);
  const args = (list: number[]) => append("big", 1, list.map(text));
  const size = (list: number[]) => {
    const { action, job_id: _id, ...rest } = args(list);
    const input = { action, job_id: new JobIds().get("big"), ...rest };
    const id = "0".repeat(36);
    const hash = "0".repeat(64);
    return Buffer.byteLength(
      JSON.stringify({ type: "jobOp", id, scope: "admin:admin", input, hash })
    );
  };
  for (let i = 0, left = bytes - size(commands); left; i++) {
    const more = Math.max(-7000, Math.min(192, left));
    commands[i]! += more;
    left -= more;
  }
  assert.equal(size(commands), bytes);
  return args(commands);
};
const LIMIT = 2_097_152;

/** Removes what the last call had to leave different. */
const forget = ({ pack }: Side): void => {
  pack.world.entities = [];
  pack.world.commandLog.length = 0;
};
const operationCases: Case[] = [
  ok(create("ops", { on_error: "continue" })),
  ...[
    [say('say "é" 😀 \\ \u2028 \u0001\b\f\t\u007f /'), say("say \r\n")],
    [say("😀".repeat(4096)), say("é".repeat(8192))],
    [
      set({ block: "x" }),
      set({ block: "😀".repeat(256) }),
      set({ block: "A" }),
    ],
    [set({ states: {} }), fill({ states: { open_bit: true } })],
    [set({ states: { "": 1, " ": "", 'a"b': false, constructor: "x" } })],
    [set({ states: { b: 1.5, a: -0.25, c: 1e21, d: 1e-7, e: 123456789012 } })],
    [set({ states: { b: 1, 10: "ten", a: 2, 2: "two", "01": 3 } })],
    [
      set({ position: { x: 30_000_000, y: 319, z: -30_000_000 } }),
      set({ position: { x: -30_000_000, y: -64, z: 30_000_000 } }),
    ],
    [
      fill({ from: { x: 15, y: 79, z: 15 }, to: { x: 0, y: 64, z: 0 } }),
      fill({ from: { x: -2048, y: 0, z: 5 }, to: { x: 2047, y: 0, z: 5 } }),
    ],
  ].map((operations, i) => ok(append("ops", i, operations))),
  // JavaScript lists members that are numbers first, whatever their place in the text.
  ok(
    `{"action":"append","job_id":"$ops","generation":"${GENERATION}","sequence":9,"operations":[{"type":"set","position":{"x":1,"y":1,"z":1},"block":"a","states":{"b":1,"10":"ten","a":2,"2":"two","01":3}}]}`
  ),
  // Members that come twice, and one that a JavaScript object cannot hold.
  ok(
    `{"action":"append","job_id":"$ops","generation":"${GENERATION}","sequence":0,"sequence":10,"operations":[{"type":"fill","type":"set","position":{"x":9,"y":1,"z":1,"x":1},"block":"a","block":"b","states":{"a":1,"b":2,"a":3,"__proto__":4}},{"type":"set","position":{"x":1,"y":2,"z":3},"block":"b","states":{"__proto__":null}}]}`
  ),
  ok(
    `{"action":"append","job_id":"$ops","generation":"${GENERATION}","sequence":11,"operations":[{"type":"command","command":"say \\ud800 half"}]}`,
    { known: ["halfCharacter"], expect: "same" }
  ),
  ok(job("results", "ops"), { before: forget }),
  // Pages that the pack or the bridge finds too large.
  ok(create("big")),
  ok(
    append("big", 0, [
      ...many(20),
      ...Array.from({ length: 40 }, () => text(8192)),
    ])
  ),
  fails(
    append(
      "big",
      1,
      Array.from({ length: 43 }, () => text(8192))
    ),
    "APPEND_BYTES_LIMIT"
  ),
  fails(pageOfBytes(LIMIT), "APPEND_BYTES_LIMIT", { sends: 1 }),
  fails(pageOfBytes(LIMIT + 1), "APPEND_BYTES_LIMIT", { sends: 0 }),
  fails(
    append(
      "big",
      1,
      Array.from({ length: 200 }, () => say("水".repeat(5000)))
    ),
    "APPEND_BYTES_LIMIT"
  ),
  fails(
    seq(
      step(
        "jobs",
        append(
          "big",
          1,
          Array.from({ length: 260 }, () => text(8192))
        )
      ),
      step("jobs", { action: "capabilities" })
    ),
    "Sequence failed",
    { tool: "sequence" }
  ),
  ok(job("cancel", "big")),
];

const badOperations: Json[] = [
  1,
  null,
  [],
  {},
  { type: "nope" },
  { type: "command" },
  { command: "say" },
  { type: "command", command: 5 },
  { type: "command", command: null },
  { type: "command", command: "a", extra: 1 },
  text(8193),
  say("😀".repeat(4097)),
  say("😀".repeat(8193)),
  { type: "set", block: "stone" },
  { type: "set", position: at },
  set({ block: "" }),
  set({ block: "x".repeat(257) }),
  set({ block: 5 }),
  set({ states: null }),
  set({ states: [] }),
  set({ states: "a" }),
  set({ states: { a: null } }),
  set({ states: { a: [1] } }),
  set({ states: { a: {} } }),
  set({ mode: "keep" }),
  set({ from: at }),
  set({ position: null }),
  set({ position: [1, 2, 3] }),
  set({ position: { x: 1, y: 2 } }),
  set({ position: { ...at, w: 1 } }),
  set({ position: { ...at, x: 1.5 } }),
  set({ position: { ...at, x: "1" } }),
  set({ position: { ...at, x: 30_000_001 } }),
  set({ position: { ...at, y: 320 } }),
  set({ position: { ...at, y: -65 } }),
  fill({ position: at }),
  fill({ to: null }),
  fill({ from: at, to: { x: 17, y: 85, z: 17 } }),
  fill({ from: { x: 0, y: 0, z: 0 }, to: { x: 4096, y: 0, z: 0 } }),
  fill({ from: { x: -3e7, y: -64, z: -3e7 }, to: { x: 3e7, y: 319, z: 3e7 } }),
  { type: "agent" },
  { type: "build", position: at },
];
const invalidCases: Case[] = [
  ...invalid(
    {},
    { action: "nope" },
    { action: null },
    { action: "submit", ...world, job_id: "a", kind: "commands" },
    { action: "capabilities", extra: 1 },
    { action: "capabilities", ...world },
    { action: "create" },
    { action: "create", kind: "commands" },
    { action: "create", kind: "commands", job_id: "a" },
    { action: "create", kind: "commands", ...world },
    job("create", "a"),
    create("a", { kind: "nope" }),
    create("a", { on_error: "retry" }),
    create("a", { on_error: null }),
    create("a", { wait_ms: 5 }),
    create("a", { agent: "bot" }),
    create("a", { operations: [say("a")] }),
    create("a", { job_id: "" }),
    create("a", { job_id: 5 }),
    create("a", { job_id: "x".repeat(97) }),
    create("a", { job_id: "😀".repeat(97) }),
    create("a", { generation: "" }),
    create("a", { generation: "x".repeat(129) }),
    job("seal", "a", { sequence: 1 }),
    job("cancel", "a", { reason: "x" }),
    job("status", "a", { after: 1 }),
    job("status", "a", { wait_ms: -1 }),
    job("status", "a", { wait_ms: 1001 }),
    job("status", "a", { wait_ms: 1.5 }),
    job("status", "a", { wait_ms: "5" }),
    job("results", "a", { wait_ms: 5 }),
    job("results", "a", { after: -2 }),
    job("results", "a", { after: 0.5 }),
    job("results", "a", { after: 9007199254740992 }),
    job("append", "a"),
    job("append", "a", { sequence: 0 }),
    job("append", "a", { operations: [say("a")] }),
    append("a", -1, [say("a")]),
    append("a", 0.5, [say("a")]),
    append("a", 0, []),
    append("a", 0, many(1025)),
    job("append", "a", { sequence: 0, operations: say("a") }),
    job("append", "a", { sequence: 0, operations: null }),
    { ...append("a", 0, [say("a")]), kind: "commands" },
    ...badOperations.flatMap((bad) => [
      append("a", 0, [bad]),
      append("a", 0, [say("a"), bad]),
    ]),
    '{"action":"append","job_id":"a","generation":"g","sequence":0,"operations":[{"type":"set","position":{"x":1,"y":2,"z":3},"block":"a","states":{"a":1e999}}]}',
    '{"action":"append","job_id":"a","generation":"g","sequence":0,"operations":[{"type":"command","command":"a","__proto__":1}]}'
  ),
  // Text that counts double in JavaScript, as long as the schema allows.
  fails({ ...create("a"), job_id: "😀".repeat(96) }, "JOB_ID_EXPIRED"),
  fails(create("a", { generation: "é".repeat(128) }), "WORLD_RESTARTED"),
];

const cell = { position: at, block: "stone" };
const needsPlayerCases: Case[] = [
  unsupported(job("create", "p", { kind: "agent", agent: "bot" })),
  unsupported(job("create", "p", { kind: "agent", agent_id: "1" })),
  unsupported(job("blueprint", "p", { agent: "bot", blocks: [cell] })),
  unsupported(
    job("blueprint", "p", {
      agent_id: "1",
      wait_ms: 5,
      blocks: { origin: at, palette: { A: "stone" }, rows: ["A.A"] },
    })
  ),
  unsupported(append("p", 0, [{ type: "build", ...cell }])),
  unsupported(
    append("p", 0, [say("a"), { type: "agent", input: { action: "jump" } }])
  ),
  unsupported(
    seq(step("jobs", append("p", 0, [{ type: "build", ...cell }]))),
    "sequence"
  ),
];

/** The pack refuses, garbles or drops its answers. */
const replyCases: Case[] = [
  ok(create("r")),
  ...[
    { action: "capabilities" },
    create("r"),
    append("r", 0, [say("a")]),
    job("status", "r"),
    job("status", "r", { wait_ms: 150 }),
    job("results", "r"),
    job("seal", "r"),
    job("cancel", "r"),
  ].flatMap((args) => [
    fails(args, "JOB_CAPACITY", { script: onJob(0, refuse("JOB_CAPACITY")) }),
    fails(args, "", { script: onJob(0, refuse("")) }),
    fails(args, "Unknown block", {
      script: onJob(0, { ...refuse("Unknown block: x"), data: { a: 1 } }),
    }),
    fails(args, "no", { script: onJob(0, { ...refuse("no"), data: null }) }),
    fails(args, "JOB_TRANSPORT_UNAVAILABLE", {
      script: onJob(0, { ...refuse("interrupted"), notStarted: true }),
    }),
    fails(args, "JOB_TRANSPORT_UNAVAILABLE", {
      script: onJob(0, { statusCode: 0, detailUnavailable: true }),
    }),
    ...[null, {}, { completion_events: "mine", z: 1 }].map((data) =>
      ok(args, { script: onJob(0, { data, statusMessage: "fine" }) })
    ),
    ok(args, { script: onJob(0, { statusCode: 0, statusMessage: "é" }) }),
  ]),
  ...["text", [1, "b"]].map((data) =>
    ok(job("status", "r"), {
      script: onJob(0, { data }),
      known: ["malformedReply"],
    })
  ),
  // Far more than the 32 KB of an ordinary result.
  ok(job("results", "r"), {
    script: onJob(0, { data: { results: "é".repeat(40_000) } }),
  }),
];

const inline = (type: string, args: JsonObject): JsonObject => {
  const { action: _action, ...rest } = args;
  return { tool: "jobs", type, ...rest };
};
const whole = (name: string, ...more: Json[]): JsonObject =>
  seq(
    step("jobs", create(name)),
    step("jobs", append(name, 0, [say("a"), set(), say("hold 200")])),
    step("jobs", job("seal", name)),
    step("jobs", job("status", name, { wait_ms: 1000 })),
    ...more
  );
const inSequence = { tool: "sequence" };
const stepCases: Case[] = [
  ok(whole("s1", step("jobs", job("results", "s1"))), inSequence),
  ok(
    seq(
      inline("capabilities", {}),
      inline("create", create("s2")),
      inline("append", append("s2", 0, [say("a"), fill()])),
      inline("seal", job("seal", "s2")),
      { type: "wait", wait_time: 0.1 },
      inline("status", job("status", "s2")),
      { tool: "jobs", type: "execute", ...job("results", "s2") },
      { tool: "jobs", type: "cancel", ...job("status", "s2") }
    ),
    { ...inSequence, expect: "same" }
  ),
  ...["stop", "continue", "retry"].map((on_error) =>
    fails(
      seq(
        step("jobs", job("status", "none"), { on_error, retry_count: 1 }),
        step("jobs", { action: "capabilities" })
      ),
      "Sequence failed",
      inSequence
    )
  ),
  // Only a request that never started is tried again.
  fails(
    seq(step("jobs", create("s3"), { on_error: "retry", retry_count: 2 })),
    "Sequence failed",
    {
      ...inSequence,
      script: onJob(0, { ...refuse("interrupted"), notStarted: true }),
    }
  ),
  ...[
    step("jobs", {}),
    step("jobs", { action: "nope" }),
    step("jobs", append("s4", 0, [set({ block: "" })])),
    step("jobs", job("status", "s4", { wait_ms: 5000 })),
    { tool: "jobs", type: "nope" },
    { tool: "jobs", type: "execute" },
    { tool: "jobs", type: "status", job_id: "a" },
  ].map((bad) =>
    fails(
      seq(step("execute_command", { command: "say a" }), bad),
      "Invalid jobs step",
      inSequence
    )
  ),
];

// ── Streams ────────────────────────────────────────────────────────────────

const pressureCases: Case[] = [
  ok(create("p")),
  ok(append("p", 0, [say("hold 1450"), ...many(1023)])),
  ...[1, 2, 3].map((i) => ok(append("p", i, many(1024, `say ${i}`)))),
  fails(append("p", 4, [say("one more")]), "BACKPRESSURE"),
  fails(append("p", 4, many(1024, "last")), "BACKPRESSURE"),
  ok(job("status", "p", { wait_ms: 1000 })),
  { ...ok(job("status", "p", { wait_ms: 1000 })) },
  ok(append("p", 4, many(1024, "last"))),
  ok(append("p", 0, [say("hold 1450"), ...many(1023)])),
  ok(job("seal", "p")),
  ok(job("status", "p", { wait_ms: 1000 })),
  ok(job("results", "p", { after: 5100 })),
  // Full by bytes instead of by number.
  ok(create("q")),
  ok(
    append("q", 0, [
      say("hold 60000"),
      ...Array.from({ length: 30 }, () => text(8192)),
    ])
  ),
  fails(
    append(
      "q",
      1,
      Array.from({ length: 20 }, () => text(8192))
    ),
    "BACKPRESSURE"
  ),
  ok(
    append(
      "q",
      1,
      Array.from({ length: 10 }, () => text(8192))
    )
  ),
  ok(job("cancel", "q")),
];

const names = (count: number, start: string) =>
  Array.from({ length: count }, (_, i) => `${start}${i}`);
/** More jobs than run at once, and more than the pack remembers. */
const capacityCases: Case[] = [
  ...names(8, "c").map((name) => ok(create(name))),
  fails(create("c8"), "JOB_CAPACITY"),
  ...names(7, "c").map((name) => ok(job("cancel", name))),
  ok(create("c8")),
  ok(job("cancel", "c8")),
  ...names(66, "d").flatMap((name) => [
    ok(create(name)),
    ok(job("cancel", name)),
  ]),
  fails(job("status", "c0"), "JOB_NOT_FOUND"),
  fails(create("c0"), "JOB_ID_EXPIRED"),
  ok(job("status", "d65")),
];

/** A receipt that the pack has dropped, after 128 later pages. */
const receiptCases: Case[] = [
  ok(create("e")),
  ...Array.from({ length: 130 }, (_, i) => ok(append("e", i, [say(`p ${i}`)]))),
  fails(append("e", 0, [say("p 0")]), "APPEND_RECEIPT_EXPIRED"),
  ok(append("e", 2, [say("p 2")])),
  ok(job("results", "e")),
  ok(job("cancel", "e")),
];

/** The published client streams the same operations through each bridge. */
async function compareClients({ ts, blood }: Pair): Promise<void> {
  const next = random(option("seed", 1));
  const operations: JobOperation[] = Array.from({ length: 9000 }, (_, i) => {
    const position = {
      x: i % 60,
      y: 64 + Math.floor(next() * 3),
      z: Math.floor(i / 60) % 20,
    };
    return i === 0
      ? { type: "command", command: "hold 400" }
      : next() < 0.2
        ? { type: "command", command: `say ${i}` }
        : { type: "set", position, block: next() < 0.5 ? "stone" : "glass" };
  });
  const play = async (side: Side) => {
    side.pack.seen.length = 0;
    side.pack.world.begin(undefined);
    const sdk = {
      callTool: async ({
        name,
        arguments: args,
      }: {
        name: string;
        arguments?: unknown;
      }) =>
        (await rpc(
          side,
          "tools/call",
          `"name":"${name}","arguments":${JSON.stringify(args)},`
        )) as unknown as Awaited<
          ReturnType<ConstructorParameters<typeof JobsClient>[0]["callTool"]>
        >,
    };
    const started = await new JobsClient(sdk).create({ kind: "commands" });
    await started.write(coalesceSets(operations), { batchSize: 1000 });
    await started.seal();
    const { job_id: _id, elapsed_ms: _ms, ...end } = await started.wait();
    const pages = new Map<number, string>();
    // It asks how the job stands while more than four pages wait there.
    let looks = 0;
    for (const { task } of side.pack.seen) {
      if (task.type !== "jobOp") continue;
      const { action, sequence } = task.input;
      if (action === "seal") break;
      if (action === "status") looks++;
      if (action === "append") pages.set(sequence!, task.hash!);
    }
    assert(looks > 0 && pages.size > 5, `${looks} looks, ${pages.size} pages`);
    return { end, pages: [...pages], world: side.pack.world.contents() };
  };
  await compareRuns("9,000 operations from the client", play, [ts, blood]);
}

/** Calls that wait must not keep others waiting, and all of them learn of the end at once. */
async function compareTogether({ ts, blood }: Pair): Promise<void> {
  const ids = new JobIds();
  ids.get("t");
  const play = async (side: Side) => {
    side.pack.world.begin(undefined);
    const use = async (args: Json) => {
      const started = Date.now();
      const { structuredContent } = (await rpc(
        side,
        "tools/call",
        `"name":"jobs","arguments":${textOf(ok(args as JsonObject), ids)},`
      )) as { structuredContent: JsonObject };
      const result = settleValues(structuredContent, started, ids, []);
      return { result, took: Date.now() - started };
    };
    await use(create("t"));
    await use(append("t", 0, [say("hold 700")]));
    await use(job("seal", "t"));
    const waits = Array.from({ length: 12 }, () =>
      use(job("status", "t", { wait_ms: 1000 }))
    );
    const quick = await use(job("status", "t"));
    assert(quick.took < 300, `${side.name}: ${quick.took} ms`);
    const ends = await Promise.all(waits);
    for (const { took } of ends)
      assert(took > 400 && took < 1000, `${side.name}: ${took} ms`);
    return [quick, ...ends].map(({ result }) => result);
  };
  await compareRuns("twelve waits at once", play, [ts, blood]);
}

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

// ── Spawns ─────────────────────────────────────────────────────────────────

const spawnArgs = (more: JsonObject = {}): JsonObject => ({
  op: "spawn",
  entityType: "pig",
  count: 4,
  x: 10,
  y: 64,
  z: -20,
  ...more,
});
const spawn = (more: JsonObject = {}, how: Partial<Case> = {}): Case => ({
  tool: "entities",
  args: spawnArgs(more),
  expect: "success",
  ...how,
});
const noSpawn = (more: JsonObject = {}, how: Partial<Case> = {}): Case =>
  spawn(more, { expect: "failure", ...how });
/** Refuses the summons with these numbers. */
const refuseSummons =
  (...which: number[]): Script =>
  (task, _nth, same) =>
    task.id === "job" && which.includes(same)
      ? refuse("Entity summoning failed")
      : undefined;

const spawnCases: Case[] = [
  // Every layout, at sizes where a rounding error of one bit would move a point.
  ...[1, 2, 3, 6, 12, 25, 26, 36, 100, 200].flatMap((count) =>
    ["ring", "grid"].map((pattern) => spawn({ count, pattern }))
  ),
  ...[0, 1, 123, 4294967295].map((seed) =>
    spawn({ count: 60, pattern: "scatter", seed, radius: 21.5 })
  ),
  spawn(
    { count: 40, pattern: "scatter", radius: 9, x: 0, z: 0 },
    { known: ["randomScatter"] }
  ),
  spawn({ owned: false }, { before: forget }),
  spawn({ seed: 5 }),
  spawn({ count: 3.9, x: 0.5, y: 64.9, z: -0.5, y_offset: -2.5 }),
  spawn({ count: 5, radius: 0 }),
  spawn({ count: 5, radius: 0.4, pattern: "grid" }),
  spawn({ entityType: "minecraft:zombie", radius: 2.75 }),
  spawn({ entityType: 'odd "id" é😀 \\', radius: 1e21 }),
  spawn({ x: 1e300, z: -1e21, radius: 3 }),
  spawn({ x: 1e308, z: 0, radius: 1.7e308 }),
  spawn({ y: 1.7e308, y_offset: 1.7e308 }),
  {
    ...spawn(),
    args: '{"op":"spawn","entityType":"pig","count":2e0,"x":-0,"y":6.4e1,"z":0.0,"radius":-0.0,"seed":7.0,"owned":false}',
  },
  // A command that is too long for a job, by one letter and by none.
  spawn({
    entityType: "x".repeat(8192 - "summon  16 64 -20".length),
    count: 1,
    radius: 0,
    x: 16,
  }),
  noSpawn({
    entityType: "x".repeat(8193 - "summon  16 64 -20".length),
    count: 1,
    radius: 0,
    x: 16,
  }),
  // Too large for one task.
  spawn({ entityType: "é".repeat(2000), count: 60 }, { manyLooks: true }),
  // Some, most and all of them fail.
  noSpawn({}, { script: refuseSummons(1) }),
  noSpawn({ count: 30 }, { script: refuseSummons(0, 7, 29) }),
  noSpawn({ count: 1 }, { script: refuseSummons(0) }),
  noSpawn(
    { count: 120 },
    { script: (task) => (task.id === "job" ? refuse("") : undefined) }
  ),
  // The area is refused, or never confirmed as loaded.
  spawn(
    {},
    {
      script: (_task, nth) =>
        nth === 0 ? refuse("Too many areas") : undefined,
    }
  ),
  spawn(
    {},
    {
      script: (task) =>
        task.type === "blockQueryOp" ? { data: { loaded: false } } : undefined,
    }
  ),
  // The job is refused, interrupted, or its answer is gone.
  ...[0, 1, 2].flatMap((n) => [
    noSpawn({}, { script: onJob(n, refuse("JOB_CAPACITY")) }),
    noSpawn(
      {},
      { script: onJob(n, { ...refuse("interrupted"), notStarted: true }) }
    ),
    noSpawn(
      {},
      { script: onJob(n, { statusCode: 0, detailUnavailable: true }) }
    ),
  ]),
  // As steps, where only a spawn that never started may be tried again.
  {
    ...ok(
      seq(
        step("entities", spawnArgs()),
        { ...spawnArgs({ count: 2 }), tool: "entities", type: "spawn", op: 5 },
        step("entities", { op: "count", entityType: "pig" })
      )
    ),
    tool: "sequence",
  },
  ...["retry", "continue"].map((on_error): Case => ({
    tool: "sequence",
    args: seq(
      step("entities", spawnArgs(), { on_error, retry_count: 1 }),
      step("entities", spawnArgs({ count: 1 }))
    ),
    expect: "failure",
    script: onJob(0, { ...refuse("interrupted"), notStarted: true }),
  })),
  ...[
    { count: 0 },
    { count: 201 },
    { count: null },
    { owned: null },
    { owned: "no" },
    { radius: -1 },
    { pattern: "line" },
    { seed: 1.5 },
    { entityType: "" },
    { tags: ["a"] },
  ].map((more) => spawn(more, { expect: "invalid" })),
];

/** Packs that cannot take a whole batch at once, and that do not say when a job ends. */
const oldSpawnCases: Case[] = [
  spawn({}, { manyLooks: true }),
  spawn({ count: 200, radius: 30 }, { manyLooks: true }),
  noSpawn({ count: 30 }, { script: refuseSummons(3), manyLooks: true }),
  spawn(
    {},
    {
      script: onAction("append", refuse("BACKPRESSURE"), 0, 4),
      manyLooks: true,
    }
  ),
  noSpawn(
    {},
    { script: onAction("append", refuse("JOB_NOT_FOUND")), manyLooks: true }
  ),
];

// ── Lost answers and connections ───────────────────────────────────────────

const drop = (reply: Reply = { drop: true }) => reply;
const dropLater = (ms: number) => (side: Side) =>
  void setTimeout(() => void side.pack.drop(), ms);
const LOST = "JOB_TRANSPORT_UNAVAILABLE";

/** Each takes ten seconds or more, so each runs beside the others. */
const silentCases: Case[][] = [
  ...[
    { action: "capabilities" },
    create("l"),
    job("status", "l", { wait_ms: 100 }),
    job("cancel", "l"),
  ].map((args) => [fails(args, LOST, { script: onJob(0, { silent: true }) })]),
  // An upload whose answer got lost did run, and sending it again does no harm.
  [
    ok(create("l")),
    fails(append("l", 0, [say("once")]), LOST, {
      script: onJob(0, { silent: true }),
    }),
    same(append("l", 0, [say("once")])),
    same(job("results", "l")),
  ],
  // The pack stops polling, so the next request never leaves the bridge.
  [
    fails(
      seq(
        step("jobs", { action: "capabilities" }),
        step("jobs", create("l"), { on_error: "retry", retry_count: 1 }),
        step("jobs", append("l", 0, [say("a")]))
      ),
      "Sequence",
      { tool: "sequence", script: onJob(0, { pause: 11_200 }), expect: "same" }
    ),
  ],
  ...[0, 1, 2].map((n) => [
    noSpawn({}, { script: onJob(n, { silent: true }) }),
  ]),
  [
    spawn(
      {},
      { script: (_t, nth) => (nth === 0 ? { silent: true } : undefined) }
    ),
  ],
];

const droppedCases: Case[] = [
  ok(create("l")),
  ok(append("l", 0, [say("hold 60000")])),
  ...[
    { action: "capabilities" },
    create("m"),
    append("l", 1, [say("a")]),
    job("status", "l"),
    job("results", "l"),
  ].map((args) => fails(args, LOST, { script: onJob(0, drop()) })),
  // During a wait, which ends at once. The pack is still away then, or already back.
  fails(job("status", "l", { wait_ms: 1000 }), LOST, {
    before: dropLater(300),
  }),
  same(
    seq(
      step("jobs", job("status", "l", { wait_ms: 1000 }), {
        on_error: "continue",
      }),
      step("jobs", { action: "capabilities" })
    ),
    { tool: "sequence", before: dropLater(300) }
  ),
  same(
    seq(
      step("jobs", { action: "capabilities" }),
      { type: "wait", wait_time: 0.5 },
      step("jobs", { action: "capabilities" })
    ),
    { tool: "sequence", script: onJob(0, { dropAfter: 200 }) }
  ),
  // The job outlives the connection. The bridge forgets which jobs have ended.
  ok(job("cancel", "l")),
  ok(job("status", "l", { wait_ms: 1000 })),
  ok(job("status", "l", { wait_ms: 500 }), {
    before: async ({ pack }) => {
      await pack.drop();
      await pack.settle();
    },
  }),
  // Spawns: with the area, its check, each request of the job, and the removal of the area.
  ...[0, 1, 2, 3, 4].map((n) =>
    noSpawn({}, { script: (_task, nth) => (nth === n ? drop() : undefined) })
  ),
  spawn({}, { script: (_task, nth) => (nth === 5 ? drop() : undefined) }),
  same(seq(step("entities", spawnArgs()), step("entities", spawnArgs())), {
    tool: "sequence",
    script: onJob(1, drop()),
  }),
  ok({ action: "capabilities" }),
];

/** The pack is back before the bridge looks at the job again. */
const returnedCases: Case[] = [
  noSpawn(
    {},
    {
      script: (task) =>
        task.type === "blockQueryOp"
          ? { data: { loaded: false }, dropAfter: 200 }
          : undefined,
    }
  ),
];
const returnedOldCases: Case[] = [
  noSpawn(
    {},
    {
      script: onAction(
        "append",
        { ...refuse("BACKPRESSURE"), dropAfter: 5 },
        0,
        9
      ),
    }
  ),
];

const NOT_CONNECTED = `${LOST}: PackTaskError: Pack not connected`;
const offlineCases: Case[] = [
  fails({ action: "capabilities" }, NOT_CONNECTED),
  fails(create("o"), NOT_CONNECTED),
  fails(append("o", 0, [say("a")]), NOT_CONNECTED),
  fails(
    append(
      "o",
      0,
      Array.from({ length: 260 }, () => text(8192))
    ),
    NOT_CONNECTED
  ),
  fails(job("status", "o", { wait_ms: 1000 }), NOT_CONNECTED),
  fails(job("results", "o"), NOT_CONNECTED),
  noSpawn(),
  ...invalid({ action: "nope" }, append("o", 0, [])),
  fails(
    seq(
      step("jobs", { action: "capabilities" }, { on_error: "continue" }),
      step("jobs", job("cancel", "o"), { on_error: "retry", retry_count: 1 })
    ),
    "Sequence failed",
    { tool: "sequence" }
  ),
];

// ── Generated cases ────────────────────────────────────────────────────────

const oddValues: Json[] = [
  null,
  true,
  false,
  "",
  "x",
  "stone",
  "commands",
  "stop",
  "command",
  "set",
  "status",
  GENERATION,
  "$g0",
  0,
  1,
  -1,
  1.5,
  319,
  320,
  1000,
  1001,
  30000001,
  1e21,
  [],
  [1],
  {},
  at,
  { a: 1 },
  [say("a")],
  set(),
];
const oddKeys = [
  "action",
  "job_id",
  "generation",
  "kind",
  "on_error",
  "sequence",
  "operations",
  "after",
  "wait_ms",
  "type",
  "block",
  "states",
  "x",
  "from",
  "command",
  "owned",
  "seed",
  "radius",
  "pattern",
  "count",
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
    const members = Object.keys(target);
    const change = next();
    if (change < 0.25 && members.length) delete target[pick(members)];
    else if (change < 0.75 && members.length)
      target[pick(members)] = structuredClone(pick(oddValues));
    else target[pick(oddKeys)] = structuredClone(pick(oddValues));
  }
  return out;
}

/** Calls about a few jobs in any order, some of them damaged, on a pack that refuses some. */
function randomCases(count: number, seed: number, drops = false): Case[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)]!;
  const upTo = (n: number) => Math.floor(next() * (n + 1));
  const operation = (): JsonObject => {
    const place = () => ({ x: upTo(9), y: 60 + upTo(9), z: -upTo(9) });
    const states = next() < 0.4 ? { states: { b: upTo(3), a: "é" } } : {};
    const block = pick(["stone", "minecraft:glass", "a:b"]);
    return pick([
      () => say(pick(["say hi", "", "setblock 1 2 3 dirt", "hold 60000"])),
      () => set({ position: place(), block, ...states }),
      () => fill({ from: place(), to: place(), block, ...states }),
    ])();
  };
  /** The sequence number that each job probably expects. */
  const pages = new Map<string, number>();
  const request = (): JsonObject => {
    const name = `g${upTo(5)}`;
    const known = pages.has(name);
    if (!known || next() < 0.08) {
      if (!known) pages.set(name, 0);
      return create(name, next() < 0.6 ? { on_error: "continue" } : {});
    }
    return pick([
      () => ({ action: "capabilities" }),
      ...Array.from({ length: 5 }, () => () => {
        const page = pages.get(name)!;
        const sequence = next() < 0.8 ? page : upTo(page + 2);
        if (sequence === page) pages.set(name, page + 1);
        return append(
          name,
          sequence,
          Array.from({ length: 1 + upTo(5) }, operation)
        );
      }),
      () => job("status", name),
      () => job("status", name, { wait_ms: upTo(40) }),
      () => job("results", name, next() < 0.6 ? { after: upTo(9) - 1 } : {}),
      () => job(next() < 0.5 ? "seal" : "cancel", name),
    ])();
  };
  const summon = () =>
    spawnArgs({
      count: 1 + upTo(30),
      x: upTo(400) / 4 - 50,
      z: upTo(400) / 4 - 50,
      radius: upTo(60) / 4,
      ...pick<JsonObject>([
        { pattern: "ring" },
        { pattern: "grid" },
        { pattern: "scatter", seed: upTo(99999) },
      ]),
    });
  const makeCall = (): [string, JsonObject] => {
    const [tool, args]: [string, JsonObject] =
      next() < 0.2 ? ["entities", summon()] : ["jobs", request()];
    return [tool, next() < 0.3 ? mutate(args, next, pick) : args];
  };
  /** Whether both bridges refuse or accept it for the same reason. */
  const isFair = (args: JsonObject) => {
    const all = JSON.stringify(args);
    return (
      (!/"scatter"/.test(all) || /"seed":\d/.test(all)) &&
      !/"wait_ms":1000/.test(all)
    );
  };
  const makeStep = (): JsonObject => {
    const [tool, args] = makeCall();
    return step(
      tool,
      args,
      next() < 0.6
        ? { on_error: pick(["continue", "retry"]), retry_count: 1 }
        : {}
    );
  };
  const out: Case[] = [];
  while (out.length < count) {
    const [tool, args]: [string, JsonObject] =
      next() < 0.25
        ? ["sequence", seq(...Array.from({ length: 1 + upTo(5) }, makeStep))]
        : makeCall();
    if (!isFair(args)) continue;
    const trouble = upTo(2 ** 31);
    const when = upTo(6);
    const script: Script = (task, nth) => {
      if (drops) return nth === when ? { drop: true } : undefined;
      const luck = random(trouble + nth * 7919)();
      if (task.type !== "jobOp" || luck > 0.12) return;
      if (luck < 0.03) return { statusCode: 0, detailUnavailable: true };
      if (luck < 0.06) return { ...refuse("interrupted"), notStarted: true };
      return refuse(pick(["JOB_CAPACITY"]));
    };
    out.push({
      ...same(args, next() < (drops ? 0.4 : 0.5) ? { script } : {}),
      tool,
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

const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
/** Packs that leave something out of what they say. */
const PACKS: Array<[string, Setup]> = [
  ["old protocol", { legacy: true }],
  ["no job events", { capabilities: { jobEvents: false } }],
  ["no agent events", { capabilities: { agentEvents: false } }],
  ["no managed players", { capabilities: { simulatedPlayer: false } }],
];
const lanesOf: Record<Part, () => Lane[]> = {
  requests: () => [
    { groups: [["requests", lifeCases]] },
    ...PACKS.map(([name, setup]): Lane => ({
      setup,
      groups: [
        [`requests, ${name}`, lifeCases],
        [`waits, ${name}`, waitCases.filter(({ before }) => !before)],
      ],
    })),
    { groups: [["waits", waitCases]] },
    { groups: [["operations", operationCases]] },
    { groups: [["refused arguments", invalidCases]] },
    { groups: [["managed players", needsPlayerCases]] },
    { groups: [["odd answers", replyCases]] },
    {
      setup: { capabilities: { jobEvents: false } },
      groups: [
        [
          "odd answers, no job events",
          replyCases.filter(({ known }) => !known),
        ],
      ],
    },
    { setup: { promptJobs: true }, groups: [["steps", stepCases]] },
  ],
  streams: () => [
    { groups: [["backpressure", pressureCases]] },
    { groups: [["capacity", capacityCases]] },
    { groups: [["dropped receipts", receiptCases]] },
    { groups: [], after: compareClients },
    { groups: [], after: compareTogether },
    { setup: { legacy: true }, groups: [], after: compareClients },
  ],
  spawns: () => [
    { groups: [["spawns", spawnCases]] },
    ...PACKS.slice(0, 2).map(([name, setup]): Lane => ({
      setup,
      groups: [
        [`spawns, ${name}`, spawnCases.map((c) => ({ ...c, manyLooks: true }))],
      ],
    })),
    {
      setup: { noSubmit: true },
      groups: [["spawns, old jobs", oldSpawnCases]],
    },
    {
      setup: { noSubmit: true, legacy: true },
      groups: [["spawns, oldest jobs", oldSpawnCases]],
    },
  ],
  lost: () => [
    ...silentCases.map((cases, i): Lane => ({
      groups: [[`lost answer ${i + 1}`, cases]],
    })),
    { groups: [["dropped connection", droppedCases]] },
    { groups: [["pack is back", returnedCases]] },
    {
      setup: { noSubmit: true, away: 20 },
      groups: [["pack is back, old jobs", returnedOldCases]],
    },
    {
      groups: [["online", [ok({ action: "capabilities" })]]],
      offline: offlineCases,
    },
  ],
  random: () => [
    ...[0, 1, 2, 3, 4, 5].map((i): Lane => ({
      setup: {
        promptJobs: true,
        ...[{}, {}, PACKS[1]![1], PACKS[0]![1]][i % 4],
      },
      groups: [[`random calls ${i + 1}`, randomCases(250, seed * 100 + i)]],
    })),
    ...[0, 1, 2].map((i): Lane => ({
      setup: { promptJobs: true, legacy: i === 2 },
      groups: [
        [`random drops ${i + 1}`, randomCases(120, seed * 100 + 20 + i, true)],
      ],
    })),
  ],
};

async function runPart(part: Part, executable: string): Promise<boolean> {
  // The TypeScript bridge logs every connection.
  const { error } = console;
  console.error = () => {};
  const lanes = lanesOf[part]().filter(
    ({ groups }) => !only || groups.some(([name]) => name.includes(only))
  );
  // One at a time and before any call, because a free port that a bridge is about to use could go
  // to another bridge or to a call.
  const pairs: Pair[] = [];
  for (const lane of lanes)
    pairs.push(await startPair(executable, lane.setup ?? {}));
  await Promise.all(
    lanes.map(async (lane, i) => {
      const pair = pairs[i]!;
      const ids = new JobIds();
      for (const [group, cases] of lane.groups)
        await compare(pair, group, cases, ids);
      await lane.after?.(pair);
      if (lane.offline) {
        await pair.disconnect();
        for (const side of [pair.ts, pair.blood])
          side.pack.settle = () => Promise.resolve();
        await compare(pair, "no pack", lane.offline, ids);
      }
      await pair.stop();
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
for (const line of OTHER_DIFFERENCES) console.log(`- ${line}`);
process.exit(codes.every((code) => code === 0) ? 0 : 1);
