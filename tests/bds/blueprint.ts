/** Run on a disposable flat local-test-world stack with MCP_AGENT_MODE=manual. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { McpTestClient } from "../helpers/mcp-client.js";
import type {
  BuildCell,
  BuildPattern,
  JobSummary,
} from "../../src/jobs/protocol.js";
const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const agent = "Tile" + randomUUID().slice(0, 8);
async function call<T>(tool: string, input: Record<string, unknown>) {
  const r = await client.callTool(tool, input);
  assert(!r.isError, r.text);
  return (r.raw.result!["structuredContent"] as { data: T }).data;
}
await client.connect();
const area = "test_" + agent;
const command = (command: string) => call("execute_command", { command });
try {
  await command("tickingarea add 15 -64 15 31 -45 31 " + area + " true");
  await Bun.sleep(500);
  await client.callTool("execute_command", {
    command: "fill 17 -60 17 24 -60 20 air",
  });
  await call("agent", {
    action: "create",
    name: agent,
    spawn: { x: 24, y: -60, z: 20 },
  });
  // Force the first material into the main inventory.
  for (const item of [
    "dirt",
    "stone",
    "granite",
    "andesite",
    "oak_planks",
    "spruce_planks",
    "sand",
    "glass",
    "cobblestone",
    "cyan_carpet",
    "white_carpet",
  ])
    await command("give " + agent + " " + item + " 16");
  const cap = await call<{ generation: string; server_time: number }>("jobs", {
    action: "capabilities",
  });
  const start = Date.now();
  async function build(blocks: BuildCell[] | BuildPattern) {
    const key = {
      generation: cap.generation,
      job_id: cap.server_time + Date.now() - start + "_" + randomUUID(),
    };
    let job = await call<JobSummary>("jobs", {
      ...key,
      action: "blueprint",
      agent,
      blocks,
      wait_ms: 15000,
    });
    assert(job.sealed);
    let requests = 1;
    for (let i = 0; i < 120 && ["open", "running"].includes(job.state); i++) {
      requests++;
      job = await call<JobSummary>("jobs", {
        ...key,
        action: "status",
        wait_ms: 1000,
      });
    }
    console.log(
      JSON.stringify({
        requests,
        state: job.state,
        build: job.build,
        failed: job.failures,
        elapsed: job.elapsed_ms,
      })
    );
    return job;
  }
  const cells = Array.from({ length: 12 }, (_, i) => ({
    position: { x: 17 + (i % 4), y: -60, z: 17 + Math.floor(i / 4) },
    block: i % 2 ? "white_carpet" : "cyan_carpet",
  }));
  const job = await build({
    origin: cells[0]!.position,
    rows: ["ABAB", "ABAB", "ABAB"],
    palette: { A: "cyan_carpet", B: "white_carpet" },
  });
  assert.equal(job.state, "completed");
  assert.equal(job.build?.placed, cells.length);
  assert.equal(job.build?.swaps, 2);
  assert((job.build?.moves ?? 0) > 0);
  const probe = await call<{ blocks: { block: string }[] }>("block_query", {
    op: "get_many",
    locations: cells.map((c) => c.position),
  });
  assert.deepEqual(
    probe.blocks.map((b) => b.block),
    cells.map((c) => "minecraft:" + c.block)
  );
  const resumed = await build(cells);
  assert.equal(resumed.build?.matched, cells.length);
  assert.equal(resumed.build?.attempts, 0);
  const conflict = await build([
    { position: cells[0]!.position, block: "stone" },
  ]);
  assert.equal(conflict.reason, "TARGET_OCCUPIED");
  const missing = await build([
    { position: { x: 21, y: -60, z: 19 }, block: "orange_carpet" },
  ]);
  assert.equal(missing.reason, "MISSING_MATERIAL");
} finally {
  await client.callTool("agent", { action: "remove", agent });
  await client.callTool("execute_command", {
    command: "tickingarea remove " + area,
  });
  await client.close();
}
