/** Run against the disposable BDS stack with docs/INTEGRATION-TESTING.md test credentials. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import { McpTestClient } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const base = process.env["MCP_URL"] ?? "http://localhost:8060";
const admin = new McpTestClient(
  base,
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const token = process.env["MCP_TEST_TEAM_TOKEN"] ?? "access-team-token";
const first = new MinecraftClient({
  url: new URL("/mcp/agent", base).href,
  token,
  controllerId: "modern-live-first",
});
const second = new MinecraftClient({
  url: new URL("/mcp/agent", base).href,
  token,
  controllerId: "modern-live-second",
});
const name = "ProtocolBuilder";
const checks: string[] = [];
const out = process.env["MCP_TEST_OUTPUT"] ?? "/tmp/mcp-modern";
mkdirSync(out, { recursive: true });
async function agent(client: MinecraftClient, args: Record<string, unknown>) {
  const result = await client.sdk.callTool({ name: "agent", arguments: args });
  assert(!result.isError, JSON.stringify(result));
  return (result.structuredContent as { data: AgentSnapshot }).data;
}
function passed(name: string) {
  checks.push(name);
  console.log(`PASS ${name}`);
}
try {
  await admin.connect();
  await first.connect();
  await second.connect();
  await admin.callTool("agent", { action: "remove", agent: name });
  assert.equal((await admin.listTools()).length, 22);
  assert.deepEqual(
    (await first.sdk.listTools()).tools.map((t) => t.name).sort(),
    ["agent", "agent_goal", "jobs", "observe"]
  );
  passed("modern SDK discovery preserves admin and restricted catalogs");
  const created = await agent(first, {
    action: "create",
    name,
    request_id: `modern-${Date.now()}`,
  });
  assert(created.entity_id && created.player_name);
  const give = await admin.callTool("execute_command", {
    command: `give ${created.player_name} diamond 3`,
  });
  assert(!give.isError, give.text);
  const inventory = await first.sdk.callTool({
    name: "agent",
    arguments: { action: "inventory", agent: name },
  });
  assert(
    JSON.stringify(inventory.structuredContent).includes("minecraft:diamond")
  );
  console.log(
    "Waiting 67 seconds with no MCP requests to exercise controller expiry…"
  );
  await Bun.sleep(67_000);
  assert.deepEqual(
    (await first.sdk.listTools()).tools.map((t) => t.name).sort(),
    ["agent", "agent_goal", "jobs", "observe"]
  );
  const joined = await agent(first, { action: "join", agent: name });
  assert.equal(joined.entity_id, created.entity_id);
  const retained = await first.sdk.callTool({
    name: "agent",
    arguments: { action: "inventory", agent: name },
  });
  assert.deepEqual(retained.structuredContent, inventory.structuredContent);
  passed(
    "same SDK client works after idle expiry; named entity and inventory survive"
  );
  await agent(first, { action: "release" });
  const handoff = await agent(second, { action: "join", agent: name });
  assert.equal(handoff.entity_id, created.entity_id);
  passed(
    "explicit controller release allows immediate takeover without respawn"
  );
  const actionId = `cancel-${Date.now()}`;
  const abort = new AbortController();
  const moving = second.sdk
    .callTool(
      {
        name: "agent",
        arguments: {
          action: "move",
          agent: name,
          forward: 1,
          duration_ms: 5000,
          wait_ms: 5000,
          request_id: actionId,
        },
      },
      { signal: abort.signal }
    )
    .catch(() => null);
  await Bun.sleep(700);
  abort.abort();
  await moving;
  await Bun.sleep(700);
  const status = await second.sdk.callTool({
    name: "agent",
    arguments: { action: "status", agent: name, action_id: actionId },
  });
  const cancelled = (status.structuredContent as { data: AgentSnapshot }).data;
  assert.equal(cancelled.action?.state, "cancelled", JSON.stringify(status));
  passed("HTTP cancellation stops the native action by request ID");
  const restart = spawnSync(
    "docker",
    ["compose", "-f", "docker-compose.bds-e2e.yml", "restart", "bridge"],
    { encoding: "utf8" }
  );
  assert.equal(restart.status, 0, restart.stderr);
  // The old process's application lease expires in the native watchdog.
  await Bun.sleep(18_000);
  const resumed = await agent(second, { action: "join", agent: name });
  assert.equal(resumed.entity_id, created.entity_id);
  const afterRestart = await second.sdk.callTool({
    name: "agent",
    arguments: { action: "inventory", agent: name },
  });
  assert.deepEqual(afterRestart.structuredContent, inventory.structuredContent);
  passed(
    "same SDK client resumes after bridge restart without a session handshake"
  );
} finally {
  await first.close().catch(() => {});
  await second.close().catch(() => {});
  const removed = await admin.callTool("agent", {
    action: "remove",
    agent: name,
  });
  assert(!removed.isError, removed.text);
  await admin.close();
  writeFileSync(
    `${out}/checks.json`,
    JSON.stringify({ passed: checks.length, checks }, null, 2)
  );
}
console.log(`${checks.length} live modern MCP checks passed`);
