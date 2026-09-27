/** Destructive lifecycle tests ONLY for the disposable local-test-world compose stack. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const out = "/tmp/mcp-agent-lifecycle";
mkdirSync(out, { recursive: true });
const clients: McpTestClient[] = [];
let counter = 0;
const results: Array<{ name: string; passed: boolean; error?: string }> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connect = async (id?: string) => {
  const c = new McpTestClient(
    "http://localhost:8060",
    process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token",
    id
  );
  await c.initialize();
  clients.push(c);
  return c;
};
async function call(
  c: McpTestClient,
  name: string,
  args: Record<string, unknown>,
  error = false
): Promise<ToolCallOutcome> {
  const r = await c.callTool(name, args);
  writeFileSync(
    `${out}/${++counter}-${name}.json`,
    JSON.stringify({ args, ...r.raw.result }, null, 2)
  );
  if (!error) assert(!r.isError, r.text);
  return r;
}
const data = (r: ToolCallOutcome) =>
  (r.raw.result!["structuredContent"] as { data: AgentSnapshot }).data;
const state = async (c: McpTestClient) =>
  data(await call(c, "agent", { action: "status" }));
const docker = (...args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const p = spawn(
      "docker",
      ["compose", "-f", "docker-compose.bds-e2e.yml", ...args],
      { stdio: "inherit" }
    );
    p.on("error", reject);
    p.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`docker ${args.join(" ")} exited ${code}`))
    );
  });
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    results.push({ name, passed: false, error: String(e) });
    console.error(`FAIL ${name}: ${String(e)}`);
  }
}
let admin = await connect(),
  a = await connect("test-a");
const command = (s: string) => call(admin, "execute_command", { command: s });
try {
  assert.equal((await state(a)).lifecycle, "alive");
  await check("network client coexists without being adopted", async () => {
    const list = await call(admin, "player", { action: "list_all_players" });
    assert(list.text.includes("McpTestBot"));
    assert(list.text.includes("McpAgentA"));
    const managed = await state(a);
    assert.equal(managed.player_name, "McpAgentA");
    await call(admin, "player", {
      action: "get_info",
      player_name: "McpTestBot",
    });
  });
  await check(
    "death rejects actions; explicit respawn restores alive state",
    async () => {
      await command('kill "McpAgentA"');
      await sleep(500);
      assert.equal((await state(a)).lifecycle, "dead");
      assert(
        (await call(a, "agent", { action: "jump" }, true)).text.includes("DEAD")
      );
      const respawn = data(
        await call(a, "agent", { action: "respawn", wait_ms: 3000 })
      );
      assert.equal(respawn.lifecycle, "alive");
      assert.equal(respawn.action?.state, "completed");
      await command('tp "McpAgentA" 24 -60 20');
    }
  );
  await check(
    "occluded interaction and unloaded navigation fail explicitly",
    async () => {
      await command('tp "McpAgentA" 24 -60 20');
      await command("fill 25 -60 19 25 -58 21 stone");
      await command("setblock 26 -60 20 lever");
      assert(
        (
          await call(
            a,
            "agent",
            { action: "interact", position: { x: 26, y: -60, z: 20 } },
            true
          )
        ).text.includes("OCCLUDED")
      );
      assert(
        (
          await call(
            a,
            "agent",
            { action: "navigate", position: { x: 10000, y: -60, z: 10000 } },
            true
          )
        ).isError
      );
      await command("fill 25 -60 19 25 -58 21 air");
      await command("setblock 26 -60 20 air");
    }
  );
  await check(
    "bridge crash watchdog cancels mining; reconnect preserves player",
    async () => {
      await command("setblock 25 -60 20 bedrock");
      const before = await state(a);
      const mining = data(
        await call(a, "agent", {
          action: "mine",
          position: { x: 25, y: -60, z: 20 },
          timeout_ms: 30000,
          wait_ms: 0,
        })
      );
      assert.equal(mining.action?.state, "running");
      await docker("kill", "bridge");
      await sleep(18000);
      await docker("start", "bridge");
      await sleep(4000);
      admin = await connect();
      a = await connect("test-a");
      assert.equal((await state(a)).entity_id, before.entity_id);
      const ended = data(
        await call(
          a,
          "agent",
          { action: "status", action_id: mining.action!.action_id },
          true
        )
      );
      assert.equal(ended.action?.state, "cancelled");
      assert.equal(ended.action?.reason, "LEASE_EXPIRED");
      await command("setblock 25 -60 20 air");
    }
  );
  await check(
    "world restart reconciles player and invalidates old generation",
    async () => {
      const before = await state(a);
      await docker("restart", "minecraft-bedrock");
      let after: AgentSnapshot | undefined;
      for (let i = 0; i < 40; i++) {
        await sleep(1000);
        try {
          after = await state(a);
          if (
            after.lifecycle === "alive" &&
            after.generation !== before.generation
          )
            break;
        } catch {
          /* pack starting */
        }
      }
      assert(after?.generation && after.generation !== before.generation);
      assert.equal(after.lifecycle, "alive");
      assert.equal(after.player_name, "McpAgentA");
    }
  );
  await check(
    "last-session teardown stops actions and grace expiry disconnects",
    async () => {
      const action = data(
        await call(a, "agent", {
          action: "move",
          forward: 1,
          strafe: 0,
          duration_ms: 5000,
          wait_ms: 0,
        })
      );
      assert.equal(action.action?.state, "running");
      await a.close();
      const observer = await connect();
      await sleep(750);
      const first = await call(observer, "player", {
        action: "get_location",
        player_name: "McpAgentA",
      });
      await sleep(750);
      const second = await call(observer, "player", {
        action: "get_location",
        player_name: "McpAgentA",
      });
      const location = (r: ToolCallOutcome) =>
        (
          r.raw.result!["structuredContent"] as {
            data: { result: { x: number; y: number; z: number } };
          }
        ).data.result;
      const p1 = location(first),
        p2 = location(second);
      assert(
        Math.hypot(p1.x - p2.x, p1.y - p2.y, p1.z - p2.z) < 0.01,
        "player kept moving after session teardown"
      );
      for (let i = 0; i < 13; i++) await sleep(5000);
      const list = await call(observer, "player", {
        action: "list_all_players",
      });
      assert(!list.text.includes("McpAgentA"));
      a = await connect("test-a");
      assert.equal((await state(a)).lifecycle, "alive");
    }
  );
} finally {
  for (const c of clients) {
    try {
      await c.callTool("agent", { action: "leave" });
    } catch {
      /* closed bridge sessions */
    }
    await c.close();
  }
  writeFileSync(`${out}/checks.json`, JSON.stringify(results, null, 2));
}
console.log(
  `${results.filter((r) => r.passed).length}/${results.length} lifecycle checks passed`
);
if (results.some((r) => !r.passed)) process.exitCode = 1;
