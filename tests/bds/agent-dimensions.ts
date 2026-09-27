/** Dimension boundaries for the local test-a profile, with an independent network bot online. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const url = process.env["MCP_URL"] ?? "http://localhost:8060",
  token = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const admin = new McpTestClient(url, token),
  agent = new McpTestClient(url, token, "test-a");
const results: Array<{
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}> = [];
async function call(
  c: McpTestClient,
  tool: string,
  args: Record<string, unknown>,
  allowError = false
): Promise<ToolCallOutcome> {
  if (["agent", "look"].includes(tool) && args["action"] !== "create")
    args = { ...args, agent: "McpAgentA" };
  const r = await c.callTool(tool, args);
  results.push({ tool, args, result: r.raw.result });
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
const command = (command: string) =>
  call(admin, "execute_command", { command });
const data = (r: ToolCallOutcome): unknown =>
  (r.raw.result!["structuredContent"] as { data: unknown }).data;
try {
  await admin.initialize();
  await agent.initialize();
  await call(agent, "agent", {
    action: "create",
    name: "McpAgentA",
    spawn: { x: 24, y: -60, z: 20 },
  });
  const bot = data(
    await call(admin, "player", {
      action: "get_info",
      player_name: "McpTestBot",
    })
  ) as { result: { uniqueId: string } };
  await command('gamemode creative "McpAgentA"');
  await command('execute in nether run tp "McpAgentA" 24 120 20');
  const state = data(
    await call(agent, "agent", { action: "status" })
  ) as AgentSnapshot;
  assert.equal(state.dimension, "minecraft:nether");
  console.log("PASS managed identity survives dimension change");
  const attack = await call(
    agent,
    "agent",
    { action: "attack", entity_id: bot.result.uniqueId },
    true
  );
  assert(attack.isError);
  assert(attack.text.includes("WRONG_DIMENSION"));
  console.log("PASS cross-dimension entity action rejected");
  const view = await call(agent, "look", { quality: "low" }, true);
  assert(view.isError);
  assert(view.text.includes("UNSUPPORTED_VIEW_DIMENSION"));
  console.log(
    "PASS unsupported self view fails instead of rendering the wrong dimension"
  );
} finally {
  try {
    await command('execute in overworld run tp "McpAgentA" 24 -60 20');
    await command('gamemode survival "McpAgentA"');
    await call(agent, "agent", { action: "remove" });
  } finally {
    await agent.close();
    await admin.close();
  }
  mkdirSync("/tmp/mcp-agent-dimensions", { recursive: true });
  writeFileSync(
    "/tmp/mcp-agent-dimensions/results.json",
    JSON.stringify(results, null, 2)
  );
}
