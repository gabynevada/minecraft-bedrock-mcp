/** Real Bedrock survey → validate → build fixture. Run after bds.sh up --scene.
 * Checkpoints edited blocks, not roaming entities. Rebuild the standard scene
 * before other fixtures requiring its original mobs. Disposable test worlds only. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";
import { readToolEnvelope } from "../helpers/mcp-result.js";
import type {
  Bounds3,
  SiteProposal,
  StructureCandidate,
} from "../../src/scan/types.js";

type Data = Record<string, unknown>;
type ResolvedToolOutcome = ToolCallOutcome & { exactData?: unknown };
const output = process.env["MC_SHOTS"] ?? "/tmp/mc-scan-v2";
mkdirSync(output, { recursive: true });
const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const original: Bounds3 = {
  min: { x: -1, y: -61, z: -1 },
  max: { x: 9, y: -53, z: 7 },
};
const second: Bounds3 = {
  min: { x: 11, y: -61, z: -1 },
  max: { x: 21, y: -53, z: 7 },
};
const checkpoint = `scan_v2_${Date.now().toString(36)}`;
const lease = `${checkpoint}_area`;
const timings: Array<{
  label: string;
  ms: number;
  tool: string;
  retrievalMs: number;
  resourceReads: number;
}> = [];
const checks: Array<{ name: string; passed: boolean; error?: string }> = [];
let saved = false;
let acquired = false;
let callIndex = 0;

function object(value: unknown): Data {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Data;
}
function data(outcome: ResolvedToolOutcome): Data {
  return object(outcome.exactData);
}
async function call(
  tool: string,
  args: Data,
  label: string,
  allowError = false
): Promise<ResolvedToolOutcome> {
  const startedAt = performance.now();
  const result = await client.callTool(tool, args);
  const ms = Math.round(performance.now() - startedAt);
  const retrievalStart = performance.now();
  let resourceReads = 0;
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
  timings.push({ label, ms, tool, retrievalMs, resourceReads });
  console.log(`TIME ${label}: ${ms} ms`);
  const filename = `${String(++callIndex).padStart(2, "0")}-${label}`;
  writeFileSync(
    join(output, `${filename}.json`),
    JSON.stringify(
      {
        tool,
        args,
        ms,
        retrievalMs,
        resourceReads,
        exactEnvelope: envelope,
        text: result.text,
        result: { ...result.raw.result, content: undefined },
        error: result.raw.error,
      },
      null,
      2
    )
  );
  result.images.forEach((image, i) =>
    writeFileSync(
      join(output, `${filename}-${i}.png`),
      Buffer.from(image.data, "base64")
    )
  );
  if (!allowError) assert(!result.isError, `${label}: ${result.text}`);
  return { ...result, exactData: envelope?.data };
}
async function command(command: string, label: string): Promise<void> {
  await call("execute_command", { command }, label);
}
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    checks.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, passed: false, error: String(error) });
    throw error;
  }
}
function exactSchematic(result: Data): Data {
  // The scene's villager can open the house door at any time.
  const paletteStates = (result["paletteStates"] as (Data | null)[]).map(
    (states) => {
      if (!states || !("open_bit" in states)) return states;
      const { open_bit: _open, ...fixed } = states;
      return fixed;
    }
  );
  return {
    ...Object.fromEntries(
      ["origin", "palette", "size", "voxels", "air_mode"].map((key) => [
        key,
        result[key],
      ])
    ),
    paletteStates,
  };
}
function covers(candidate: StructureCandidate, x: number, z: number): boolean {
  return (
    candidate.bounds.min.x <= x &&
    candidate.bounds.max.x >= x &&
    candidate.bounds.min.z <= z &&
    candidate.bounds.max.z >= z
  );
}

await client.connect();
try {
  await check(
    "tools/list advertises strict scan actions and rejects legacy or mixed arguments",
    async () => {
      const definition = (await client.listToolDefinitions()).find(
        (tool) => tool.name === "scan"
      );
      assert(definition, "scan missing from tools/list");
      writeFileSync(
        join(output, "scan-schema.json"),
        JSON.stringify(definition.inputSchema, null, 2)
      );
      assert.equal(definition.inputSchema.type, "object");
      const branches = definition.inputSchema["anyOf"];
      assert(
        Array.isArray(branches) && branches.length >= 3,
        "native action branches missing"
      );
      assert(
        branches.every(
          (branch) => object(branch)["additionalProperties"] === false
        )
      );
      const schema = JSON.stringify(definition.inputSchema);
      for (const action of ["survey", "inspect", "validate_site"])
        assert(schema.includes(`"${action}"`));
      for (const [index, args] of [
        { action: "structure", x: 4, y: -57, z: 3 },
        { action: "survey", target: { x: 4 } },
        { action: "inspect", bounds: original, coarse: 2 },
        { action: "validate_site", bounds: original, snapshot_id: "stale" },
      ].entries())
        assert(
          (await call("scan", args, `reject-invalid-${index}`, true)).isError
        );
    }
  );

  await command(
    `tickingarea add -4 -64 -14 24 -50 18 ${lease}`,
    "load-fixture"
  );
  acquired = true;
  // The MCP read waits for readiness; the checkpoint includes pond cells that
  // the second house temporarily replaces. Entities are deliberately excluded.
  await call(
    "block_query",
    {
      op: "read",
      bounds: {
        min: { x: -4, y: -61, z: -14 },
        max: { x: -4, y: -61, z: -14 },
      },
    },
    "fixture-ready"
  );
  await command(
    `structure save ${checkpoint} -4 -64 -14 24 -50 18 false memory`,
    "checkpoint"
  );
  saved = true;
  const before = object(
    data(
      await call(
        "schematic",
        { action: "capture", bounds: original },
        "neighbor-before"
      )
    )["result"]
  );
  assert(
    (before["palette"] as string[]).includes("minecraft:dark_oak_stairs"),
    "standard house missing; run bds.sh scene first"
  );
  await command("clone -1 -61 -1 9 -53 7 11 -61 -1", "clone-second-house");

  let survey!: Data;
  let chosen!: Bounds3;
  await check(
    "survey separates two houses and vegetation and proposes a nearby north lot",
    async () => {
      const response = await call(
        "scan",
        {
          action: "survey",
          bounds: { min: { x: -3, z: -14 }, max: { x: 23, z: 18 } },
          footprint: { width: 9, depth: 9, height: 6 },
          reference: original,
          side: "north",
          setback: 2,
          render: { views: ["top", "iso"] },
        },
        "survey-two-houses-tree"
      );
      survey = data(response);
      assert.equal(object(survey["coverage"])["complete"], true);
      assert.equal(response.images.length, 2);
      const candidates = survey["candidates"] as StructureCandidate[];
      const first = candidates.find(
        (c) => c.kind === "construction" && covers(c, 4, 3)
      );
      const cloned = candidates.find(
        (c) => c.kind === "construction" && covers(c, 16, 3)
      );
      assert(
        first && cloned && first.id !== cloned.id,
        "separate houses were merged"
      );
      assert(
        candidates.some((c) => c.kind === "vegetation" && covers(c, 10, 14)),
        "tree was not a separate vegetation candidate"
      );
      assert(candidates.every((c) => c.heuristic === true));
      const sites = survey["sites"] as SiteProposal[];
      assert(
        sites.length > 0 && sites.length <= 5,
        "no bounded site proposals"
      );
      const north = sites.find(
        (site) =>
          site.bounds.max.z <= -4 &&
          site.bounds.min.z >= -14 &&
          site.bounds.min.x >= -3 &&
          site.bounds.max.x <= 23
      );
      assert(north, "no safe north site inside the checkpoint");
      assert.equal(north.status, "unvalidated");
      chosen = north.bounds;
      assert.equal(chosen.max.x - chosen.min.x + 1, 9);
      assert.equal(chosen.max.z - chosen.min.z + 1, 9);
      assert.equal(chosen.min.y, -60);
      assert.equal(chosen.max.y, -55);
    }
  );

  await check(
    "historical survey rerender performs zero block reads",
    async () => {
      const result = data(
        await call(
          "scan",
          {
            action: "inspect",
            snapshot_id: survey["snapshot_id"],
            render: { views: ["top"] },
          },
          "rerender-survey"
        )
      );
      assert.equal(result["historical"], true);
      assert.equal(result["readCalls"], 0);
      assert.deepEqual(result["capture"], survey["capture"]);
    }
  );

  const requirements = {
    action: "validate_site",
    bounds: chosen,
    exclude: [original, second],
    setback: 2,
  };
  await check(
    "exact validation certifies the full lot and support before building",
    async () => {
      const result = data(
        await call("scan", requirements, "validate-clear-site")
      );
      assert.equal(result["status"], "clear");
      assert.equal(object(result["coverage"])["unknown"], 0);
      assert.equal(object(result["coverage"])["requested"], 9 * 9 * 7);
      assert.deepEqual(result["checks"], {
        clearance: true,
        support: true,
        exclusions: true,
      });
    }
  );
  const emptySnapshot = data(
    await call(
      "scan",
      {
        action: "inspect",
        bounds: chosen,
        render: { format: "text" },
      },
      "empty-site-snapshot"
    )
  );
  assert.equal(emptySnapshot["nonAir"], 0);

  await check(
    "typed block operations build a cabin entirely inside the checked envelope",
    async () => {
      const { min, max } = chosen;
      const centerX = Math.floor((min.x + max.x) / 2);
      const centerZ = Math.floor((min.z + max.z) / 2);
      await call(
        "blocks",
        {
          action: "sequence",
          steps: [
            {
              type: "fill_area",
              x: min.x,
              y: min.y,
              z: min.z,
              x2: max.x,
              y2: max.y,
              z2: max.z,
              block_id: "oak_planks",
              mode: "hollow",
            },
            {
              type: "fill_area",
              x: min.x,
              y: min.y,
              z: min.z,
              x2: max.x,
              y2: min.y,
              z2: max.z,
              block_id: "cobblestone",
            },
            {
              type: "fill_area",
              x: min.x,
              y: max.y,
              z: min.z,
              x2: max.x,
              y2: max.y,
              z2: max.z,
              block_id: "dark_oak_planks",
            },
            {
              type: "fill_area",
              x: centerX,
              y: min.y + 1,
              z: max.z,
              x2: centerX,
              y2: min.y + 2,
              z2: max.z,
              block_id: "air",
            },
            {
              type: "fill_area",
              x: min.x,
              y: min.y + 2,
              z: centerZ - 1,
              x2: min.x,
              y2: min.y + 3,
              z2: centerZ + 1,
              block_id: "glass",
            },
          ],
        },
        "build-neighbor"
      );
      const floor = data(
        await call(
          "block_query",
          { op: "get", x: centerX, y: min.y, z: centerZ },
          "verify-new-floor"
        )
      );
      assert.equal(floor["block"], "minecraft:cobblestone");
    }
  );

  await check(
    "old snapshot remains historical while site validation reads the changed world",
    async () => {
      const historical = data(
        await call(
          "scan",
          {
            action: "inspect",
            snapshot_id: emptySnapshot["snapshot_id"],
            render: { format: "text" },
          },
          "historical-empty-site"
        )
      );
      assert.equal(historical["readCalls"], 0);
      assert.equal(historical["historical"], true);
      assert.equal(historical["nonAir"], 0);
      const fresh = data(
        await call("scan", requirements, "validate-changed-site")
      );
      assert.equal(fresh["status"], "blocked");
      assert.equal(object(fresh["coverage"])["complete"], true);
      assert(Number(fresh["readCalls"]) > 0);
      assert(Number(fresh["issueCount"]) > 0);
    }
  );

  await check(
    "original neighboring house remains byte-for-byte identical in blocks and states",
    async () => {
      const after = object(
        data(
          await call(
            "schematic",
            { action: "capture", bounds: original },
            "neighbor-after"
          )
        )["result"]
      );
      assert.deepEqual(exactSchematic(after), exactSchematic(before));
    }
  );
  await call(
    "scan",
    {
      action: "inspect",
      bounds: { min: { x: -3, y: -61, z: -14 }, max: { x: 23, y: -51, z: 18 } },
      render: { views: ["iso", "top", "north"] },
    },
    "finished-neighborhood"
  );
} catch (error) {
  if (!checks.some((check) => !check.passed))
    checks.push({
      name: "fixture setup or final inspection",
      passed: false,
      error: String(error),
    });
  console.error(error);
  process.exitCode = 1;
} finally {
  if (saved) {
    try {
      await command(
        `structure load ${checkpoint} -4 -64 -14`,
        "restore-checkpoint"
      );
      await command(`structure delete ${checkpoint}`, "delete-checkpoint");
    } catch (error) {
      checks.push({
        name: "restore checkpoint",
        passed: false,
        error: String(error),
      });
      process.exitCode = 1;
      console.error(`Checkpoint cleanup failed: ${String(error)}`);
    }
  }
  if (acquired) {
    try {
      await command(`tickingarea remove ${lease}`, "release-fixture");
    } catch (error) {
      checks.push({
        name: "release fixture",
        passed: false,
        error: String(error),
      });
      process.exitCode = 1;
    }
  }
  await client.close();
  writeFileSync(
    join(output, "summary.json"),
    JSON.stringify({ checks, timings }, null, 2)
  );
}
console.log(
  `${checks.filter((check) => check.passed).length}/${checks.length} scan-v2 groups passed; artifacts: ${output}`
);
