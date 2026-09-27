/** Small loaded slab-ramp regression for named-player navigation. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { McpTestClient } from "../helpers/mcp-client.js";
const c = new McpTestClient(
  "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
await c.initialize();
const evidence: unknown[] = [];
async function call(
  tool: string,
  args: Record<string, unknown>,
  allowError = false
) {
  const r = await c.callTool(tool, args);
  evidence.push({ tool, args, result: r.raw.result });
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
const command = (command: string, allowError = false) =>
  call("execute_command", { command }, allowError);
try {
  await command("tickingarea remove named_ramp", true);
  await command("tickingarea add 20 -64 16 31 -40 26 named_ramp true");
  await call("block_query", { op: "get", x: 26, y: -61, z: 24 });
  await call("agent", { action: "remove", agent: "RampWalker" }, true);
  await command("fill 26 -60 23 29 -59 25 air", true);
  await command("fill 27 -60 23 29 -60 25 stone");
  await command("fill 26 -60 23 26 -60 25 stone_block_slab");
  await command("fill 28 -59 23 28 -59 25 stone_block_slab");
  await command("fill 29 -59 23 29 -59 25 stone");
  const slab = await call("block_query", { op: "get", x: 26, y: -60, z: 24 });
  assert(slab.text.includes("slab"));
  const air = await call("block_query", { op: "get", x: 26, y: -59, z: 24 });
  assert(air.text.includes("minecraft:air"));
  await call("agent", {
    action: "create",
    name: "RampWalker",
    spawn: { x: 24, y: -60, z: 24 },
  });
  const walked = await call("agent", {
    action: "navigate",
    agent: "RampWalker",
    position: { x: 29.5, y: -58, z: 24.5 },
    wait_ms: 10000,
  });
  const data = (
    walked.raw.result!["structuredContent"] as {
      data: { action: { state: string }; position: { y: number } };
    }
  ).data;
  assert.equal(data.action.state, "completed");
  assert(Math.abs(data.position.y + 58) < 0.5);
  console.log("PASS short navigation climbs alternating slabs and full blocks");
} finally {
  await call("agent", { action: "remove", agent: "RampWalker" }, true);
  await command("fill 26 -60 23 29 -59 25 air", true);
  await command("tickingarea remove named_ramp", true);
  await c.close();
  writeFileSync("/tmp/mcp-named-ramp.json", JSON.stringify(evidence, null, 2));
}
