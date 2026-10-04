/** Live regressions for the six findings in the September 2026 evaluation.
 * Requires the local-test-world standard scene and NO online players (stop
 * the optional bot and leave managed players first). Run after bds.sh pack --scene
 * and bds.sh bridge: MCP_BRIDGE_TOKEN=e2e-token bun tests/bds/evaluation-regressions.ts
 * Temporary copy destinations are checkpointed and restored, including on failure.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";

type RecordData = Record<string, unknown>;
const outDir = process.env["MC_SHOTS"] ?? "/tmp/mcp-regressions";
mkdirSync(outDir, { recursive: true });
const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const results: Array<{ name: string; passed: boolean; error?: string }> = [];
const measurements: Array<{ label: string; ms: number }> = [];
let callIndex = 0;
function object(value: unknown): RecordData {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as RecordData;
}
function data(r: ToolCallOutcome): RecordData {
  return object(object(r.raw.result?.["structuredContent"])["data"]);
}
async function call(
  name: string,
  args: RecordData,
  allowError = false
): Promise<ToolCallOutcome> {
  const label = `${++callIndex}-${name}`;
  const start = performance.now();
  const r = await client.callTool(name, args);
  const ms = Math.round(performance.now() - start);
  measurements.push({ label, ms });
  writeFileSync(
    join(outDir, `${label}.json`),
    JSON.stringify(
      {
        args,
        ms,
        text: r.text,
        result: { ...r.raw.result, content: undefined },
      },
      null,
      2
    )
  );
  r.images.forEach((im, i) =>
    writeFileSync(
      join(outDir, `${label}-${i}.png`),
      Buffer.from(im.data, "base64")
    )
  );
  if (!allowError) assert(!r.isError, `${name}: ${r.text}`);
  return r;
}
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    const message = String(error);
    results.push({ name, passed: false, error: message });
    console.error(`FAIL ${name}: ${message}`);
  }
}
await client.connect();
try {
  await check(
    "MCP failures carry isError and structured error data",
    async () => {
      for (const [name, args] of [
        ["execute_command", { command: "testforblock 0 -61 0 diamond_block" }],
        ["block_query", { op: "get", x: 0, y: 400, z: 0 }],
        [
          "batch",
          {
            commands: [
              "testforblock 0 -61 0 cobblestone",
              "testforblock 0 -61 0 diamond_block",
              "testforblock 0 -61 0 cobblestone",
            ],
            stop_on_error: true,
          },
        ],
      ] as Array<[string, RecordData]>) {
        const r = await call(name, args, true);
        assert.equal(r.raw.result?.["isError"], true);
        assert.equal(
          object(r.raw.result?.["structuredContent"])["success"],
          false
        );
        if (name === "batch") assert.equal(data(r)["skipped"], 1);
      }
      const success = await call("execute_command", {
        command: "testforblock 0 -61 0 cobblestone",
      });
      assert.equal(success.raw.result?.["isError"], false);
      assert.equal(data(success)["successCount"], 1);
    }
  );
  await check(
    "Unloaded block is unknown; loaded air remains known",
    async () => {
      const missing = await call(
        "block_query",
        { op: "get", x: 100000, y: -61, z: 100000 },
        true
      );
      assert.equal(missing.raw.result?.["isError"], true);
      assert.equal(data(missing)["block"], null);
      assert.equal(data(missing)["loaded"], false);
      assert.match(missing.text, /unknown.*unloaded/i);
      const air = await call("block_query", {
        op: "get",
        x: 24,
        y: -55,
        z: 20,
      });
      assert.equal(data(air)["block"], "minecraft:air");
      assert.equal(data(air)["loaded"], true);
      const find = await call(
        "block_query",
        {
          op: "find",
          from: { x: 100000, y: -61, z: 100000 },
          to: { x: 100001, y: -61, z: 100000 },
          blockType: "stone",
        },
        true
      );
      assert.equal(data(find)["complete"], false);
      assert.equal(data(find)["unknown"], 2);
    }
  );
  await check(
    "Schematic capture preserves stairs, logs, slabs, doors and air",
    async () => {
      const checkpoint = `eval_copy_${Date.now()}`;
      await call("execute_command", {
        command: `structure save ${checkpoint} 24 -61 19 30 -55 23 disk`,
      });
      try {
        const fixtures = [
          { name: "stairs", x: 0, y: -56, z: -1, height: 1, target: 24 },
          { name: "log", x: 0, y: -60, z: 0, height: 1, target: 26 },
          { name: "slab", x: 0, y: -53, z: 3, height: 1, target: 28 },
          { name: "door", x: 4, y: -60, z: 6, height: 2, target: 30 },
        ];
        for (const f of fixtures) {
          const capture = await call("schematic", {
            action: "capture",
            bounds: {
              min: { x: f.x, y: f.y, z: f.z },
              max: { x: f.x, y: f.y + f.height - 1, z: f.z },
            },
          });
          assert.equal(object(data(capture)["coverage"])["complete"], true);
          const exported = object(data(capture)["result"]);
          // Exercise both exported forms, including a nonzero source origin.
          const payload: RecordData = {
            ...exported,
            origin: { x: f.target, y: -60, z: 20 },
          };
          if (f.name === "stairs" || f.name === "door")
            delete payload["regions"];
          await call("schematic", payload);
          for (let dy = 0; dy < f.height; dy++) {
            const original = data(
              await call("block_query", {
                op: "get",
                x: f.x,
                y: f.y + dy,
                z: f.z,
              })
            );
            const copy = data(
              await call("block_query", {
                op: "get",
                x: f.target,
                y: -60 + dy,
                z: 20,
              })
            );
            assert.equal(copy["block"], original["block"], f.name);
            assert.deepEqual(copy["states"], original["states"], f.name);
          }
        }
        const airCapture = object(
          data(
            await call("schematic", {
              action: "capture",
              bounds: {
                min: { x: 24, y: -55, z: 20 },
                max: { x: 24, y: -55, z: 20 },
              },
            })
          )["result"]
        );
        await call("schematic", {
          ...airCapture,
          origin: { x: 24, y: -60, z: 20 },
        });
        assert.equal(
          data(await call("block_query", { op: "get", x: 24, y: -60, z: 20 }))[
            "block"
          ],
          "minecraft:air"
        );
      } finally {
        await call("execute_command", {
          command: `structure load ${checkpoint} 24 -61 19`,
        });
        await call("execute_command", {
          command: `structure delete ${checkpoint}`,
        });
      }
    }
  );
  await check(
    "Inspect defaults to factual images and reuses snapshots for text, plans and cutaways",
    async () => {
      const base = {
        action: "inspect",
        bounds: {
          min: { x: -2, y: -62, z: -3 },
          max: { x: 10, y: -51, z: 9 },
        },
      };
      const plain = await call("scan", {
        ...base,
        render: { views: ["iso", "south"] },
      });
      assert.equal(plain.images.length, 2);
      assert.match(plain.text, /Coverage: \d+\/\d+ observed, 0 unknown/);
      assert.equal(object(data(plain)["coverage"])["complete"], true);
      assert(Number(data(plain)["nonAir"]) > 0);
      assert(
        !/windows:|doorways:|open holes:|CROSS-SECTION|FLOOR PLANS|SUMMARY/.test(
          plain.text
        )
      );
      assert.equal(data(plain)["analysis"], undefined);
      const snapshot_id = data(plain)["snapshot_id"];
      assert.equal(typeof snapshot_id, "string");
      for (const format of ["text", "plans"]) {
        const r = await call("scan", {
          action: "inspect",
          snapshot_id,
          render: { format },
        });
        assert.equal(r.images.length, 0);
        assert.equal(data(r)["historical"], true);
        assert.equal(data(r)["readCalls"], 0);
        assert.equal(r.text.includes("windows:"), false);
        assert.equal(r.text.includes("CROSS-SECTION"), true);
        assert.equal(r.text.includes("FLOOR PLANS"), format === "plans");
      }
      const cut = await call("scan", {
        action: "inspect",
        snapshot_id,
        render: { views: ["iso", "top"], cut_y: -59 },
      });
      assert.equal(cut.images.length, 2);
      assert.match(cut.text, /above the cut removed/);
      assert(!/windows:|CROSS-SECTION|FLOOR PLANS/.test(cut.text));
      assert.equal(data(cut)["readCalls"], 0);
      assert.deepEqual(data(cut)["bounds"], data(plain)["bounds"]);
    }
  );
  await check(
    "Inspect stays factual and exact block search confirms twelve glass panes",
    async () => {
      const r = await call("scan", {
        action: "inspect",
        bounds: {
          min: { x: -2, y: -62, z: -3 },
          max: { x: 10, y: -51, z: 9 },
        },
        render: { views: ["iso", "south"] },
      });
      assert.equal(r.images.length, 2);
      assert.equal(data(r)["analysis"], undefined);
      assert(!/windows:|doorways:|open holes:/.test(r.text));
      assert.equal(object(data(r)["coverage"])["complete"], true);
      const short = await call("block_query", {
        op: "find",
        from: { x: 0, y: -60, z: 0 },
        to: { x: 8, y: -57, z: 6 },
        blockType: "glass_pane",
      });
      assert.equal(data(short)["count"], 12);
    }
  );
  await check("3150-cell inspect uses at most seven scan batches", async () => {
    const started = performance.now();
    const r = await call("scan", {
      action: "inspect",
      bounds: {
        min: { x: -3, y: -61, z: -4 },
        max: { x: 11, y: -48, z: 10 },
      },
      render: { views: ["iso", "south", "top"] },
    });
    console.log(
      `3150-cell scan: ${Math.round(performance.now() - started)} ms (evaluation baseline: 15808 ms)`
    );
    const result = data(r);
    assert.equal(object(result["coverage"])["requested"], 3150);
    assert.equal(object(result["coverage"])["complete"], true);
    assert(Number(result["readCalls"]) <= 7);
  });
  await check(
    "Invalid search origins and partial camera coordinates are rejected",
    async () => {
      const origin = await call(
        "entities",
        { op: "query", maxDistance: 5 },
        true
      );
      assert.equal(origin.raw.result?.["isError"], true);
      assert.match(origin.text, /search origin/);
      const camera = await call("look", { x: 4, y: -58.4 }, true);
      assert.equal(camera.raw.result?.["isError"], true);
      assert.match(camera.text, /all three coordinates/);
    }
  );
  await check("Batch loading status reflects actual acquisition", async () => {
    // Both the ticking area and fill exceed engine limits, so this cannot write.
    const refused = await call(
      "batch",
      { commands: ["fill 100000 -60 100000 110000 -60 110000 air"] },
      true
    );
    assert.equal(data(refused)["chunkLoaded"], false);
    assert.equal(refused.raw.result?.["isError"], true);
    // This destination was restored above and is already air; the command may
    // report a no-op, but its temporary ticking area must have been acquired.
    const acquired = await call(
      "batch",
      { commands: ["fill 24 -60 20 24 -60 20 air"] },
      true
    );
    assert.equal(data(acquired)["chunkLoaded"], true);
  });
  await check("Repeatable scene has exactly four owned entities", async () => {
    const owned = await call("entities", {
      op: "count",
      tags: ["mcp_local_test_scene"],
    });
    assert.equal(data(owned)["count"], 4);
  });
} finally {
  await client.close();
  writeFileSync(
    join(outDir, "summary.json"),
    JSON.stringify({ results, measurements }, null, 2)
  );
}
console.log(
  `${results.filter((r) => r.passed).length}/${results.length} regression groups passed; artifacts: ${outDir}`
);
process.exitCode = results.every((r) => r.passed) ? 0 : 1;
