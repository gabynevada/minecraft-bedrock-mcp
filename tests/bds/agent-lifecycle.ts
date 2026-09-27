/** Persistence acceptance: only the disposable local-test-world compose stack. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const out = "/tmp/mcp-named-lifecycle";
mkdirSync(out, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connect = async () => {
  let last: unknown;
  for (let n = 0; n < 60; n++) {
    const client = new McpTestClient(
      "http://localhost:8060",
      process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
    );
    try {
      await client.initialize();
      return client;
    } catch (e) {
      last = e;
      await sleep(500);
    }
  }
  throw new Error(`MCP did not restart: ${String(last)}`);
};

let c = await connect(),
  i = 0;
async function call(
  tool: string,
  args: Record<string, unknown>,
  allowError = false
) {
  const r = await c.callTool(tool, args);
  writeFileSync(
    `${out}/${++i}-${tool}.json`,
    JSON.stringify({ args, result: r.raw.result }, null, 2)
  );
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
const data = (r: Awaited<ReturnType<typeof call>>) =>
  (r.raw.result!["structuredContent"] as { data: AgentSnapshot }).data;
const agent = async (args: Record<string, unknown>) =>
  data(await call("agent", args));
const docker = (args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const p = spawn("docker", args, { stdio: "inherit" });
    p.on("error", reject);
    p.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`docker exit ${code}`))
    );
  });
const ready = async () => {
  for (let n = 0; n < 60; n++) {
    try {
      const r = await call("agent", { action: "list" }, true);
      if (!r.isError) return;
    } catch {
      /* restarting */
    }
    await sleep(1000);
  }
  throw new Error("World did not reconnect");
};
const checks: string[] = [];
try {
  await call(
    "execute_command",
    { command: "tickingarea remove named_spawn" },
    true
  );
  await call("execute_command", {
    command: "tickingarea add 20 -64 16 31 -40 26 named_spawn true",
  });
  await sleep(500);
  await call("agent", { action: "remove", agent: "Persistent" }, true);
  const created = await agent({
    action: "create",
    name: "Persistent",
    spawn: { x: 24, y: -60, z: 20 },
  });
  await call("execute_command", {
    command: 'replaceitem entity "Persistent" slot.hotbar 0 iron_sword 1',
  });
  await call("execute_command", {
    command: 'enchant "Persistent" sharpness 2',
  });
  const original = await agent({ action: "status", agent: "Persistent" });
  await c.close();
  c = await connect();
  const retained = await agent({ action: "join", agent: "Persistent" });
  assert.equal(retained.entity_id, original.entity_id);
  assert.equal(retained.agent_id, created.agent_id);
  checks.push("reconnect retains entity and logical identity");
  console.log(`PASS ${checks[checks.length - 1]}`);
  await agent({ action: "leave", agent: "Persistent" });
  const saved = await call("persistent_data", {
    op: "get",
    scope: "world",
    key: `mcp_agents:${created.agent_id}`,
  });
  assert(saved.text.includes("sharpness"));
  await c.close();
  await docker([
    "compose",
    "-f",
    "docker-compose.bds-e2e.yml",
    "restart",
    "bridge",
  ]);
  c = await connect();
  await ready();
  const afterBridge = await agent({ action: "join", agent: "Persistent" });
  assert.equal(afterBridge.agent_id, created.agent_id);
  assert.deepEqual(afterBridge.appearance, original.appearance);
  checks.push("bridge restart retains named appearance and saved equipment");
  console.log(`PASS ${checks[checks.length - 1]}`);
  await agent({ action: "leave", agent: "Persistent" });
  await c.close();
  // Override the normal destructive template import for this one restart.
  const override = `${out}/preserve-world.yml`;
  writeFileSync(
    override,
    'services:\n  minecraft-bedrock:\n    environment:\n      FORCE_WORLD_COPY: "false"\n'
  );
  await docker([
    "compose",
    "-f",
    "docker-compose.bds-e2e.yml",
    "-f",
    override,
    "up",
    "-d",
    "--no-deps",
    "--force-recreate",
    "minecraft-bedrock",
  ]);
  c = await connect();
  await ready();
  const savedAfter = await agent({ action: "status", agent: "Persistent" });
  assert.equal(savedAfter.agent_id, created.agent_id);
  assert.equal(savedAfter.lifecycle, "absent");
  assert.equal(savedAfter.equipment_state, "saved");
  assert.deepEqual(savedAfter.appearance, original.appearance);
  const restored = await agent({ action: "join", agent: "Persistent" });
  assert.equal(restored.agent_id, created.agent_id);
  assert.deepEqual(restored.appearance, original.appearance);
  const inventory = await call("player", {
    action: "get_inventory",
    agent: "Persistent",
  });
  assert(inventory.text.includes("iron_sword"));
  await agent({ action: "leave", agent: "Persistent" });
  const restoredRecord = await call("persistent_data", {
    op: "get",
    scope: "world",
    key: `mcp_agents:${created.agent_id}`,
  });
  assert(restoredRecord.text.includes("sharpness"));
  checks.push(
    "BDS restart preserves world registry, appearance and enchanted equipment"
  );
  console.log(`PASS ${checks[checks.length - 1]}`);
  await agent({ action: "join", agent: "Persistent" });
  await call("execute_command", { command: "gamerule keepinventory false" });
  await call("execute_command", { command: 'kill "Persistent"' });
  await sleep(250);
  await call(
    "execute_command",
    { command: "kill @e[type=item,x=24,y=-60,z=20,r=5]" },
    true
  );
  await agent({ action: "respawn", agent: "Persistent", wait_ms: 5000 });
  const empty = await call("player", {
    action: "get_inventory",
    agent: "Persistent",
  });
  assert(!empty.text.includes("iron_sword"));
  checks.push("death does not restore dropped equipment");
  console.log(`PASS ${checks[checks.length - 1]}`);
  await c.close();
  c = await connect();
  await sleep(61000);
  const suspended = await agent({ action: "status", agent: "Persistent" });
  assert.equal(suspended.lifecycle, "absent");
  assert.equal(
    (await agent({ action: "join", agent: "Persistent" })).agent_id,
    created.agent_id
  );
  checks.push("identity survives suspension beyond the old grace period");
  console.log(`PASS ${checks[checks.length - 1]}`);
} finally {
  await call("agent", { action: "remove", agent: "Persistent" }, true).catch(
    () => {}
  );
  await c.close();
  writeFileSync(`${out}/checks.json`, JSON.stringify(checks, null, 2));
}
console.log(`${checks.length} lifecycle checks passed`);
