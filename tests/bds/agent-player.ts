/** Named-player acceptance tests for the disposable local-test-world stack. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const url = process.env["MCP_URL"] ?? "http://localhost:8060",
  token = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const a = new McpTestClient(url, token),
  b = new McpTestClient(url, token);
const out = process.env["MC_SHOTS"] ?? "/tmp/mcp-named-agents";
mkdirSync(out, { recursive: true });
let index = 0;
const checks: { name: string; passed: boolean; error?: string }[] = [];
async function call(
  c: McpTestClient,
  tool: string,
  args: Record<string, unknown>,
  allowError = false
) {
  const r = await c.callTool(tool, args);
  writeFileSync(
    `${out}/${++index}-${tool}.json`,
    JSON.stringify({ args, result: r.raw.result }, null, 2)
  );
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
const data = (r: Awaited<ReturnType<typeof call>>) =>
  (r.raw.result!["structuredContent"] as { data: AgentSnapshot }).data;
const agent = async (args: Record<string, unknown>, c = a) =>
  data(await call(c, "agent", args));
const command = (command: string) => call(a, "execute_command", { command });
const check = async (name: string, fn: () => Promise<void>) => {
  if (
    process.env["AGENT_TEST_FILTER"] &&
    !name.includes(process.env["AGENT_TEST_FILTER"]!)
  )
    return;
  try {
    await fn();
    checks.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    checks.push({ name, passed: false, error: String(e) });
    console.error(`FAIL ${name}: ${String(e)}`);
  }
};
let builder: AgentSnapshot, farmer: AgentSnapshot;
try {
  await a.initialize();
  await b.initialize();
  await call(
    a,
    "execute_command",
    { command: "tickingarea remove named_spawn" },
    true
  );
  await command("tickingarea add 20 -64 16 31 -40 26 named_spawn true");
  await new Promise((resolve) => setTimeout(resolve, 500));
  // A fresh suite owns its records, never touches human players.
  for (const name of ["Builder", "Farmer", "Architect"])
    await call(a, "agent", { action: "remove", agent: name }, true);
  builder = await agent({
    action: "create",
    name: "Builder",
    spawn: { x: 24, y: -60, z: 20 },
    request_id: `create-${Date.now()}`,
  });
  farmer = await agent({
    action: "create",
    name: "Farmer",
    spawn: { x: 24, y: -60, z: 24 },
  });
  await check("same connection creates independent named players", async () => {
    assert.notEqual(builder.agent_id, farmer.agent_id);
    assert.notEqual(builder.entity_id, farmer.entity_id);
    assert.equal(builder.player_name, "Builder");
    const listed = await call(a, "agent", { action: "list" });
    assert(listed.text.includes("Builder") && listed.text.includes("Farmer"));
  });
  await check(
    "create retries, name collisions, and explicit targeting",
    async () => {
      const request_id = `retry-${Date.now()}`;
      const one = await agent({
        action: "create",
        name: "RetryProbe",
        request_id,
      });
      const two = await agent({
        action: "create",
        name: "RetryProbe",
        request_id,
      });
      assert.equal(one.entity_id, two.entity_id);
      assert(
        (
          await call(a, "agent", { action: "create", name: "builder" }, true)
        ).text.includes("NAME_IN_USE")
      );
      assert((await call(a, "agent", { action: "status" }, true)).isError);
      await agent({ action: "remove", agent: "RetryProbe" });
    }
  );
  await check(
    "separate session observes but cannot steal control",
    async () => {
      assert.equal(
        (await agent({ action: "status", agent: "Builder" }, b)).agent_id,
        builder.agent_id
      );
      assert(
        (
          await call(
            b,
            "agent",
            { action: "turn", agent: "Builder", yaw: 0 },
            true
          )
        ).text.includes("CONTROL_IN_USE")
      );
    }
  );
  await check(
    "same player queues and stop cancels pending actions",
    async () => {
      const [first, second] = await Promise.all([
        agent({
          action: "move",
          agent: "Builder",
          forward: 0,
          duration_ms: 2000,
          wait_ms: 0,
        }),
        agent({ action: "turn", agent: "Builder", yaw: 90, wait_ms: 0 }),
      ]);
      assert.equal(first.action?.state, "running");
      assert.equal(second.action?.state, "queued");
      await agent({ action: "stop", agent: "Builder" });
      const cancelled = await call(
        a,
        "agent",
        {
          action: "status",
          agent: "Builder",
          action_id: second.action?.action_id,
        },
        true
      );
      assert(cancelled.isError && cancelled.text.includes("cancelled"));
    }
  );
  await check("parallel players and ordered pack batch", async () => {
    const [aa, bb] = await Promise.all([
      agent({
        action: "batch",
        agent: "Builder",
        steps: [
          { action: "turn", yaw: 45 },
          { action: "turn", yaw: 90 },
        ],
        wait_ms: 5000,
      }),
      agent({
        action: "navigate",
        agent: "Farmer",
        position: { x: 29, y: -60, z: 24 },
        wait_ms: 10000,
      }),
    ]);
    assert.equal(aa.action?.state, "completed");
    assert.equal(bb.action?.state, "completed");
    assert.equal((aa.action!.evidence["steps"] as unknown[]).length, 2);
  });
  await check(
    "appearance readback is preserved or unsupported changes fail honestly",
    async () => {
      const before = await agent({ action: "status", agent: "Builder" });
      const result = await call(
        a,
        "agent",
        {
          action: "appearance",
          agent: "Builder",
          appearance: {
            arm_size: "Slim",
            skin_color: { red: 0.6, green: 0.35, blue: 0.2 },
          },
        },
        true
      );
      const after = await agent({ action: "status", agent: "Builder" });
      if (result.isError) {
        assert(result.text.includes("APPEARANCE_UNSUPPORTED"));
        assert.deepEqual(after.appearance, before.appearance);
        console.log(
          "CAPABILITY: skin override unsupported by current BDS readback"
        );
      } else assert.equal(after.applied_appearance?.arm_size, "Slim");
    }
  );
  await check(
    "rename keeps entity and player/look resolve explicit name",
    async () => {
      await agent({ action: "rename", agent: "Builder", name: "Architect" });
      const current = await agent({ action: "status", agent: "Architect" });
      assert.equal(current.agent_id, builder.agent_id);
      assert.equal(current.entity_id, builder.entity_id);
      assert.equal(current.player_name, "Builder");
      const info = await call(a, "player", {
        action: "get_info",
        agent: "Architect",
      });
      assert(info.text.includes(builder.entity_id!));
      assert(
        (
          await call(a, "agent", { action: "status", agent: "Builder" }, true)
        ).text.includes("AGENT_NOT_FOUND")
      );
      await call(a, "look", { agent: "Architect", quality: "low" });
    }
  );
  await check(
    "visible equipment and appearance survive leave/join once",
    async () => {
      await command(
        'replaceitem entity "Builder" slot.armor.head 0 iron_helmet 1'
      );
      await command(
        'replaceitem entity "Builder" slot.hotbar 0 diamond_sword 1'
      );
      await command('enchant "Builder" sharpness 2');
      const before = await agent({ action: "status", agent: "Architect" });
      await agent({ action: "leave", agent: "Architect" });
      const saved = await agent({ action: "status", agent: "Architect" });
      assert.equal(saved.equipment_state, "saved");
      const joined = await agent({ action: "join", agent: "Architect" });
      assert.equal(joined.agent_id, builder.agent_id);
      assert.notEqual(joined.entity_id, before.entity_id);
      assert.deepEqual(joined.appearance, before.appearance);
      assert.equal(
        (await agent({ action: "join", agent: "Architect" })).entity_id,
        joined.entity_id
      );
      const inventory = await call(a, "player", {
        action: "get_inventory",
        agent: "Architect",
      });
      assert.deepEqual(
        (
          inventory.raw.result!["structuredContent"] as {
            data: { result: unknown };
          }
        ).data.result,
        [{ slot: 0, typeId: "minecraft:diamond_sword", amount: 1 }]
      );
      await agent({ action: "leave", agent: "Architect" });
      const record = await call(a, "persistent_data", {
        op: "get",
        scope: "world",
        key: `mcp_agents:${builder.agent_id}`,
      });
      assert(
        record.text.includes("iron_helmet") && record.text.includes("sharpness")
      );
      await agent({ action: "join", agent: "Architect" });
    }
  );
  await check(
    "unsupported equipment refuses suspension without losing entity",
    async () => {
      const before = await agent({ action: "status", agent: "Architect" });
      await command(
        `replaceitem entity "${before.player_name}" slot.armor.head 0 leather_helmet 1`
      );
      const rejected = await call(
        a,
        "agent",
        { action: "leave", agent: "Architect" },
        true
      );
      assert(rejected.text.includes("UNSUPPORTED_EQUIPMENT"));
      assert.equal(
        (await agent({ action: "status", agent: "Architect" })).entity_id,
        before.entity_id
      );
      await command(
        `replaceitem entity "${before.player_name}" slot.armor.head 0 iron_helmet 1`
      );
    }
  );
  await check("registry namespace is protected", async () => {
    assert(
      (
        await call(
          a,
          "persistent_data",
          {
            op: "delete",
            scope: "world",
            key: `mcp_agents:${builder.agent_id}`,
          },
          true
        )
      ).text.includes("RESERVED_NAMESPACE")
    );
  });
  await check("long navigation replans across 30 blocks", async () => {
    await call(
      a,
      "execute_command",
      { command: "tickingarea remove named_route" },
      true
    );
    await command("tickingarea add 15 -64 15 140 -40 30 named_route");
    await call(a, "player", {
      action: "teleport",
      agent: "Architect",
      x: 24,
      y: -60,
      z: 20,
    });
    const result = await agent({
      action: "navigate",
      agent: "Architect",
      position: { x: 54, y: -60, z: 20 },
      timeout_ms: 30000,
      wait_ms: 31000,
    });
    assert.equal(result.action?.state, "completed");
    assert(Math.abs(result.position!.x - 54) < 1);
  });
  await check(
    "60 and 100 block routes complete without caller waypoints",
    async () => {
      for (const length of [60, 100]) {
        await call(a, "player", {
          action: "teleport",
          agent: "Architect",
          x: 24,
          y: -60,
          z: 20,
        });
        const result = await agent({
          action: "navigate",
          agent: "Architect",
          position: { x: 24 + length, y: -60, z: 20 },
          timeout_ms: 30000,
          wait_ms: 31000,
        });
        assert.equal(result.action?.state, "completed");
        assert(Math.abs(result.position!.x - (24 + length)) < 1);
      }
    }
  );
  await check(
    "survival placement retry and mining retain observed effects",
    async () => {
      await call(a, "player", {
        action: "teleport",
        agent: "Architect",
        x: 29,
        y: -60,
        z: 20,
      });
      await command('replaceitem entity "Architect" slot.hotbar 0 stone 4');
      const args = {
        action: "place",
        agent: "Architect",
        position: { x: 30, y: -61, z: 20 },
        face: "Up",
        request_id: `place-${Date.now()}`,
        wait_ms: 3000,
      };
      const placed = await agent(args);
      assert.equal(placed.action?.evidence["inventory_after"], 3);
      assert.equal((await agent(args)).action?.evidence["inventory_after"], 3);
      await command(
        'replaceitem entity "Architect" slot.hotbar 0 diamond_pickaxe'
      );
      const mined = await agent({
        action: "mine",
        agent: "Architect",
        position: { x: 30, y: -60, z: 20 },
        wait_ms: 10000,
      });
      assert(String(mined.action?.evidence["after"]).includes("minecraft:air"));
    }
  );
  await check(
    "young wheat and pumpkin stem use reachable hit points",
    async () => {
      await call(a, "player", {
        action: "teleport",
        agent: "Architect",
        x: 28.5,
        y: -60,
        z: 20.5,
      });
      await command(
        'replaceitem entity "Architect" slot.hotbar 0 bone_meal 20'
      );
      await call(
        a,
        "execute_command",
        { command: "setblock 30 -61 20 farmland" },
        true
      );
      for (const block of ["wheat", "pumpkin_stem"]) {
        await command(`setblock 30 -60 20 ${block}`);
        const r = await agent({
          action: "interact",
          agent: "Architect",
          position: { x: 30, y: -60, z: 20 },
          wait_ms: 3000,
        });
        assert.equal(r.action?.state, "completed");
        assert.notEqual(
          r.action?.evidence["before"],
          r.action?.evidence["after"]
        );
      }
      await command("setblock 30 -60 20 air");
    }
  );
  await check(
    "solid and plant obstructions never interact with the wrong block",
    async () => {
      await call(a, "player", {
        action: "teleport",
        agent: "Architect",
        x: 28.5,
        y: -60,
        z: 20.5,
      });
      await command("setblock 30 -60 20 wheat");
      await command("fill 29 -60 19 29 -58 21 stone");
      const blocked = await call(
        a,
        "agent",
        {
          action: "interact",
          agent: "Architect",
          position: { x: 30, y: -60, z: 20 },
          wait_ms: 3000,
        },
        true
      );
      assert(blocked.isError && blocked.text.includes("OCCLUDED"));
      await command("fill 29 -60 19 29 -58 21 air");
      await call(
        a,
        "execute_command",
        { command: "setblock 29 -61 20 grass_block" },
        true
      );
      await command(
        'setblock 29 -60 20 double_plant ["double_plant_type"="sunflower"]'
      );
      const plant = await call(
        a,
        "agent",
        {
          action: "interact",
          agent: "Architect",
          position: { x: 30, y: -60, z: 20 },
          wait_ms: 3000,
        },
        true
      );
      if (plant.isError)
        assert(
          /OCCLUDED|TARGET_NOT_AIMED|NO_VISIBLE_HIT_POINT/.test(plant.text)
        );
      else assert.equal(data(plant).action?.evidence["performed"], true);
      await call(
        a,
        "execute_command",
        { command: "fill 29 -60 20 30 -59 20 air" },
        true
      );
    }
  );
  await check(
    "one-deep water channel has bounded physical recovery",
    async () => {
      await command("fill 34 -61 20 36 -61 20 water");
      await call(a, "player", {
        action: "teleport",
        agent: "Architect",
        x: 35.5,
        y: -61,
        z: 20.5,
      });
      const r = await agent({
        action: "navigate",
        agent: "Architect",
        position: { x: 39, y: -60, z: 20.5 },
        timeout_ms: 15000,
        wait_ms: 16000,
      });
      assert.equal(r.action?.state, "completed");
      await command("fill 34 -61 20 36 -61 20 grass_block");
    }
  );
} finally {
  for (const name of ["Builder", "Architect", "Farmer", "RetryProbe"])
    await call(a, "agent", { action: "remove", agent: name }, true).catch(
      () => {}
    );
  await a.close();
  await b.close();
  writeFileSync(`${out}/checks.json`, JSON.stringify(checks, null, 2));
}
console.log(
  `${checks.filter((c) => c.passed).length}/${checks.length} checks passed`
);
if (checks.some((c) => !c.passed)) process.exitCode = 1;
