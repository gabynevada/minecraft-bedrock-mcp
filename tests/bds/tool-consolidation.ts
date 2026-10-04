/** Live checks for the consolidated 22-tool surface. Run after bds.sh pack --scene and bds.sh bridge. */
import { shapeCases } from "../helpers/shape-cases.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";

type RecordData = Record<string, unknown>;
const outDir = process.env["MC_SHOTS"] ?? "/tmp/mcp-consolidation-live";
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
  await check("22 tools, no removed aliases", async () => {
    const names = await client.listTools();
    assert.equal(names.length, 22);
    assert(names.includes("build_shape"));
    for (const old of [
      "spawn",
      "send_message",
      ...shapeCases().map((c) => `build_${c.shape}`),
    ]) {
      assert(!names.includes(old));
      assert((await call(old, {}, true)).isError);
    }
    assert(
      (
        await call(
          "world",
          { action: "run_command", command: "time set day" },
          true
        )
      ).isError
    );
  });
  const checkpoint = `consolidation_${Date.now()}`;
  const saved: Array<{ name: string; x: number }> = [];
  await call("execute_command", {
    command: "tickingarea add 72 -64 32 196 -44 48 consolidation_test",
  });
  try {
    // Bedrock structure snapshots are limited to 64 blocks horizontally.
    for (const [x, x2] of [
      [72, 135],
      [136, 196],
    ] as const) {
      const name = `${checkpoint}_${x}`;
      await call("execute_command", {
        command: `structure save ${name} ${x} -61 32 ${x2} -44 48 disk`,
      });
      saved.push({ name, x });
    }
    for (const { shape, params, centerX } of shapeCases()) {
      await check(
        `build_shape ${shape} places queryable geometry`,
        async () => {
          const desc = await call("build_shape", { shape, action: "describe" });
          assert(object(data(desc)["schema"])["required"]);
          const built = await call("build_shape", { shape, params });
          const found = await call("block_query", {
            op: "find",
            from: { x: centerX - 5, y: -61, z: 35 },
            to: { x: centerX + 5, y: -48, z: 45 },
            blockType: "gold_block",
          });
          assert(Number(data(found)["count"]) > 0);
          assert.equal(data(built)["requestedBlocks"], data(found)["count"]);
          assert.equal(data(built)["blocksPlaced"], data(found)["count"]);
          assert.equal(data(built)["fullyPlaced"], true);
        }
      );
    }
    await check("shape validation rejects bad parameters", async () => {
      assert(
        (
          await call(
            "build_shape",
            { shape: "sphere", params: { centerX: 80, radius: -1 } },
            true
          )
        ).isError
      );
    });
    await check(
      "sequence preflight rejects invalid shapes and batches before earlier writes",
      async () => {
        await call("execute_command", {
          command: "setblock 74 -60 34 cobblestone",
        });
        for (const step of [
          { tool: "build_shape", arguments: { shape: "cube" } },
          {
            tool: "build_shape",
            arguments: { shape: "sphere", params: { centerX: 80, radius: -1 } },
          },
          { tool: "batch", arguments: { commands: [] } },
          {
            tool: "batch",
            arguments: { commands: Array(1001).fill("time set day") },
          },
        ]) {
          const result = await call(
            "sequence",
            {
              steps: [
                {
                  tool: "execute_command",
                  arguments: { command: "setblock 74 -60 34 diamond_block" },
                },
                step,
              ],
            },
            true
          );
          assert(result.isError);
          await call("execute_command", {
            command: "testforblock 74 -60 34 cobblestone",
          });
        }
      }
    );
    await check(
      "entities.spawn supports ring, grid and scatter; query/tag/remove still work",
      async () => {
        for (const pattern of ["ring", "grid", "scatter"]) {
          const filter = {
            entityType: "pig",
            x: 80,
            y: -60,
            z: 40,
            maxDistance: 8,
          };
          const tag = `${checkpoint}_${pattern}`;
          try {
            await call("entities", {
              op: "spawn",
              entityType: "pig",
              count: 3,
              x: 80,
              y: -60,
              z: 40,
              radius: 2,
              pattern,
            });
            const count = await call("entities", { op: "count", ...filter });
            assert.equal(data(count)["count"], 3);
            await call("entities", { op: "tag_add", ...filter, tagName: tag });
            assert.equal(
              data(await call("entities", { op: "query", tags: [tag] }))[
                "count"
              ],
              3
            );
          } finally {
            await call("entities", { op: "remove", ...filter });
          }
          assert.equal(
            data(await call("entities", { op: "count", tags: [tag] }))["count"],
            0
          );
        }
        assert(
          (
            await call(
              "entities",
              {
                op: "spawn",
                entityType: "not_an_entity",
                count: 1,
                x: 80,
                y: -60,
                z: 40,
              },
              true
            )
          ).isError
        );
      }
    );
    await check(
      "sequence retains scan images/data and supports command/action/op dispatch",
      async () => {
        const r = await call("sequence", {
          steps: [
            {
              tool: "execute_command",
              type: "execute",
              command: "testforblock 0 -61 0 cobblestone",
            },
            { tool: "block_query", type: "get", x: 0, y: -61, z: 0 },
            {
              tool: "scan",
              type: "inspect",
              bounds: {
                min: { x: -2, y: -62, z: -3 },
                max: { x: 10, y: -51, z: 9 },
              },
              render: { views: ["iso", "south"] },
            },
          ],
        });
        assert.equal(r.images.length, 2);
        const steps = data(r)["results"] as RecordData[];
        assert.equal(
          object(steps[1]?.["data"])["block"],
          "minecraft:cobblestone"
        );
        assert.equal(steps[2]?.["imageCount"], 2);
      }
    );
    await check("sequence retains first-person look output", async () => {
      const r = await call("sequence", {
        steps: [
          {
            tool: "look",
            type: "execute",
            x: 15.5,
            y: -58.4,
            z: 15.5,
            look_at_x: 4,
            look_at_y: -58,
            look_at_z: 3,
            quality: "low",
          },
        ],
      });
      assert.equal(r.images.length, 1);
    });
    await check(
      "failed sequences preserve observations and distinguish stop/continue",
      async () => {
        for (const on_error of ["stop", "continue"]) {
          const r = await call(
            "sequence",
            {
              steps: [
                {
                  tool: "scan",
                  type: "inspect",
                  bounds: {
                    min: { x: 0, y: -61, z: 0 },
                    max: { x: 0, y: -61, z: 0 },
                  },
                },
                {
                  tool: "execute_command",
                  type: "execute",
                  command: "testforblock 0 -61 0 diamond_block",
                  on_error,
                },
                { tool: "world", type: "get_players" },
              ],
            },
            true
          );
          assert(r.isError);
          assert.equal(r.images.length, 1);
          assert.equal(data(r)["failed"], 1);
          assert.equal(data(r)["skipped"], on_error === "stop" ? 1 : 0);
        }
      }
    );
    await check(
      "world chat uses canonical command failures; unavailable world measurements are null",
      async () => {
        await call("world", {
          action: "send_message",
          message: "MCP tool consolidation regression",
        });
        assert(
          (
            await call(
              "world",
              {
                action: "send_message",
                target: "NoSuchTestPlayer",
                message: "test",
              },
              true
            )
          ).isError
        );
        const info = object(
          data(await call("world", { action: "get_world_info" }))["result"]
        );
        assert.equal(info["averagePing"], null);
        assert.equal(info["maxPlayers"], null);
      }
    );
  } finally {
    try {
      for (const { name, x } of saved) {
        await call("execute_command", {
          command: `structure load ${name} ${x} -61 32`,
        });
        await call("execute_command", {
          command: `structure delete ${name}`,
        });
      }
    } finally {
      await call("execute_command", {
        command: "tickingarea remove consolidation_test",
      });
    }
  }
} finally {
  await client.close();
  writeFileSync(
    join(outDir, "summary.json"),
    JSON.stringify({ results, measurements }, null, 2)
  );
}
console.log(
  `${results.filter((r) => r.passed).length}/${results.length} groups passed; artifacts: ${outDir}`
);
process.exitCode = results.every((r) => r.passed) ? 0 : 1;
