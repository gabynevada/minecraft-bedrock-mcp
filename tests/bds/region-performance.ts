/** Native region-read regression fixture. Run alone on the disposable flat world.
 * The runner owns Docker/BDS lifecycle; this fixture only reads its status.
 * Checkpointed stateful blocks test compact slices. Distant air tests genuine
 * unloaded cells and compact and sparse recovery, without asserting machine-specific timing.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Bounds3 } from "../../src/scan/types.js";
import type { SchematicExport } from "../../src/scan/export.js";
import { McpTestClient } from "../helpers/mcp-client.js";
import { readToolEnvelope } from "../helpers/mcp-result.js";

type Data = Record<string, unknown>;
type Sample = {
  block: string;
  states: Record<string, string | number | boolean>;
};
const exec = promisify(execFile);
const output = process.env["MC_REGION_OUTPUT"] ?? "/tmp/mc-region-performance";
const client = new McpTestClient(
  "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const bounds: Bounds3 = {
  min: { x: -194, y: -60, z: 80 },
  max: { x: -161, y: -57, z: 113 },
};
const checkpoint = `region_${Date.now().toString(36)}`;
const lease = `${checkpoint}_area`;
const farLease = `${checkpoint}_far`;
const farX = 32768 + (Date.now() % 1000) * 512;
const far: Bounds3 = {
  min: { x: farX, y: 128, z: farX },
  max: { x: farX + 255, y: 129, z: farX + 15 },
};
const calls: Data[] = [];
const statuses: Data[] = [];
const checks: string[] = [];
const failures: string[] = [];
let acquired = false,
  farAcquired = false,
  saved = false;
mkdirSync(output, { recursive: true });

function object(value: unknown): Data {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Data;
}
function persist(): void {
  writeFileSync(
    join(output, "results.json"),
    JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        bounds,
        far,
        calls,
        statuses,
        checks,
        failures,
        scope:
          "Real Bedrock flat world. Region capability proven through completed scan_region telemetry; readiness through loaded probes. CPU/timing guarantees are not asserted. Only this fixture may run while collecting task deltas.",
      },
      null,
      2
    )
  );
}
async function status(label: string): Promise<Data> {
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
  const value = object(JSON.parse(stdout));
  assert.equal(value["connected"], true);
  statuses.push({ label, ...value });
  persist();
  return value;
}
function counter(snapshot: Data, op: string, field: string): number {
  const tasks = object(object(snapshot["performance"])["tasks"]);
  return Number(object(tasks[`blockQueryOp.${op}`] ?? {})[field] ?? 0);
}
async function call(
  tool: string,
  args: Data,
  label: string,
  expectedError = false
) {
  const start = performance.now();
  const result = await client.callTool(tool, args);
  const ms = performance.now() - start;
  let resourceReads = 0;
  const retrievalStart = performance.now();
  const envelope = await readToolEnvelope(
    { structuredContent: result.raw.result?.["structuredContent"] },
    async (uri) => {
      resourceReads++;
      const resource = await client.readResource(uri);
      assert(!resource.error, JSON.stringify(resource.error));
      return resource.result;
    },
    label
  );
  calls.push({
    label,
    tool,
    ms,
    retrievalMs: performance.now() - retrievalStart,
    resourceReads,
    isError: result.isError,
    envelope,
  });
  assert.equal(result.isError, expectedError, `${label}: ${result.text}`);
  assert.equal(envelope.success, !expectedError);
  console.log(
    `${expectedError ? "EXPECTED_ERROR" : "PASS"} ${label}: ${Math.round(ms)} ms, ${resourceReads} resources`
  );
  return { data: object(envelope.data ?? {}), resourceReads };
}
const command = (command: string, label: string) =>
  call("execute_command", { command }, label);
function key(point: { x: number; y: number; z: number }): string {
  return `${point.x},${point.y},${point.z}`;
}
function decode(exported: SchematicExport): Map<string, Sample | null> {
  const cells = new Map<string, Sample | null>();
  const [width, height, depth] = exported.size;
  let offset = 0;
  for (const [count, index] of exported.voxels) {
    assert(Number.isInteger(count) && count > 0);
    assert(
      Number.isInteger(index) && index >= 0 && index < exported.palette.length
    );
    for (let i = 0; i < count; i++, offset++) {
      const point = {
        x: exported.origin.x + (offset % width),
        y: exported.origin.y + Math.floor(offset / (width * depth)),
        z: exported.origin.z + (Math.floor(offset / width) % depth),
      };
      cells.set(
        key(point),
        index === 0
          ? null
          : {
              block: exported.palette[index]!,
              states: exported.paletteStates[index]!,
            }
      );
    }
  }
  assert.equal(offset, width * height * depth);
  return cells;
}
function exact(data: Data, cells: number): SchematicExport {
  assert.deepEqual(data["coverage"], {
    requested: cells,
    observed: cells,
    unknown: 0,
    complete: true,
  });
  const result = data["result"] as SchematicExport;
  assert.equal(result.stats.unknown, 0);
  assert.equal(result.stats.cells, cells);
  return result;
}

try {
  await client.connect();
  await status("preflight");
  await command(
    `tickingarea add -194 -64 80 -161 -57 113 ${lease}`,
    "fixture-lease"
  );
  acquired = true;
  await call("block_query", { op: "read", bounds }, "fixture-ready");
  await command(
    `structure save ${checkpoint} -194 -60 80 -161 -49 113 false memory`,
    "checkpoint"
  );
  saved = true;
  await command("fill -194 -60 80 -161 -57 113 stone", "seed");
  await command("fill -194 -58 80 -161 -57 113 air", "clear-upper-layers");
  // A mostly empty slice with a single non-air cell at the far corner
  // must not take the all-air shortcut. Keep this inside the saved fixture.
  const edgeBox = {
    min: { x: -194, y: -57, z: 80 },
    max: { x: -179, y: -57, z: 95 },
  };
  await command("setblock -179 -57 95 gold_block", "edge-block");
  const edge = exact(
    (
      await call(
        "block_query",
        { op: "read", bounds: edgeBox, format: "rle" },
        "edge-volume"
      )
    ).data,
    256
  );
  assert.equal(edge.stats.air, 255);
  assert.equal(
    decode(edge).get(key(edgeBox.max))?.block,
    "minecraft:gold_block"
  );
  const foundAir = await call(
    "block_query",
    { op: "find", from: edgeBox.max, to: edgeBox.min, blockType: "air" },
    "edge-air"
  );
  assert.deepEqual(
    foundAir.data["matches"],
    Array.from({ length: 255 }, (_, i) => ({
      x: -194 + (i % 16),
      y: -57,
      z: 80 + Math.floor(i / 16),
    }))
  );
  const site = {
    action: "validate_site",
    bounds: { min: { ...edgeBox.min, y: -58 }, max: edgeBox.max },
  };
  const blocked = await call("scan", site, "site-with-edge-block");
  assert.equal(blocked.data["status"], "blocked");
  await command("setblock -179 -57 95 air", "clear-edge-block");
  const clear = await call("scan", site, "site-without-edge-block");
  assert.equal(clear.data["status"], "clear");
  const fixtures: Array<{ x: number; y: number; z: number } & Sample> = [
    ...[0, 1, 2, 3].map((direction) => ({
      x: -194 + direction,
      y: -58,
      z: 95,
      block: "minecraft:oak_stairs",
      states: {
        weirdo_direction: direction,
        upside_down_bit: direction % 2 === 0,
      },
    })),
    {
      x: -177,
      y: -58,
      z: 95,
      block: "minecraft:oak_log",
      states: { pillar_axis: "x" },
    },
    {
      x: -176,
      y: -58,
      z: 96,
      block: "minecraft:oak_log",
      states: { pillar_axis: "z" },
    },
    {
      x: -175,
      y: -58,
      z: 95,
      block: "minecraft:oak_slab",
      states: { "minecraft:vertical_half": "top" },
    },
    {
      x: -174,
      y: -58,
      z: 96,
      block: "minecraft:oak_slab",
      states: { "minecraft:vertical_half": "bottom" },
    },
    {
      x: -170,
      y: -58,
      z: 96,
      block: "minecraft:wooden_door",
      states: {
        direction: 1,
        door_hinge_bit: true,
        open_bit: false,
        upper_block_bit: false,
      },
    },
    {
      x: -170,
      y: -57,
      z: 96,
      block: "minecraft:wooden_door",
      states: {
        direction: 1,
        door_hinge_bit: true,
        open_bit: false,
        upper_block_bit: true,
      },
    },
    { x: -161, y: -57, z: 113, block: "minecraft:gold_block", states: {} },
  ];
  await call(
    "schematic",
    { action: "place", regions: fixtures, air_mode: "place" },
    "stateful-place"
  );
  const expected = new Map<string, Sample>();
  for (const fixture of fixtures) {
    const { data } = await call(
      "block_query",
      { op: "get", x: fixture.x, y: fixture.y, z: fixture.z },
      `native-${key(fixture)}`
    );
    assert.equal(data["block"], fixture.block);
    const actualStates = object(data["states"]);
    for (const [state, value] of Object.entries(fixture.states))
      assert.equal(actualStates[state], value);
    expected.set(key(fixture), {
      block: fixture.block,
      states: actualStates as Sample["states"],
    });
  }
  const stone = (
    await call("block_query", { op: "get", ...bounds.min }, "native-stone")
  ).data;
  const locations = [...fixtures, fixtures[0]!].map(({ x, y, z }) => ({
    x,
    y,
    z,
  }));
  const many = (
    await call(
      "block_query",
      { op: "get_many", locations },
      "stateful-get-many"
    )
  ).data;
  assert.deepEqual(
    many["blocks"],
    locations.map((p) => ({ ...p, ...expected.get(key(p)), loaded: true }))
  );
  const before = await status("stateful-before");
  const read = await call(
    "block_query",
    { op: "read", bounds },
    "stateful-region-read"
  );
  const exported = exact(read.data, 4624);
  assert.equal(
    exported.stats.scanCalls,
    3,
    "Expected bounded compact slices, including a partial final slice"
  );
  const decoded = decode(exported);
  for (let y = -60; y <= -57; y++)
    for (let z = 80; z <= 113; z++)
      for (let x = -194; x <= -161; x++) {
        const point = { x, y, z };
        const sample =
          expected.get(key(point)) ??
          (y <= -59
            ? { block: "minecraft:stone", states: stone["states"] }
            : { block: "minecraft:air", states: {} });
        assert.deepEqual(
          decoded.get(key(point)),
          sample,
          `Incorrect x/z/y order or permutation at ${key(point)}`
        );
      }
  const after = await status("stateful-after");
  assert.equal(
    counter(after, "scan_region", "completed") -
      counter(before, "scan_region", "completed"),
    3
  );
  assert.equal(
    counter(after, "scan_region", "workUnits") -
      counter(before, "scan_region", "workUnits"),
    4624
  );
  assert.equal(
    counter(after, "scan", "completed") - counter(before, "scan", "completed"),
    0
  );
  const captured = await call(
    "schematic",
    { action: "capture", bounds },
    "stateful-capture"
  );
  assert.deepEqual(decode(exact(captured.data, 4624)), decoded);
  for (const [tool, args] of [
    ["block_query", { op: "read" }],
    ["schematic", { action: "capture" }],
  ] as const) {
    const compact = await call(
      tool,
      { ...args, bounds, format: "rle" },
      `stateful-${tool}-rle`
    );
    const result = exact(compact.data, 4624);
    assert.equal(result.cells, undefined);
    assert.equal(result.regions, undefined);
    assert.equal(compact.resourceReads, 0);
    assert.deepEqual(decode(result), decoded);
    const planned = await call(
      "schematic",
      { ...result, action: "plan" },
      `plan-${tool}-rle`
    );
    assert.equal(planned.data["uniqueCells"], 4624);
  }
  const found = await call(
    "block_query",
    {
      op: "find",
      from: { ...bounds.min, y: -58 },
      to: bounds.max,
      blockType: "oak_log",
    },
    "find-logs"
  );
  assert.equal(found.data["complete"], true);
  assert.deepEqual(found.data["matches"], [
    { x: -177, y: -58, z: 95 },
    { x: -176, y: -58, z: 96 },
  ]);
  checks.push(
    "Both RLE-only tools preserve all permutations inline and round-trip through plan. Find matches logs with different pillar axes."
  );
  const subset = await call(
    "block_query",
    { op: "read", bounds: { min: bounds.min, max: { ...bounds.max, y: -59 } } },
    "deferred-subset"
  );
  assert(
    subset.resourceReads > 1,
    "Fixture must exercise exact deferred result reconstruction"
  );
  const subsetCells = decode(exact(subset.data, 2312));
  for (const [location, sample] of subsetCells)
    assert.deepEqual(sample, decoded.get(location));
  checks.push(
    "Stateful region/capture preserve all 4624 cells across negative coordinates, chunk boundaries, slice boundaries and exact deferred resources"
  );

  // One differing permutation in the final cell must defeat the full-box proof.
  const uniform = {
    min: { x: -194, y: -56, z: 80 },
    max: { x: -163, y: -49, z: 111 },
  };
  const boxRead = async (label: string) =>
    exact(
      (
        await call(
          "block_query",
          { op: "read", format: "rle", bounds: uniform },
          label
        )
      ).data,
      8192
    );
  await command(
    'fill -194 -56 80 -163 -49 111 oak_log ["pillar_axis"="x"]',
    "seed-oak"
  );
  const logs = await boxRead("uniform-logs");
  assert.deepEqual(logs.voxels, [[8192, 1]]);
  assert.equal(logs.palette[1], "minecraft:oak_log");
  assert.equal(logs.paletteStates[1]?.["pillar_axis"], "x");
  assert.equal(logs.stats.scanCalls, 1);
  await command(
    'setblock -163 -49 111 oak_log ["pillar_axis"="z"]',
    "turn-last-log"
  );
  const axes = await boxRead("mixed-axes");
  assert.deepEqual(axes.voxels, [
    [8191, 1],
    [1, 2],
  ]);
  assert.equal(axes.stats.scanCalls, 1);
  assert.equal(axes.paletteStates[1]?.["pillar_axis"], "x");
  assert.equal(axes.paletteStates[2]?.["pillar_axis"], "z");
  await command("fill -194 -56 80 -163 -49 111 air", "seed-air");
  const empty = await boxRead("uniform-air");
  assert.deepEqual(empty.voxels, [[8192, 1]]);
  assert.equal(empty.stats.air, 8192);
  assert.equal(empty.stats.scanCalls, 1);
  await command("setblock -163 -49 111 stone", "set-last-stone");
  const edgeStone = await boxRead("air-plus-stone");
  assert.deepEqual(edgeStone.voxels, [
    [8191, 1],
    [1, 2],
  ]);
  assert.equal(edgeStone.stats.scanCalls, 1);
  assert.equal(edgeStone.stats.air, 8191);
  assert.equal(edgeStone.palette[2], "minecraft:stone");
  checks.push(
    "Full-volume filters preserve uniform air, exact states and the single differing corner"
  );

  // Verify unloadedness before recovery; never infer it from distance alone.
  const initial = await call(
    "block_query",
    { op: "get", ...far.max },
    "distant-initially-unloaded",
    true
  );
  assert.equal(initial.data["loaded"], false);
  assert.equal(initial.data["block"], null);
  await command(
    `tickingarea add ${farX} 128 ${farX} ${farX + 15} 129 ${farX + 15} ${farLease}`,
    "partial-lease"
  );
  farAcquired = true;
  await call(
    "block_query",
    { op: "read", bounds: { min: far.min, max: far.min } },
    "partial-ready"
  );
  const loaded = await call(
    "block_query",
    { op: "get", ...far.min },
    "partial-known-air"
  );
  assert.equal(loaded.data["block"], "minecraft:air");
  assert.equal(loaded.data["loaded"], true);
  const unknown = await call(
    "block_query",
    { op: "get", ...far.max },
    "partial-still-unloaded",
    true
  );
  assert.equal(unknown.data["block"], null);
  const partialFind = (
    await call(
      "block_query",
      {
        op: "find",
        from: far.min,
        to: { ...far.max, y: far.min.y },
        blockType: "air",
      },
      "unloaded-find",
      true
    )
  ).data;
  assert.equal(partialFind["complete"], false);
  assert.equal(
    Number(partialFind["count"]) + Number(partialFind["unknown"]),
    4096
  );
  assert(Number(partialFind["unknown"]) > 0);
  const partialMany = (
    await call(
      "block_query",
      { op: "get_many", locations: [far.min, far.max] },
      "unloaded-get-many",
      true
    )
  ).data;
  assert.deepEqual(partialMany["coverage"], {
    requested: 2,
    observed: 1,
    unknown: 1,
    complete: false,
  });
  const recoveryBefore = await status("recovery-before");
  const recovered = await call(
    "block_query",
    { op: "read", bounds: far },
    "partial-region-recovery"
  );
  const recoveredExport = exact(recovered.data, 8192);
  assert.deepEqual(recoveredExport.palette, ["", "minecraft:air"]);
  assert.deepEqual(recoveredExport.voxels, [[8192, 1]]);
  assert.equal(recoveredExport.stats.air, 8192);
  const recoveryAfter = await status("recovery-after");
  const partialSlices =
    counter(recoveryAfter, "scan_region", "completed") -
    counter(recoveryBefore, "scan_region", "completed");
  const retryCells =
    counter(recoveryAfter, "scan_region", "workUnits") -
    counter(recoveryBefore, "scan_region", "workUnits") -
    8192;
  assert.equal(partialSlices, 8);
  assert.equal(retryCells, 7680, "Preserve the loaded 16×16×2 chunk");
  assert.equal(
    counter(recoveryAfter, "scan", "completed"),
    counter(recoveryBefore, "scan", "completed")
  );
  assert(
    counter(recoveryAfter, "loaded", "completed") >
      counter(recoveryBefore, "loaded", "completed"),
    "Recovery must attempt native region readiness"
  );
  checks.push(
    `Genuinely partial distant region recovered exact known air; ${retryCells}/8192 cells retried after native readiness probe`
  );

  const cold = {
    min: { x: farX + 2048, y: 128, z: farX },
    max: { x: farX + 2079, y: 159, z: farX + 31 },
  };
  const probe = await call(
    "block_query",
    { op: "get", ...cold.min },
    "cold-unloaded",
    true
  );
  assert.equal(probe.data["loaded"], false);
  const coldBefore = await status("cold-before");
  const coldRead = await call(
    "block_query",
    { op: "read", bounds: cold },
    "cold-region-recovery"
  );
  const air = exact(coldRead.data, 32768);
  assert.deepEqual(air.palette, ["", "minecraft:air"]);
  assert.deepEqual(air.voxels, [[32768, 1]]);
  const coldAfter = await status("cold-after");
  const slices =
    counter(coldAfter, "scan_region", "completed") -
    counter(coldBefore, "scan_region", "completed");
  assert(
    slices === 2,
    `Expected a cold slice followed by one loaded proof, got ${slices}`
  );
  assert.equal(
    counter(coldAfter, "scan", "completed"),
    counter(coldBefore, "scan", "completed")
  );
  checks.push(
    `Fully unloaded region recovered all 32768 cells in ${slices} compact reads without sparse recovery`
  );
} catch (error) {
  failures.push(String(error));
  console.error(error);
  process.exitCode = 1;
} finally {
  const cleanup = [
    ...(saved
      ? [
          `structure load ${checkpoint} -194 -60 80`,
          `structure delete ${checkpoint}`,
        ]
      : []),
    ...(acquired ? [`tickingarea remove ${lease}`] : []),
    ...(farAcquired ? [`tickingarea remove ${farLease}`] : []),
  ];
  for (const cmd of cleanup) {
    try {
      await command(cmd, "cleanup");
    } catch (error) {
      failures.push(String(error));
      process.exitCode = 1;
    }
  }
  await client.close();
  persist();
}
console.log(
  `${checks.length} native groups passed; ${failures.length} failures; results: ${output}`
);
