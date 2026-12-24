/**
 * Runs the same jobs and free spawns through each bridge on a real server. See real.sh.
 *
 * The first bridge records its results and every later one must match them. A job runs while the
 * bridge talks, so the script waits until each job has nothing left to do before it asks again.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsClient, type JobOperation } from "../../../src/client/jobs.js";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const client = new MinecraftClient({ url, token });
await client.connect();

type Args = Record<string, unknown>;
const use = async (tool: string, args: Args) => {
  const got = await client.sdk.callTool({ name: tool, arguments: args });
  return (got.structuredContent ?? got.content) as {
    success?: boolean;
    message?: string;
    data?: Args;
  };
};
const { data: able } = await use("jobs", { action: "capabilities" });
const generation = able!["generation"] as string;
const ids = new Map<string, string>();
/** One call about job `job`, whose ID is made when it is first used. */
const job = (action: string, job: string, more: Args = {}): [string, Args] => [
  "jobs",
  { action, job, generation, ...more },
];
const append = (id: string, sequence: number, ...operations: JobOperation[]) =>
  job("append", id, { sequence, operations });
const run = (command: string): JobOperation => ({ type: "command", command });
const set = (
  x: number,
  z: number,
  block: string,
  states?: Record<string, string | number | boolean>
): JobOperation => ({
  type: "set",
  position: { x, y: -58, z },
  block,
  ...(states ? { states } : {}),
});
const fill = (
  from: [number, number, number],
  to: [number, number, number],
  block: string
): JobOperation => {
  const [a, b] = [from, to].map(([x, y, z]) => ({ x: x!, y: y!, z: z! }));
  return { type: "fill", from: a!, to: b!, block };
};
const get = (x: number, z: number): [string, Args] => [
  "block_query",
  { op: "get", x, y: -58, z },
];
const stand = {
  op: "spawn",
  entityType: "armor_stand",
  x: 9,
  y: -60,
  z: 9,
  radius: 4,
};
const nearby = { x: 9, y: -60, z: 9, maxDistance: 12 };
const step = (
  [tool, args]: [string, Args],
  more: Args = {}
): { tool: string; arguments: Args } => ({ tool, arguments: args, ...more });

const calls: [string, Args][] = [
  ["jobs", { action: "capabilities" }],
  // Every kind of operation, with blocks and states that exist and some that do not.
  job("create", "mixed", { kind: "commands", on_error: "continue" }),
  append(
    "mixed",
    0,
    set(1, 1, "stone"),
    set(2, 1, "minecraft:oak_log", { pillar_axis: "x" }),
    set(3, 1, "oak_stairs", { weirdo_direction: 2, upside_down_bit: true }),
    fill([4, -58, 1], [7, -56, 4], "glass"),
    run("setblock 1 -58 3 gold_block"),
    run("/say from a job"),
    set(8, 1, "not_a_block"),
    set(8, 2, "oak_log", { pillar_axis: "sideways" }),
    run("no_such_command"),
    run("setblock 1 -58 3 gold_block"),
    run(""),
    set(1, 5, "stone")
  ),
  job("status", "mixed"),
  job("results", "mixed"),
  job("results", "mixed", { after: 8 }),
  // The same page once more, and another one under its number.
  append("mixed", 0, set(1, 1, "dirt")),
  append("mixed", 5, set(1, 1, "dirt")),
  job("seal", "mixed"),
  job("status", "mixed", { wait_ms: 1000 }),
  append("mixed", 1, set(1, 1, "dirt")),
  job("cancel", "mixed"),
  ...[1, 2, 3, 4, 8].map((x) => get(x, 1)),
  // A job that stops at its first failure.
  job("create", "stops", { kind: "commands" }),
  append("stops", 0, set(9, 9, "stone"), run("nope"), set(9, 9, "glass")),
  job("results", "stops"),
  get(9, 9),
  // Far from everything: the pack loads those places itself.
  job("create", "far", { kind: "commands" }),
  append(
    "far",
    0,
    set(9000, 9000, "gold_block"),
    fill([9100, -58, 9000], [9115, -57, 9015], "glass"),
    run("setblock 9200 -58 9000 stone"),
    set(9000, 9001, "gold_block")
  ),
  job("seal", "far"),
  job("status", "far", { wait_ms: 1000 }),
  job("results", "far"),
  // Too many chunks for one operation.
  job("create", "wide", { kind: "commands" }),
  append("wide", 0, fill([0, 100, 0], [4095, 100, 0], "stone")),
  job("results", "wide"),
  job("create", "empty", { kind: "commands" }),
  job("cancel", "empty"),
  job("status", "empty", { wait_ms: 1000 }),
  job("status", "unknown"),
  job("status", "mixed", { generation: "older" }),
  ["jobs", { action: "create", job_id: "1", generation, kind: "commands" }],
  // Spawns without a group: near, far, too high, unknown, and more than a result lists.
  ["entities", { ...stand, count: 6 }],
  ["entities", { op: "query", entityType: "armor_stand", ...nearby }],
  ["entities", { ...stand, count: 9, pattern: "grid", owned: false }],
  ["entities", { ...stand, count: 5, pattern: "scatter", seed: 42 }],
  ["entities", { op: "count", entityType: "armor_stand", ...nearby }],
  ["entities", { op: "remove", entityType: "armor_stand", ...nearby }],
  ["entities", { ...stand, count: 40, pattern: "grid", radius: 5 }],
  ["entities", { op: "count", entityType: "armor_stand", ...nearby }],
  ["entities", { ...stand, count: 3, x: 7300, z: -7300 }],
  ["entities", { ...stand, count: 2, entityType: "not_an_entity" }],
  ["entities", { ...stand, count: 1, y: 400 }],
  ["entities", { ...stand, count: 2, radius: 0, y_offset: 1.5 }],
  // As steps.
  [
    "sequence",
    {
      steps: [
        step(job("create", "steps", { kind: "commands" })),
        step(append("steps", 0, set(12, 12, "stone")), { wait_time: 0.5 }),
        step(job("seal", "steps"), { wait_time: 0.5 }),
        step(job("status", "steps", { wait_ms: 1000 })),
        step(job("status", "unknown"), { on_error: "continue" }),
        step(["entities", { ...stand, count: 2 }]),
        step(get(12, 12)),
      ],
    },
  ],
];

/** Replaces the names of jobs with their IDs. */
function named<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value).replace(/"job":"(\w+)"/g, (_all, key: string) => {
      const id = ids.get(key) ?? `${Date.now()}_${crypto.randomUUID()}`;
      ids.set(key, id);
      return `"job_id":"${id}"`;
    })
  ) as T;
}

/** Waits until a job has done all that it was given. */
async function calm(args: Args): Promise<void> {
  if (!["append", "seal"].includes(args["action"] as string)) return;
  const { job_id } = args;
  for (let i = 0; i < 200; i++) {
    const { data } = await use("jobs", {
      action: "status",
      job_id,
      generation,
    });
    const { buffered, sealed, state } = data ?? {};
    if (!buffered && !(sealed && ["open", "running"].includes(String(state))))
      return;
    await Bun.sleep(100);
  }
  throw new Error("a job did not end");
}

/** Hides what must differ between two runs. */
function settle(value: unknown): unknown {
  const changing = ["id", "timestamp", "elapsed_ms", "server_time"];
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      changing.includes(key) || key === "durationMs" ? undefined : v
    )
      .replaceAll(generation, "WORLD")
      .replace(
        /(?:\d{13}_)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
        "UUID"
      )
  );
}

const command = (text: string) => use("execute_command", { command: text });
// Every bridge starts with the same blocks, and with far places that nothing has loaded lately.
await command("tickingarea remove_all");
await command("tickingarea add 0 -64 0 15 -50 15 parity");
await Bun.sleep(1500);
await command("fill 0 -60 0 15 -50 15 air");
await command("kill @e[type=armor_stand]");
for (const x of [9000, 9100, 9200])
  await use("blocks", {
    action: "fill_area",
    x,
    y: -58,
    z: 9000,
    x2: x + 15,
    y2: -57,
    z2: 9015,
    block_id: "air",
  });

const results: { call: string; result: unknown; ms: number }[] = [];
const record = async (call: string, play: () => Promise<unknown>) => {
  const started = performance.now();
  const result = settle(await play());
  const ms = Math.round(performance.now() - started);
  results.push({ call: call.replaceAll(generation, "WORLD"), result, ms });
};
for (const [tool, given] of calls) {
  const args = named(given);
  await record(`${tool} ${JSON.stringify(given)}`, () => use(tool, args));
  if (tool === "jobs") await calm(args);
}

// The published client streams more than the pack buffers, which takes many ticks.
const blocks = ["stone", "glass", "oak_planks"];
const stream = Array.from({ length: 6000 }, (_, i): JobOperation => ({
  type: "set",
  position: { x: i % 16, y: -56 + (Math.floor(i / 256) % 6), z: (i >> 4) % 16 },
  block: blocks[(i * 7 + (i >> 8)) % 3]!,
}));
await record("a stream of 6,000 blocks", async () => {
  const started = await new JobsClient(client.sdk).create({ kind: "commands" });
  await started.write(stream, { batchSize: 1000 });
  await started.seal();
  return started.wait();
});
for (const blockType of blocks)
  await record(`find ${blockType}`, () =>
    use("block_query", {
      op: "find",
      from: { x: 0, y: -56, z: 0 },
      to: { x: 15, y: -51, z: 15 },
      blockType,
    })
  );
// How far a job came when it is cancelled is luck. That it stops is not.
await record("a job cancelled on its way", async () => {
  const started = await new JobsClient(client.sdk).create({ kind: "commands" });
  await started.append(stream.slice(0, 1000));
  const { state, reason, accepted, completed, skipped } =
    await started.cancel();
  await Bun.sleep(300);
  const later = await started.status();
  assert.equal(later.completed, completed);
  assert.equal(completed + skipped, accepted);
  return { state, reason, accepted, stopped: completed < accepted };
});
await command("kill @e[type=armor_stand]");
await command("tickingarea remove_all");

// real.sh gives the runs that it compares a folder of their own.
const file = join(
  process.env["PARITY_DIR"] ?? tmpdir(),
  "blood-parity-jobs.json"
);
if (!existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} results`);
  for (const { call, result, ms } of results)
    console.log(
      `  ${ms} ms ${call.slice(0, 80)} -> ${JSON.stringify(result).slice(0, 200)}`
    );
  process.exit(0);
}
const wanted = JSON.parse(readFileSync(file, "utf8")) as typeof results;
let wrong = 0;
results.forEach((got, i) => {
  try {
    assert.deepEqual(got.result, wanted[i]!.result);
  } catch {
    wrong++;
    console.log(
      `DIFFERENT ${got.call.slice(0, 300)}\n  first: ${JSON.stringify(wanted[i]!.result)}\n  ${name}: ${JSON.stringify(got.result)}`
    );
  }
});
const total = (list: typeof results) =>
  list.reduce((sum, { ms }) => sum + ms, 0);
console.log(
  `${name}: ${results.length - wrong} of ${results.length} match, in ${total(results)} ms, the first bridge took ${total(wanted)} ms`
);
for (const [i, { call, ms }] of results.entries())
  if (Math.abs(ms - wanted[i]!.ms) > 400)
    console.log(`  ${ms} ms, first ${wanted[i]!.ms} ms: ${call.slice(0, 100)}`);
process.exit(wrong ? 1 : 0);
