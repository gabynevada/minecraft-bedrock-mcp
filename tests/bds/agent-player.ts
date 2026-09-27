/** Live managed-player acceptance suite. Requires test-a/test-b auto and test-manual profiles (see README). */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const url = process.env["MCP_URL"] ?? "http://localhost:8060",
  token = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const client = (id?: string) => new McpTestClient(url, token, id);
const a = client("test-a"),
  b = client("test-b"),
  observer = client(),
  manual = client("test-manual");
const clients = [a, b, observer, manual];
const out = process.env["MC_SHOTS"] ?? "/tmp/mcp-agent-live";
mkdirSync(out, { recursive: true });
const checks: Array<{ name: string; passed: boolean; error?: string }> = [];
let index = 0;
function data(r: ToolCallOutcome): unknown {
  return (r.raw.result?.["structuredContent"] as { data?: unknown } | undefined)
    ?.data;
}
async function call(
  c: McpTestClient,
  tool: string,
  args: Record<string, unknown>,
  allowError = false
): Promise<ToolCallOutcome> {
  const r = await c.callTool(tool, args);
  writeFileSync(
    `${out}/${++index}-${tool}.json`,
    JSON.stringify(
      { args, result: { ...r.raw.result, content: undefined }, text: r.text },
      null,
      2
    )
  );
  r.images.forEach((im, i) =>
    writeFileSync(`${out}/${index}-${i}.png`, Buffer.from(im.data, "base64"))
  );
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
async function agent(
  c: McpTestClient,
  args: Record<string, unknown>
): Promise<AgentSnapshot> {
  return data(await call(c, "agent", args)) as AgentSnapshot;
}
async function check(name: string, fn: () => Promise<void>) {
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
}
const command = (command: string) =>
  call(observer, "execute_command", { command });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let firstId: string | null = null;
try {
  for (const c of clients) await c.initialize();
  await agent(a, { action: "status" });
  await agent(b, { action: "status" });
  await check(
    "auto join, isolated identities, idempotent join, metadata",
    async () => {
      const sa = await agent(a, { action: "status" }),
        sb = await agent(b, { action: "status" });
      assert.equal(sa.player_name, "McpAgentA");
      assert.equal(sb.player_name, "McpAgentB");
      assert.notEqual(sa.entity_id, sb.entity_id);
      firstId = sa.entity_id;
      assert.equal((await agent(a, { action: "join" })).entity_id, firstId);
      await a.listTools();
      assert.equal((await agent(a, { action: "status" })).entity_id, firstId);
      const info = data(
        await call(a, "player", { action: "get_info", target: "self" })
      ) as { result: { uniqueId: string; xuid: null } };
      assert.equal(info.result.uniqueId, firstId);
      assert.equal(info.result.xuid, null);
    }
  );
  await check("observer disabled and manual join/leave", async () => {
    assert(
      (await call(observer, "agent", { action: "join" }, true)).text.includes(
        "AGENT_DISABLED"
      )
    );
    assert.equal(
      (await agent(manual, { action: "status" })).lifecycle,
      "absent"
    );
    assert.equal((await agent(manual, { action: "join" })).lifecycle, "alive");
    assert.equal(
      (await agent(manual, { action: "leave" })).lifecycle,
      "absent"
    );
  });
  await check(
    "chosen name, rename, collision protection and retry safety",
    async () => {
      const joined = await agent(manual, {
        action: "join",
        name: "ChosenBuilder",
      });
      assert.equal(joined.player_name, "ChosenBuilder");
      assert.equal(joined.display_name, "ChosenBuilder");
      await command('replaceitem entity "ChosenBuilder" slot.hotbar 0 stone 7');
      const args = {
        action: "rename",
        name: "Architect",
        request_id: `rename-${Date.now()}`,
      };
      const renamed = await agent(manual, args);
      assert.equal(renamed.display_name, "Architect");
      assert.equal(renamed.player_name, "ChosenBuilder");
      assert.equal(renamed.entity_id, joined.entity_id);
      assert.deepEqual(renamed.position, joined.position);
      const inventory = await call(manual, "player", {
        action: "get_inventory",
        target: "self",
      });
      assert.deepEqual((data(inventory) as { result: unknown }).result, [
        { slot: 0, typeId: "minecraft:stone", amount: 7 },
      ]);
      const info = data(
        await call(manual, "player", { action: "get_info", target: "self" })
      ) as { result: { rawName: string } };
      assert.equal(info.result.rawName, "Architect");
      // A retry returns retained evidence without undoing a subsequent rename.
      await agent(manual, { action: "rename", name: "Foreman" });
      const retry = await agent(manual, args);
      assert.equal(retry.display_name, "Foreman");
      assert.equal(retry.action?.action_id, renamed.action?.action_id);
      assert(
        (
          await call(manual, "agent", { ...args, name: "Other" }, true)
        ).text.includes("REQUEST_ID_CONFLICT")
      );
      for (const name of ["McpAgentA", "mcpagenta"]) {
        const rejected = await call(
          manual,
          "agent",
          { action: "rename", name },
          true
        );
        assert(rejected.isError && rejected.text.includes("NAME_IN_USE"));
      }
      const collision = await call(
        b,
        "agent",
        { action: "rename", name: "foreman" },
        true
      );
      assert(collision.isError && collision.text.includes("NAME_IN_USE"));
      assert.equal(
        (await agent(manual, { action: "join", name: "LeadBuilder" }))
          .entity_id,
        joined.entity_id
      );
      assert.equal(
        (await agent(manual, { action: "status" })).display_name,
        "LeadBuilder"
      );
      for (const name of ["", "a".repeat(33), "bad name", "§aBuilder"]) {
        assert(
          (await call(manual, "agent", { action: "rename", name }, true))
            .isError
        );
      }
      assert.equal(
        (await agent(manual, { action: "status" })).display_name,
        "LeadBuilder"
      );
    }
  );
  await check(
    "renamed player survives respawn and reconnect; rejoin uses chosen name",
    async () => {
      // This group can run independently with AGENT_TEST_FILTER.
      await agent(manual, { action: "join", name: "LeadBuilder" });
      const before = await agent(manual, { action: "status" });
      await command(`kill "${before.player_name}"`);
      await sleep(300);
      const respawned = await agent(manual, {
        action: "respawn",
        wait_ms: 3000,
      });
      assert.equal(respawned.lifecycle, "alive");
      assert.equal(respawned.display_name, "LeadBuilder");
      await manual.close();
      const reconnected = client("test-manual");
      clients.push(reconnected);
      await reconnected.initialize();
      const retained = await agent(reconnected, { action: "status" });
      assert.equal(retained.entity_id, respawned.entity_id);
      assert.equal(retained.display_name, "LeadBuilder");
      await agent(reconnected, { action: "leave" });
      const rejoined = await agent(reconnected, { action: "join" });
      assert.equal(rejoined.player_name, "LeadBuilder");
      assert.equal(rejoined.display_name, "LeadBuilder");
      await agent(reconnected, { action: "leave" });
      const rejected = await call(
        reconnected,
        "agent",
        { action: "join", name: "McpAgentB" },
        true
      );
      assert(rejected.isError && rejected.text.includes("NAME_IN_USE"));
      assert.equal(
        (await agent(reconnected, { action: "join", name: "AvailableName" }))
          .player_name,
        "AvailableName"
      );
      await agent(reconnected, { action: "leave" });
      await reconnected.close();
    }
  );
  await check(
    "parallel navigation produces independent final positions",
    async () => {
      const [sa, sb] = await Promise.all([
        agent(a, {
          action: "navigate",
          position: { x: 29, y: -60, z: 20 },
          wait_ms: 10000,
        }),
        agent(b, {
          action: "navigate",
          position: { x: 28, y: -60, z: 24 },
          wait_ms: 10000,
        }),
      ]);
      assert.equal(sa.action?.state, "completed");
      assert.equal(sb.action?.state, "completed");
      assert(Math.abs(sa.position!.x - 29) < 0.6);
      assert(Math.abs(sb.position!.z - 24) < 0.6);
    }
  );
  await check("turn, jump, bounded move", async () => {
    const turn = await agent(a, {
      action: "turn",
      yaw: 90,
      pitch: 0,
      wait_ms: 2000,
    });
    assert(Math.abs(turn.rotation!.y - 90) < 1);
    const jump = await agent(a, { action: "jump", wait_ms: 4000 });
    assert.equal(jump.action?.state, "completed");
    assert.equal(jump.action?.evidence["rose"], true);
    const before = jump.position!;
    const move = await agent(a, {
      action: "move",
      forward: 1,
      strafe: 0,
      duration_ms: 300,
      wait_ms: 2000,
    });
    assert.equal(move.action?.state, "completed");
    assert(move.position!.x < before.x - 0.1);
  });
  await check(
    "survival placement consumes inventory, deduplication, mining",
    async () => {
      await command('tp "McpAgentA" 29 -60 20');
      await command('replaceitem entity "McpAgentA" slot.hotbar 0 stone 4');
      const args = {
        action: "place",
        position: { x: 30, y: -61, z: 20 },
        face: "Up",
        slot: 0,
        request_id: `place-${Date.now()}`,
        wait_ms: 3000,
      };
      const hidden = await call(
        a,
        "agent",
        { ...args, face: "Down", request_id: `hidden-${Date.now()}` },
        true
      );
      assert(hidden.isError && hidden.text.includes("FACE_NOT_VISIBLE"));
      const placed = await agent(a, args);
      assert.equal(placed.action?.state, "completed");
      assert.equal(placed.action?.evidence["inventory_after"], 3);
      const retried = await agent(a, args);
      assert.equal(retried.action?.action_id, placed.action?.action_id);
      assert.equal(retried.action?.evidence["inventory_after"], 3);
      const conflict = await call(
        a,
        "agent",
        { ...args, position: { x: 31, y: -61, z: 20 } },
        true
      );
      assert(conflict.text.includes("REQUEST_ID_CONFLICT"));
      await command(
        'replaceitem entity "McpAgentA" slot.hotbar 0 diamond_pickaxe'
      );
      await agent(a, { action: "equip", slot: 0 });
      const mined = await agent(a, {
        action: "mine",
        position: { x: 30, y: -60, z: 20 },
        wait_ms: 10000,
      });
      assert.equal(mined.action?.state, "completed");
      assert(String(mined.action?.evidence["after"]).includes("minecraft:air"));
    }
  );
  await check(
    "mining waits for removal rather than ore activation",
    async () => {
      await command(
        'replaceitem entity "McpAgentA" slot.hotbar 0 diamond_pickaxe'
      );
      await agent(a, { action: "equip", slot: 0 });
      await command("setblock 30 -60 20 redstone_ore");
      const mined = await agent(a, {
        action: "mine",
        position: { x: 30, y: -60, z: 20 },
        wait_ms: 10000,
      });
      assert.equal(mined.action?.state, "completed");
      const block = data(
        await call(observer, "block_query", { op: "get", x: 30, y: -60, z: 20 })
      ) as { block: string };
      assert.equal(block.block, "minecraft:air");
    }
  );
  await check("lever interaction and bounded item use", async () => {
    await command("setblock 30 -60 20 lever");
    const r = await agent(a, {
      action: "interact",
      position: { x: 30, y: -60, z: 20 },
      wait_ms: 3000,
    });
    assert.equal(r.action?.state, "completed");
    assert.notEqual(r.action?.evidence["before"], r.action?.evidence["after"]);
    await command('replaceitem entity "McpAgentA" slot.hotbar 0 bow');
    await command('replaceitem entity "McpAgentA" slot.hotbar 1 arrow 8');
    await agent(a, { action: "equip", slot: 0 });
    const used = await agent(a, {
      action: "use",
      duration_ms: 200,
      wait_ms: 2000,
    });
    assert.equal(used.action?.state, "completed");
    await command("setblock 30 -60 20 air");
  });
  await check("attack performs aimed damage", async () => {
    await command("summon cow 30 -60 20");
    await command("tag @e[type=cow,x=30,y=-60,z=20,r=2] add mcp_agent_test");
    await command('replaceitem entity "McpAgentA" slot.hotbar 0 wooden_sword');
    await agent(a, { action: "equip", slot: 0 });
    const q = data(
      await call(observer, "entities", {
        op: "query",
        entityType: "cow",
        tags: ["mcp_agent_test"],
      })
    ) as { entities?: Array<{ id: string }> };
    // entities tool wraps the pack task result; tolerate its documented query envelope.
    const raw = JSON.stringify(q);
    const id = raw.match(/"id":"(-?\d+)"/)?.[1];
    assert(id, raw);
    await command("effect @e[tag=mcp_agent_test] slowness 30 255 true");
    await command("tp @e[tag=mcp_agent_test] 30.5 -60 20.5");
    const hit = await agent(a, {
      action: "attack",
      entity_id: id,
      wait_ms: 3000,
    });
    assert.equal(hit.action?.state, "completed");
    assert(
      Number(hit.action?.evidence["after"]) <
        Number(hit.action?.evidence["before"])
    );
  });
  await check(
    "reach, blocked path, strict input and missing-item failures",
    async () => {
      const far = await call(
        a,
        "agent",
        { action: "mine", position: { x: 40, y: -61, z: 20 } },
        true
      );
      assert(far.text.includes("OUT_OF_REACH"));
      assert(
        (await call(a, "agent", { action: "status", slot: 0 }, true)).isError
      );
      assert(
        (await call(a, "agent", { action: "status", bogus: true }, true))
          .isError
      );
      await command('replaceitem entity "McpAgentA" slot.hotbar 8 air');
      assert(
        (
          await call(a, "agent", { action: "equip", slot: 8 }, true)
        ).text.includes("NO_ITEM")
      );
      await command("fill 27 -60 20 27 -58 20 stone");
      const blocked = await call(
        a,
        "agent",
        {
          action: "navigate",
          position: { x: 27.5, y: -60, z: 20.5 },
          timeout_ms: 6000,
          wait_ms: 7000,
        },
        true
      );
      assert(blocked.isError);
      assert(/PARTIAL_PATH|STUCK|TIMEOUT/.test(blocked.text));
      await command("fill 27 -60 20 27 -58 20 air");
    }
  );
  await check(
    "stop cancels a running action and sequence waits for completion",
    async () => {
      const started = await agent(a, {
        action: "move",
        forward: 1,
        strafe: 0,
        duration_ms: 5000,
        wait_ms: 0,
      });
      assert.equal(started.action?.state, "running");
      assert(
        (await call(a, "agent", { action: "jump" }, true)).text.includes("BUSY")
      );
      await agent(a, { action: "stop" });
      const ended = await call(
        a,
        "agent",
        { action: "status", action_id: started.action!.action_id },
        true
      );
      assert(ended.isError);
      assert.equal((data(ended) as AgentSnapshot).action?.state, "cancelled");
      const seq = await call(a, "sequence", {
        steps: [
          {
            tool: "agent",
            type: "navigate",
            position: { x: 26, y: -60, z: 22 },
          },
          { tool: "agent", type: "turn", yaw: 180 },
          { tool: "player", type: "get_location", target: "self" },
        ],
      });
      const results = (
        data(seq) as { results: Array<{ data?: AgentSnapshot }> }
      ).results;
      assert.equal(results[0]?.data?.action?.state, "completed");
    }
  );
  await check(
    "self view returns an image and rejects conflicting camera",
    async () => {
      const r = await call(a, "look", { target: "self", quality: "low" });
      assert.equal(r.images.length, 1);
      const head = (await agent(a, { action: "status" })).head_position!;
      const camera = (data(r) as { camera: { eye: { y: number } } }).camera;
      assert(Math.abs(camera.eye.y - head.y) < 0.06);
      const scoped = await call(a, "player", {
        action: "sequence",
        target: "self",
        steps: [{ type: "get_location" }, { type: "get_inventory" }],
      });
      const rows = (
        data(scoped) as { results: Array<{ data: { targetPlayer: string } }> }
      ).results;
      assert(rows.every((row) => row.data.targetPlayer === "McpAgentA"));
      assert((await call(a, "look", { target: "self", x: 0 }, true)).isError);
    }
  );
  await check(
    "same identity cannot steal control; reconnect reuses entity",
    async () => {
      const duplicate = client("test-a");
      clients.push(duplicate);
      await duplicate.initialize();
      assert.equal(
        (await agent(duplicate, { action: "status" })).entity_id,
        firstId
      );
      assert(
        (
          await call(duplicate, "agent", { action: "jump" }, true)
        ).text.includes("CONTROL_IN_USE")
      );
      await a.close();
      await sleep(500);
      assert.equal(
        (await agent(duplicate, { action: "join" })).entity_id,
        firstId
      );
      await duplicate.close();
      const reconnect = client("test-a");
      clients.push(reconnect);
      await reconnect.initialize();
      assert.equal(
        (await agent(reconnect, { action: "status" })).entity_id,
        firstId
      );
      assert.equal(
        (await agent(reconnect, { action: "leave" })).lifecycle,
        "absent"
      );
      await sleep(3500);
      assert.equal(
        (await agent(reconnect, { action: "status" })).lifecycle,
        "absent"
      );
    }
  );
} finally {
  try {
    await command("kill @e[tag=mcp_agent_test]");
  } catch {
    /* fixture may not exist */
  }
  for (const c of clients) {
    try {
      await c.callTool("agent", { action: "leave" });
    } catch {
      /* closed/disabled */
    }
    await c.close();
  }
  writeFileSync(`${out}/checks.json`, JSON.stringify(checks, null, 2));
}
console.log(
  `${checks.filter((c) => c.passed).length}/${checks.length} live checks passed; evidence ${out}`
);
if (checks.some((c) => !c.passed)) process.exitCode = 1;
