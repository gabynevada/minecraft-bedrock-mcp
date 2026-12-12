/** Run alone on the disposable flat world. Exercise fragmented writes, exact
 * readback and candidate inspection above terrain far below the platform. */
import assert from "node:assert/strict";
import type { SchematicExport } from "../../src/scan/export.js";
import type { Bounds3, StructureCandidate } from "../../src/scan/types.js";
import { McpTestClient } from "../helpers/mcp-client.js";
import { readToolData } from "../helpers/mcp-result.js";

const client = new McpTestClient(
  "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const name = `tiles_${Date.now().toString(36)}`;
const origin = { x: 80, y: 67, z: 80 };
const bounds = { min: origin, max: { x: 95, y: 70, z: 95 } };
async function call<T>(
  tool: string,
  args: Record<string, unknown>
): Promise<T> {
  const r = await client.callTool(tool, args);
  assert(!r.isError, r.text);
  return readToolData<T>(
    { structuredContent: r.raw.result?.["structuredContent"] },
    async (uri) => (await client.readResource(uri)).result,
    tool
  );
}
async function command(command: string) {
  const r = await client.callTool("execute_command", { command });
  assert(!r.isError, r.text);
}
const pattern = Array.from(
  { length: 1024 },
  (_, i) => (i + (i >> 4) + (i >> 8)) % 2
);
const voxels: [number, number][] = [];
for (const slot of pattern) {
  const prev = voxels[voxels.length - 1];
  if (prev?.[1] === slot) prev[0]++;
  else voxels.push([1, slot]);
}
await client.connect();
let loaded = false,
  saved = false;
try {
  await command(`tickingarea add 72 -64 72 103 71 103 ${name}`);
  loaded = true;
  await call("block_query", { op: "read", bounds, format: "rle" });
  await command(`structure save ${name} 79 64 79 96 70 96 false memory`);
  saved = true;
  await command("fill 79 64 79 96 64 96 stone");
  const palette = ["minecraft:oak_planks", "minecraft:stone_bricks"];
  const times = [];
  for (let i = 0; i < 4; i++) {
    palette.reverse();
    const start = performance.now();
    const result = await call<{ placedTotal: number; fillOps: number }>(
      "schematic",
      {
        action: "place",
        origin,
        size: [16, 4, 16],
        palette,
        voxels,
      }
    );
    if (i) times.push(Math.round(performance.now() - start));
    assert.equal(result.placedTotal, 1024);
    assert.equal(result.fillOps, 1024);
    const { result: capture } = await call<{ result: SchematicExport }>(
      "schematic",
      { action: "capture", bounds, format: "rle" }
    );
    assert.deepEqual(
      capture.voxels.flatMap(([length, slot]) =>
        Array<string>(length).fill(capture.palette[slot]!)
      ),
      pattern.map((slot) => palette[slot])
    );
  }
  console.log("Verified 1,024 placements per run, elapsed ms", times);
  const render = { format: "text" };
  const survey = await call<{
    snapshot_id: string;
    candidates: StructureCandidate[];
  }>("scan", {
    action: "survey",
    bounds: { min: { x: 72, z: 72 }, max: { x: 103, z: 103 } },
    render,
  });
  const candidate = survey.candidates.find(
    (c) => c.kind === "construction" && c.columns === 256
  );
  assert(candidate, JSON.stringify(survey.candidates));
  const inspect = await call<{
    bounds: Bounds3;
    coverage: { complete: boolean; observed: number };
    materials: { block: string; count: number }[];
  }>("scan", {
    action: "inspect",
    snapshot_id: survey.snapshot_id,
    candidate_id: candidate.id,
    render,
  });
  assert(inspect.coverage.complete);
  assert.equal(inspect.coverage.observed, 5832);
  assert.deepEqual(
    Object.fromEntries(
      inspect.materials.map(({ block, count }) => [block, count])
    ),
    {
      "minecraft:oak_planks": 512,
      "minecraft:stone_bricks": 512,
      "minecraft:stone": 324,
    }
  );
  assert.deepEqual(inspect.bounds, {
    min: { x: 79, y: 54, z: 79 },
    max: { x: 96, y: 71, z: 96 },
  });
  console.log("Verified local inspection of 5,832 cells");
} finally {
  try {
    if (saved) {
      await command(`structure load ${name} 79 64 79`);
      await command(`structure delete ${name}`);
    }
  } finally {
    try {
      if (loaded) await command(`tickingarea remove ${name}`);
    } finally {
      await client.close();
    }
  }
}
