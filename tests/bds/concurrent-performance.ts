/**
 * Bounded concurrency and bulk-write regression fixture for local-test-world.
 * Run after bds.sh up --scene: bun tests/bds/concurrent-performance.ts
 * Block edits use a checkpointed 32³ volume outside the scene. Owned entity groups are removed by handle.
 * Status metrics are cumulative counters/recent samples, not isolated CPU time.
 * Normal-terrain biome searches and managed-agent load require separate world
 * and agent profiles; this fixture deliberately records them as untested.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Bounds3 } from "../../src/scan/types.js";
import { McpTestClient } from "../helpers/mcp-client.js";
import { readToolEnvelope } from "../helpers/mcp-result.js";

type Data = Record<string, unknown>;
const exec = promisify(execFile);
const output =
  process.env["MC_CONCURRENT_OUTPUT"] ?? "/tmp/mc-concurrent-performance";
const samples = Number(process.env["MC_CONCURRENT_SAMPLES"] ?? 3);
assert(Number.isInteger(samples) && samples >= 1 && samples <= 10);
const client = new McpTestClient(
  "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const bounds: Bounds3 = {
  min: { x: 80, y: -60, z: 80 },
  max: { x: 111, y: -29, z: 111 },
};
const small: Bounds3 = {
  min: bounds.min,
  max: { x: 95, y: -45, z: 95 },
};
const checkpoint = `concurrent_${Date.now().toString(36)}`;
const lease = `${checkpoint}_area`;
const startedAt = performance.now();
const calls: Array<{
  label: string;
  tool: string;
  startedMs: number;
  finishedMs: number;
  ms: number;
  outputBytes: number;
  retrievalMs?: number;
  resourceReads?: number;
  imageCount?: number;
  expectedError: boolean;
  isError: boolean;
  error?: string;
  coverage?: Data;
}> = [];
const groups: Data[] = [];
const statuses: Data[] = [];
const checks: Array<{ name: string; passed: boolean; error?: string }> = [];
let acquired = false;
let saved = false;
mkdirSync(output, { recursive: true });

function object(value: unknown): Data {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Data;
}
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
}
function save(): void {
  writeFileSync(
    join(output, "results.json"),
    JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        host: `${process.platform}/${process.arch}`,
        bun: Bun.version,
        samples,
        fixture:
          "Disposable flat BDS world; preloaded, checkpointed x80..111 y-60..-29 z80..111",
        outputByteScope:
          "UTF-8 bytes of initial reserialized JSON-RPC tool response, excluding resource retrieval and HTTP/SSE framing; tool latency ends at that response, retrieval is measured separately",
        telemetryScope:
          "Cumulative operation counters and recent 256-sample latency/tick windows; not exclusive CPU time",
        untestedProfiles: [
          "Biome locate on normal terrain: requires a separate TERRAIN=1 world reset",
          "Concurrent managed agents: requires explicit agent profiles and player fixtures",
        ],
        calls,
        groups,
        statuses,
        checks,
      },
      null,
      2
    )
  );
}
async function status(label: string): Promise<Data> {
  // 8059 is internal to compose; host 8059 could belong to a different bridge.
  const { stdout } = await exec(
    "docker",
    [
      "compose",
      "-f",
      "docker-compose.bds-e2e.yml",
      "exec",
      "-T",
      "bridge",
      "bun",
      "-e",
      'const r = await fetch("http://127.0.0.1:8059/api/status"); if (!r.ok) throw new Error(String(r.status)); console.log(await r.text());',
    ],
    { timeout: 15000, maxBuffer: 1024 * 1024 }
  );
  const snapshot = object(JSON.parse(stdout));
  assert.equal(
    snapshot["connected"],
    true,
    "Disposable behavior pack is disconnected"
  );
  object(snapshot["performance"]);
  statuses.push({ label, atMs: performance.now() - startedAt, ...snapshot });
  return snapshot;
}
async function call(
  tool: string,
  args: Data,
  label: string,
  expectedError = false
) {
  const start = performance.now();
  let responseFinished: number | undefined;
  try {
    const result = await client.callTool(tool, args);
    const finished = performance.now();
    responseFinished = finished;
    let resourceReads = 0;
    const retrievalStart = performance.now();
    const structuredContent = result.raw.result?.["structuredContent"];
    const envelope =
      structuredContent === undefined
        ? undefined
        : await readToolEnvelope(
            { structuredContent },
            async (uri) => {
              resourceReads++;
              const resource = await client.readResource(uri);
              assert(!resource.error, JSON.stringify(resource.error));
              return resource.result;
            },
            label
          );
    const retrievalMs = performance.now() - retrievalStart;
    const data = envelope?.data;
    const body =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Data)
        : {};
    const row = {
      label,
      tool,
      startedMs: start - startedAt,
      finishedMs: finished - startedAt,
      ms: finished - start,
      outputBytes: Buffer.byteLength(JSON.stringify(result.raw)),
      retrievalMs,
      resourceReads,
      imageCount: result.images.length,
      expectedError,
      isError: result.isError,
      ...(result.isError ? { error: result.text } : {}),
      ...(body["coverage"] ? { coverage: object(body["coverage"]) } : {}),
    };
    calls.push(row);
    result.images.forEach((image, i) =>
      writeFileSync(
        join(output, `${label}-${i}.png`),
        Buffer.from(image.data, "base64")
      )
    );
    console.log(
      `${result.isError ? (expectedError ? "EXPECTED_ERROR" : "ERROR") : "TIME"} ${label}: ${Math.round(row.ms)} ms`
    );
    assert.equal(result.isError, expectedError, `${label}: ${result.text}`);
    return { data: body, row };
  } catch (error) {
    if (!calls.some((row) => row.label === label)) {
      const finished = responseFinished ?? performance.now();
      calls.push({
        label,
        tool,
        startedMs: start - startedAt,
        finishedMs: finished - startedAt,
        ms: finished - start,
        outputBytes: 0,
        expectedError,
        isError: true,
        error: String(error),
      });
    }
    throw error;
  }
}
const command = (command: string, label: string) =>
  call("execute_command", { command }, label);

/** Always settle every dispatched request before assertions or cleanup. */
async function drain<T>(pending: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(pending);
  const failures = settled.filter((result) => result.status === "rejected");
  if (failures.length)
    throw new Error(failures.map((result) => String(result.reason)).join("\n"));
  return settled.map((result) => {
    assert.equal(result.status, "fulfilled");
    return result.value;
  });
}
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    checks.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, passed: false, error: String(error) });
    throw error;
  } finally {
    save();
  }
}
function completed(snapshot: Data, task: string): number {
  const tasks = object(object(snapshot["performance"])["tasks"]);
  return Number(object(tasks[task] ?? {})["completed"] ?? 0);
}
function assertRead(data: Data, cells: number, block?: string): void {
  const coverage = object(data["coverage"]);
  assert.equal(coverage["complete"], true);
  assert.equal(coverage["unknown"], 0);
  assert.equal(coverage["requested"], cells);
  assert.equal(coverage["observed"], cells);
  const calls = Number(object(object(data["result"])["stats"])["scanCalls"]);
  assert(
    calls > 0 && calls <= Math.ceil(cells / 2048),
    "Loaded region exceeded its slice budget"
  );
  if (block) {
    const result = object(data["result"]);
    assert.equal(object(result["stats"])["matched"], cells);
    assert.deepEqual(result["palette"], ["", block]);
    assert.deepEqual(result["voxels"], [[cells, 1]]);
  }
}

try {
  await status("preflight");
  await client.connect();
  await command(`tickingarea add 80 -64 80 111 -29 111 ${lease}`, "lease");
  acquired = true;
  await delay(1000);
  await command(
    `structure save ${checkpoint} 80 -60 80 111 -29 111 false memory`,
    "checkpoint"
  );
  saved = true;
  await delay(5000);
  const before = await status("before-workloads");

  await check("dense 32768-cell fill confirms actual count", async () => {
    const result = await call(
      "build_shape",
      {
        shape: "cube",
        params: {
          x1: 80,
          y1: -60,
          z1: 80,
          x2: 111,
          y2: -29,
          z2: 111,
          material: "stone",
          hollow: false,
        },
      },
      "dense-cube-32768"
    );
    assert.equal(result.data["blocksPlaced"], 32768);
    assert.equal(result.data["fullyPlaced"], true);
    const after = await status("dense-fill");
    for (const task of ["cmd", "blockQueryOp.loaded", "blockWriteBatchOp"]) {
      assert.equal(
        completed(after, task) - completed(before, task),
        task === "blockWriteBatchOp" ? 1 : 0,
        `Warm fill task count: ${task}`
      );
    }
    const warmup = await call(
      "block_query",
      { op: "read", bounds: small },
      "read-warmup"
    );
    assertRead(warmup.data, 4096, "minecraft:stone");
  });

  for (const concurrency of [1, 4, 8]) {
    await check(
      `${concurrency} simultaneous reads preserve complete exact results`,
      async () => {
        await status(`concurrency-${concurrency}-before`);
        const measured: (typeof calls)[number][] = [];
        const start = performance.now();
        for (let sample = 0; sample < samples; sample++) {
          const results = await drain(
            Array.from({ length: concurrency }, (_, i) =>
              call(
                "block_query",
                { op: "read", bounds: small },
                `read-c${concurrency}-s${sample + 1}-${i + 1}`
              )
            )
          );
          for (const result of results) {
            assertRead(result.data, 4096, "minecraft:stone");
            measured.push(result.row);
          }
        }
        const elapsedMs = performance.now() - start;
        groups.push({
          label: `concurrent-read-${concurrency}`,
          concurrency,
          calls: measured.length,
          elapsedMs,
          callsPerSecond: (measured.length * 1000) / elapsedMs,
          p50Ms: percentile(
            measured.map((r) => r.ms),
            0.5
          ),
          p95Ms: percentile(
            measured.map((r) => r.ms),
            0.95
          ),
          maxMs: Math.max(...measured.map((r) => r.ms)),
          errors: measured.filter((r) => r.isError).length,
          outputBytes: measured.reduce((n, r) => n + r.outputBytes, 0),
        });
        await status(`concurrency-${concurrency}-after`);
      }
    );
  }

  await check(
    "single-block reads finish while a large read is still running",
    async () => {
      const solid = await call(
        "block_query",
        { op: "read", bounds, format: "rle" },
        "uniform-stone"
      );
      assertRead(solid.data, 32768, "minecraft:stone");
      assert.equal(
        object(object(solid.data["result"])["stats"])["scanCalls"],
        1
      );
      await command("setblock 111 -29 111 gold_block", "single-corner");
      const sparse = await call(
        "block_query",
        { op: "read", bounds, format: "rle" },
        "sparse-stone"
      );
      assertRead(sparse.data, 32768);
      const region = object(sparse.data["result"]);
      assert.equal(object(region["stats"])["scanCalls"], 1);
      assert.deepEqual(region["palette"], [
        "",
        "minecraft:stone",
        "minecraft:gold_block",
      ]);
      assert.deepEqual(region["voxels"], [
        [32767, 1],
        [1, 2],
      ]);
      // Exercise concurrent dispatch over all sixteen slices.
      await command("fill 80 -29 109 111 -29 111 gold_block", "mixed-stripe");
      for (let sample = 0; sample < samples; sample++) {
        const results = await drain([
          call(
            "block_query",
            { op: "read", bounds },
            `mixed-large-${sample + 1}`
          ),
          (async () => {
            await delay(50);
            return call(
              "block_query",
              { op: "get", ...bounds.min },
              `mixed-small-${sample + 1}`
            );
          })(),
        ]);
        const [large, cheap] = results;
        assert(large && cheap);
        assertRead(large.data, 32768);
        const result = object(large.data["result"]);
        assert.deepEqual(result["palette"], [
          "",
          "minecraft:stone",
          "minecraft:gold_block",
        ]);
        assert.deepEqual(result["voxels"], [
          [32768 - 96, 1],
          [96, 2],
        ]);
        assert.equal(cheap.data["block"], "minecraft:stone");
        assert(
          cheap.row.finishedMs < large.row.finishedMs,
          "Cheap read waited until after the entire large read"
        );
        groups.push({
          label: "mixed-read",
          sample: sample + 1,
          largeMs: large.row.ms,
          smallMs: cheap.row.ms,
          smallFinishedFirst: true,
        });
      }
    }
  );

  await check("a full survey permits a concurrent cheap read", async () => {
    const [survey, cheap] = await drain([
      call(
        "scan",
        {
          action: "survey",
          bounds: { min: { x: 0, z: 0 }, max: { x: 63, z: 63 } },
          render: { format: "text" },
        },
        "mixed-survey"
      ),
      delay(50).then(() =>
        call("block_query", { op: "get", ...bounds.min }, "mixed-survey-small")
      ),
    ]);
    assert(survey && cheap);
    assert.equal(object(survey.data["coverage"])["complete"], true);
    assert.equal(cheap.data["block"], "minecraft:stone");
    assert(
      cheap.row.finishedMs < survey.row.finishedMs,
      "Cheap read waited until after the entire survey"
    );
    groups.push({
      label: "mixed-survey",
      surveyMs: survey.row.ms,
      smallMs: cheap.row.ms,
      smallFinishedFirst: true,
    });
  });

  await check("high-quality look permits a concurrent cheap read", async () => {
    const results = await drain([
      call(
        "look",
        {
          x: 15.5,
          y: -58.4,
          z: 15.5,
          look_at_x: 4,
          look_at_y: -58,
          look_at_z: 3,
          quality: "high",
        },
        "mixed-look-high"
      ),
      (async () => {
        await delay(50);
        return call(
          "block_query",
          { op: "get", ...bounds.min },
          "mixed-look-small"
        );
      })(),
    ]);
    const [look, cheap] = results;
    assert(look && cheap);
    assert.equal(look.row.imageCount, 1);
    assert.equal(cheap.data["block"], "minecraft:stone");
    assert(
      cheap.row.finishedMs < look.row.finishedMs,
      "Cheap read waited until after the entire high-quality view"
    );
    groups.push({
      label: "mixed-look-high",
      lookMs: look.row.ms,
      smallMs: cheap.row.ms,
      smallFinishedFirst: true,
      image: "mixed-look-high-0.png",
      outputBytes: look.row.outputBytes,
    });
  });

  await check(
    "three warm sparse builds place exactly 16 diagonal blocks",
    async () => {
      for (let sample = 1; sample <= 3; sample++) {
        await command(
          "fill 80 -60 80 111 -29 111 air",
          `sparse-clear-${sample}`
        );
        const result = await call(
          "build_shape",
          {
            shape: "line",
            params: {
              x1: 80,
              y1: -60,
              z1: 80,
              x2: 95,
              y2: -45,
              z2: 95,
              material: "gold_block",
            },
          },
          `sparse-line-16-${sample}`
        );
        assert.equal(result.data["blocksPlaced"], 16);
        assert.equal(result.data["fullyPlaced"], true);
        const read = await call(
          "block_query",
          {
            op: "read",
            bounds: small,
            palette: ["gold_block"],
          },
          `sparse-readback-${sample}`
        );
        assertRead(read.data, 4096);
        assert.equal(
          object(object(read.data["result"])["stats"])["matched"],
          16
        );
        const negative = await call(
          "block_query",
          {
            op: "get",
            x: 81,
            y: -60,
            z: 80,
          },
          `sparse-air-control-${sample}`
        );
        assert.equal(negative.data["block"], "minecraft:air");
      }
    }
  );

  await check(
    "schematic keeps states, clears air and orders supports before door halves",
    async () => {
      await command("fill 80 -60 80 111 -29 111 air", "schematic-clear");
      await command("setblock 104 -59 100 stone", "seed-known-air");
      const door = { direction: 1, door_hinge_bit: true, open_bit: false };
      const fixtures = [
        {
          x: 100,
          y: -58,
          z: 100,
          block: "minecraft:wooden_door",
          states: { ...door, upper_block_bit: true },
        },
        {
          x: 100,
          y: -59,
          z: 100,
          block: "minecraft:wooden_door",
          states: { ...door, upper_block_bit: false },
        },
        {
          x: 101,
          y: -59,
          z: 100,
          block: "minecraft:oak_stairs",
          states: { weirdo_direction: 2, upside_down_bit: false },
        },
        {
          x: 102,
          y: -59,
          z: 100,
          block: "minecraft:oak_log",
          states: { pillar_axis: "x" },
        },
        {
          x: 103,
          y: -59,
          z: 100,
          block: "minecraft:oak_slab",
          states: { "minecraft:vertical_half": "top" },
        },
        { x: 104, y: -59, z: 100, block: "minecraft:air", states: {} },
      ];
      await call(
        "schematic",
        {
          action: "place",
          air_mode: "place",
          regions: [
            ...fixtures,
            { x: 100, y: -60, z: 100, x2: 104, block: "stone" },
          ],
        },
        "stateful-schematic"
      );
      await delay(150);
      const actual = await drain(
        fixtures.map((fixture, i) =>
          call(
            "block_query",
            { op: "get", x: fixture.x, y: fixture.y, z: fixture.z },
            `stateful-verify-${i + 1}`
          )
        )
      );
      for (let i = 0; i < fixtures.length; i++) {
        const wanted = fixtures[i]!;
        const got = actual[i]!.data;
        assert.equal(got["block"], wanted.block);
        for (const [state, value] of Object.entries(wanted.states)) {
          assert.equal(
            object(got["states"])[state],
            value,
            `${wanted.block}.${state}`
          );
        }
      }
    }
  );

  await check(
    "partial schematic failures retain exact counts and continue later operations",
    async () => {
      const result = await call(
        "schematic",
        {
          action: "place",
          regions: [
            { x: 106, y: -59, z: 100, block: "diamond_block" },
            {
              x: 107,
              y: -59,
              z: 100,
              block: "minecraft:concurrent_fixture_missing_block",
            },
            { x: 108, y: -59, z: 100, block: "gold_block" },
          ],
        },
        "schematic-partial-error",
        true
      );
      assert.equal(result.data["requestedTotal"], 3);
      assert.equal(result.data["placedTotal"], 2);
      assert.equal(result.data["missing"], 1);
      assert.equal((result.data["failures"] as unknown[]).length, 1);
      const readbacks = await drain(
        [106, 107, 108].map((x) =>
          call(
            "block_query",
            { op: "get", x, y: -59, z: 100 },
            `partial-verify-${x}`
          )
        )
      );
      assert.deepEqual(
        readbacks.map((r) => r.data["block"]),
        ["minecraft:diamond_block", "minecraft:air", "minecraft:gold_block"]
      );
    }
  );

  await check(
    "warm camera uses exact rays and no additional lease",
    async () => {
      const start = await status("camera-ready");
      const view = await call(
        "look",
        {
          x: 96,
          y: -57,
          z: 96,
          distance: 8,
          quality: "low",
          yaw: 0,
          pitch: 45,
        },
        "warm-camera"
      );
      assert.equal(view.row.imageCount, 1);
      const end = await status("camera-done");
      assert.equal(completed(end, "cmd"), completed(start, "cmd"));
      assert.equal(
        completed(end, "blockQueryOp.loaded") -
          completed(start, "blockQueryOp.loaded"),
        0
      );
      const rays = (s: Data) =>
        Number(
          object(
            object(object(s["performance"])["tasks"])["blockQueryOp.view"]
          )["workUnits"]
        );
      assert.equal(rays(end) - rays(start), 96 * 54);
    }
  );

  await check(
    "scan filters out-of-bounds entities before truncation",
    async () => {
      const handles: string[] = [];
      try {
        for (const [x, count] of [
          [99, 65],
          [96, 1],
        ] as const) {
          const spawn = await call(
            "entities",
            {
              op: "spawn",
              entityType: "minecraft:armor_stand",
              x,
              y: -60,
              z: 90,
              radius: 0,
              count,
              owned: true,
            },
            "spawn-" + count
          );
          handles.push(String(spawn.data["group_id"]));
          assert.equal(spawn.data["spawned"], count);
        }
        const scan = await call(
          "scan",
          {
            action: "inspect",
            bounds: {
              min: { x: 95, y: -60, z: 83 },
              max: { x: 97, y: -57, z: 97 },
            },
            render: { format: "text" },
          },
          "crowded-scan"
        );
        const entities = scan.data["entities"] as Data[];
        assert.equal(entities.length, 1);
        assert.equal(entities[0]!["typeId"], "minecraft:armor_stand");
        assert(Number(entities[0]!["x"]) < 98);
      } finally {
        await drain(
          handles.map((group_id, i) =>
            call(
              "entities",
              { op: "group_remove", group_id },
              "remove-group-" + i
            )
          )
        );
      }
    }
  );

  await check(
    "bridge exposes task and tick telemetry after concurrent work",
    async () => {
      await delay(5000);
      const after = await status("after-workloads");
      const perfBefore = object(before["performance"]);
      const perfAfter = object(after["performance"]);
      assert(
        Number(object(perfAfter["tickIntervalsMs"])["count"]) >
          Number(object(perfBefore["tickIntervalsMs"])["count"])
      );
      const tasks = object(perfAfter["tasks"]);
      const writes = object(tasks["blockWriteBatchOp"]);
      assert(Number(writes["completed"]) > 0);
      assert(Number(object(writes["executionMs"])["count"]) > 0);
      assert.equal(after["queueDepth"], 0);
    }
  );
} catch (error) {
  if (!checks.some((entry) => !entry.passed))
    checks.push({ name: "fixture setup", passed: false, error: String(error) });
  console.error(error);
  process.exitCode = 1;
} finally {
  if (saved) {
    try {
      await command(
        `structure load ${checkpoint} 80 -60 80`,
        "restore-checkpoint"
      );
      await command(`structure delete ${checkpoint}`, "delete-checkpoint");
    } catch (error) {
      checks.push({
        name: "restore checkpoint",
        passed: false,
        error: String(error),
      });
      console.error(`Checkpoint cleanup failed: ${String(error)}`);
      process.exitCode = 1;
    }
  }
  if (acquired) {
    try {
      await command(`tickingarea remove ${lease}`, "release-lease");
    } catch (error) {
      checks.push({
        name: "release lease",
        passed: false,
        error: String(error),
      });
      process.exitCode = 1;
    }
  }
  await client.close();
  save();
}
console.log(
  `${checks.filter((entry) => entry.passed).length}/${checks.length} groups passed; artifacts: ${output}`
);
