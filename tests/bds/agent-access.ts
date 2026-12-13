/** Restricted MCP acceptance test. Run only against the disposable test world.
 * Configure MCP_AGENT_CREDENTIALS as documented in docs/INTEGRATION-TESTING.md before running.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const url = process.env["MCP_URL"] ?? "http://localhost:8060";
let admin = new McpTestClient(
  url,
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const teamToken = process.env["MCP_TEST_TEAM_TOKEN"] ?? "access-team-token";
const otherToken = process.env["MCP_TEST_OTHER_TOKEN"] ?? "access-other-token";
const team = () => new McpTestClient(url, teamToken, "admin", "/mcp/agent");
let a = team();
const b = new McpTestClient(url, otherToken, undefined, "/mcp/agent");
const out = process.env["MC_SHOTS"] ?? "/tmp/mcp-agent-access";
mkdirSync(out, { recursive: true });
const names = ["AccessBuilder", "AccessVisible", "AccessHidden"];
const quotaName = "AccessOverQuota";
const fixtureNames = [...names, quotaName];
const checks: { name: string; passed: boolean; error?: string }[] = [];
let counter = 0;
async function call(
  client: McpTestClient,
  tool: string,
  args: Record<string, unknown>,
  allowError = false
) {
  const r = await client.callTool(tool, args);
  const label = `${++counter}-${tool}`;
  writeFileSync(
    `${out}/${label}.json`,
    JSON.stringify({ args, result: r.raw }, null, 2)
  );
  r.images.forEach((image, i) =>
    writeFileSync(`${out}/${label}-${i}.png`, Buffer.from(image.data, "base64"))
  );
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
function data<T>(r: ToolCallOutcome): T {
  assert(r.raw.result, "Expected a successful tool response");
  return (r.raw.result["structuredContent"] as { data: T }).data;
}
const command = (command: string, allowError = false) =>
  call(admin, "execute_command", { command }, allowError);
async function agent(client: McpTestClient, args: Record<string, unknown>) {
  return data<AgentSnapshot>(await call(client, "agent", args));
}
async function removeFixtureAgent(name: string) {
  const result = await call(
    admin,
    "agent",
    { action: "remove", agent: name },
    true
  );
  assert(
    !result.isError || result.text.includes("AGENT_NOT_FOUND"),
    `Could not clean up fixture agent ${name}: ${result.text}`
  );
}
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    checks.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    checks.push({ name, passed: false, error: String(e) });
    console.error(`FAIL ${name}: ${String(e)}`);
  }
}
try {
  await admin.connect();
  await a.connect();
  await b.connect();
  await command("tickingarea remove access_fixture", true);
  await command("tickingarea add 20 -64 16 31 -40 28 access_fixture true");
  await new Promise((r) => setTimeout(r, 500));
  for (const name of fixtureNames) await removeFixtureAgent(name);
  await command("fill 23 -60 20 29 -57 25 air", true);
  await command("testforblock 24 -61 20 grass_block");
  await command("fill 23 -60 23 25 -58 23 stone");
  await command("testforblock 24 -59 23 stone");
  assert((await command("testforblock 24 -59 22 stone", true)).isError);
  const creationRequest = `access-${Date.now()}`;
  const first = await agent(a, {
    action: "create",
    name: names[0],
    request_id: creationRequest,
  });
  const visible = await agent(a, { action: "create", name: names[1] });
  const hidden = await agent(b, { action: "create", name: names[2] });
  // Administrative fixture setup, followed by tests that use only the restricted connection.
  await command(`tp ${visible.player_name} 25 -60 22`);
  await command(`tp ${hidden.player_name} 24.5 -60 24.5`);
  await command(`give ${first.player_name} diamond_pickaxe 1`);
  await command(`give ${first.player_name} stone 3`);
  await agent(a, { action: "turn", agent: names[0], yaw: 0, pitch: 0 });
  await check(
    "named creation uses assigned spawn and retries preserve identity",
    async () => {
      const retry = await agent(a, {
        action: "create",
        name: names[0],
        request_id: creationRequest,
      });
      assert.equal(retry.agent_id, first.agent_id);
      assert.equal(retry.entity_id, first.entity_id);
      assert.notEqual(first.entity_id, visible.entity_id);
      assert(
        first.position &&
          Math.abs(first.position.x - 24.5) < 1 &&
          Math.abs(first.position.z - 20.5) < 1
      );
    }
  );
  await check("restricted discovery and direct admin calls", async () => {
    assert.deepEqual((await a.listTools()).sort(), [
      "agent",
      "agent_goal",
      "jobs",
      "observe",
    ]);
    const names = await admin.listTools();
    assert.equal(names.length, 23);
    assert(names.includes("embodied_agent"));
    assert((await call(a, "embodied_agent", { action: "list" }, true)).isError);
    for (const tool of [
      "execute_command",
      "player",
      "blocks",
      "look",
      "scan",
      "sequence",
      "batch",
    ])
      assert((await call(a, tool, { command: "say bypass" }, true)).isError);
  });
  await check(
    "ownership filters list, reads and control; quota spans connections",
    async () => {
      const list = data<{ agents: AgentSnapshot[] }>(
        await call(a, "agent", { action: "list" })
      );
      assert.deepEqual(
        list.agents.map((s) => s.name ?? "").sort(),
        names.slice(0, 2).sort()
      );
      for (const action of ["status", "inventory", "join", "stop"])
        assert(
          (
            await call(a, "agent", { action, agent_id: hidden.agent_id }, true)
          ).text.includes("AGENT_ACCESS_DENIED")
        );
      assert(
        (
          await call(a, "observe", { agent_id: hidden.agent_id }, true)
        ).text.includes("AGENT_ACCESS_DENIED")
      );
      const another = team();
      try {
        await another.connect();
        assert(
          (
            await call(
              another,
              "agent",
              { action: "create", name: quotaName },
              true
            )
          ).text.includes("AGENT_QUOTA_EXCEEDED"),
          "Expected the third team agent to exceed its quota; configure team max_agents=2 as documented in docs/INTEGRATION-TESTING.md"
        );
      } finally {
        await another.close();
        // A misconfigured quota or regression can create this agent. Remove it
        // immediately so it cannot obstruct the later vision/placement checks.
        await removeFixtureAgent(quotaName);
      }
    }
  );
  await check("spawn, lifecycle, camera and batch bypasses fail", async () => {
    for (const args of [
      { action: "join", agent: names[0], spawn: { x: 0, y: 80, z: 0 } },
      { action: "remove", agent: names[0] },
      { action: "leave", agent: names[0] },
      { action: "batch", agent: names[0], steps: [{ action: "remove" }] },
      {
        action: "batch",
        agent: names[0],
        steps: [{ action: "turn", agent_id: hidden.agent_id, yaw: 90 }],
      },
      {
        action: "batch",
        agent: names[0],
        steps: [{ action: "batch", steps: [] }],
      },
    ])
      assert((await call(a, "agent", args, true)).isError);
    assert(
      (await call(a, "observe", { agent: names[0], x: 0, y: 80, z: 0 }, true))
        .isError
    );
    const current = await agent(a, { action: "status", agent: names[0] });
    assert(
      current.position &&
        Math.abs(current.position.x - 24.5) < 1 &&
        Math.abs(current.position.z - 20.5) < 1
    );
  });
  await check(
    "character vision includes visible IDs and omits the character behind the wall",
    async () => {
      const result = await call(a, "observe", {
        agent: names[0],
        quality: "low",
      });
      assert.equal(result.images.length, 1);
      assert(!result.text.includes("Behind blocks"));
      const observation = data<{
        generation: string;
        tick: number;
        self: AgentSnapshot;
        inventory: { slots: unknown[] };
        movement: { forward: boolean };
        render: {
          status: string;
          started_at: number;
          completed_at: number;
          atomic: boolean;
          snapshot_captured_after_render: boolean;
        };
        camera: { eye: { x: number; y: number; z: number } };
        visible: { entity_id: string }[];
      }>(result);
      assert.equal(observation.generation, first.generation);
      assert(Number.isInteger(observation.tick));
      assert.equal(observation.self.agent_id, first.agent_id);
      assert(Array.isArray(observation.inventory.slots));
      assert.equal(typeof observation.movement.forward, "boolean");
      assert.equal(observation.render.status, "available");
      assert.equal(observation.render.atomic, false);
      assert.equal(observation.render.snapshot_captured_after_render, true);
      assert(observation.render.completed_at >= observation.render.started_at);
      assert(
        observation.visible.some((e) => e.entity_id === visible.entity_id),
        JSON.stringify(observation.visible)
      );
      assert(
        !observation.visible.some((e) => e.entity_id === hidden.entity_id)
      );
      assert(Math.abs(observation.camera.eye.x - first.head_position!.x) < 0.2);
      assert(Math.abs(observation.camera.eye.y - first.head_position!.y) < 0.2);
      const text = await call(a, "observe", { agent: names[0], image: false });
      assert.equal(text.images.length, 0);
      assert(!text.text.includes("Image (attached below)"));
      const snapshot = data<typeof observation>(text);
      assert.equal(snapshot.generation, observation.generation);
      assert(snapshot.tick >= observation.tick);
      assert.deepEqual(snapshot.inventory, observation.inventory);
      assert.equal(snapshot.self.agent_id, observation.self.agent_id);
    }
  );
  await check(
    "own inventory inspection, native placement and mining",
    async () => {
      type Inventory = {
        slots: {
          slot: number;
          item: null | { type_id: string; amount: number };
        }[];
      };
      const inventory = data<Inventory>(
        await call(a, "agent", { action: "inventory", agent: names[0] })
      );
      const blocks = inventory.slots.find(
        (s) => s.item?.type_id === "minecraft:stone"
      )!;
      const pick = inventory.slots.find(
        (s) => s.item?.type_id === "minecraft:diamond_pickaxe"
      )!;
      assert.equal(blocks.item?.amount, 3);
      assert(pick);
      await agent(a, {
        action: "place",
        agent: names[0],
        position: { x: 24, y: -61, z: 21 },
        face: "Up",
        slot: blocks.slot,
        wait_ms: 5000,
      });
      await command("testforblock 24 -60 21 stone");
      const after = data<Inventory>(
        await call(a, "agent", { action: "inventory", agent: names[0] })
      );
      assert.equal(
        after.slots.find((s) => s.slot === blocks.slot)?.item?.amount,
        2
      );
      await agent(a, { action: "equip", agent: names[0], slot: pick.slot });
      await agent(a, {
        action: "mine",
        agent: names[0],
        position: { x: 24, y: -60, z: 21 },
        wait_ms: 11000,
      });
      await command("testforblock 24 -60 21 air");
    }
  );
  await check(
    "batch movement and reconnect preserve physical entity, position and items",
    async () => {
      await agent(a, {
        action: "batch",
        agent: names[0],
        steps: [
          { action: "turn", yaw: 90 },
          { action: "move", forward: 1, duration_ms: 500 },
        ],
        wait_ms: 4000,
      });
      const before = await agent(a, { action: "status", agent: names[0] });
      const beforeItems = data<unknown>(
        await call(a, "agent", { action: "inventory", agent: names[0] })
      );
      await a.close();
      a = team();
      await a.connect();
      const after = await agent(a, { action: "join", agent: names[0] });
      assert.equal(after.entity_id, first.entity_id);
      assert(Math.abs(after.position!.x - before.position!.x) < 0.1);
      assert(Math.abs(after.position!.z - before.position!.z) < 0.1);
      assert.deepEqual(
        data(await call(a, "agent", { action: "inventory", agent: names[0] })),
        beforeItems
      );
    }
  );
  if (process.env["MCP_ACCESS_RESTART_TEST"] === "1") {
    await check(
      "bridge/world restart retains ownership and requires admin recovery only after world restart",
      async () => {
        assert(
          ["localhost", "127.0.0.1"].includes(new URL(url).hostname),
          "Restart test is local-only"
        );
        const before = await agent(a, { action: "status", agent: names[0] });
        await a.close();
        await b.close();
        await admin.close();
        const compose = resolve("docker-compose.bds-e2e.yml");
        const run = (args: string[]) => {
          const r = spawnSync("docker", ["compose", "-f", compose, ...args], {
            encoding: "utf8",
            timeout: 60000,
          });
          assert.equal(r.status, 0, r.stderr);
        };
        run(["restart", "bridge"]);
        const ready = async (previousGeneration?: string) => {
          const deadline = Date.now() + 60000;
          while (Date.now() < deadline) {
            const next = new McpTestClient(
              url,
              process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
            );
            try {
              await next.connect();
              const r = await next.callTool("agent", {
                action: "status",
                agent: names[0],
              });
              if (
                !r.isError &&
                (!previousGeneration ||
                  data<AgentSnapshot>(r).generation !== previousGeneration)
              ) {
                admin = next;
                return;
              }
            } catch {
              /* startup window */
            }
            await next.close().catch(() => {});
            await new Promise((r) => setTimeout(r, 500));
          }
          throw new Error("World did not become ready");
        };
        await ready();
        a = team();
        await a.connect();
        const bridgeResume = await agent(a, {
          action: "join",
          agent: names[0],
        });
        assert.equal(bridgeResume.entity_id, before.entity_id);
        assert(Math.abs(bridgeResume.position!.x - before.position!.x) < 0.1);
        await a.close();
        await admin.close();
        const override = `${out}/preserve-world.yml`;
        writeFileSync(
          override,
          'services:\n  minecraft-bedrock:\n    environment:\n      FORCE_WORLD_COPY: "false"\n'
        );
        run([
          "-f",
          override,
          "up",
          "-d",
          "--force-recreate",
          "minecraft-bedrock",
        ]);
        await ready(before.generation);
        a = team();
        await a.connect();
        const restored = await agent(a, { action: "status", agent: names[0] });
        assert.equal(restored.agent_id, first.agent_id);
        assert.equal(restored.lifecycle, "absent");
        const other = new McpTestClient(
          url,
          otherToken,
          undefined,
          "/mcp/agent"
        );
        try {
          await other.connect();
          assert(
            (
              await call(
                other,
                "agent",
                { action: "status", agent: names[0] },
                true
              )
            ).text.includes("AGENT_ACCESS_DENIED")
          );
        } finally {
          await other.close();
        }
        assert(
          (
            await call(a, "agent", { action: "join", agent: names[0] }, true)
          ).text.includes("AGENT_RECOVERY_REQUIRED")
        );
        await command(
          "tickingarea add 20 -64 16 31 -40 28 access_recovery true",
          true
        );
        await new Promise((r) => setTimeout(r, 500));
        const recovered = await agent(admin, {
          action: "join",
          agent: names[0],
        });
        assert.equal(recovered.agent_id, first.agent_id);
        await admin.close();
        admin = new McpTestClient(
          url,
          process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
        );
        await admin.connect();
        assert.equal(
          (await agent(a, { action: "join", agent: names[0] })).entity_id,
          recovered.entity_id
        );
        await command("tickingarea remove access_recovery", true);
      }
    );
  }
} finally {
  const cleanupErrors: string[] = [];
  const cleanup = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      cleanupErrors.push(String(error));
    }
  };
  // Release controller leases before administrative removal. A failed restart
  // check may have closed admin, so reconnect before attempting every cleanup.
  await cleanup(() => a.close());
  await cleanup(() => b.close());
  await cleanup(() => admin.connect());
  for (const name of fixtureNames)
    await cleanup(() => removeFixtureAgent(name));
  await cleanup(() => command("fill 23 -60 23 25 -58 23 air", true));
  await cleanup(() => command("setblock 24 -60 21 air", true));
  await cleanup(() => command("tickingarea remove access_fixture", true));
  await cleanup(() => command("tickingarea remove access_recovery", true));
  await cleanup(() => admin.close());
  writeFileSync(`${out}/checks.json`, JSON.stringify(checks, null, 2));
  assert.equal(cleanupErrors.length, 0, cleanupErrors.join("\n"));
}
assert(
  checks.length === (process.env["MCP_ACCESS_RESTART_TEST"] === "1" ? 8 : 7) &&
    checks.every((c) => c.passed),
  JSON.stringify(checks)
);
console.log(`PASS ${checks.length} restricted MCP checks; evidence: ${out}`);
