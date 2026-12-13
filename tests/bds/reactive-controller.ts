/** Real native perception, guard and optional paid Jev controller acceptance. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import { McpCharacterTransport } from "../../src/controller/mcp.js";
import { ReactiveController } from "../../src/controller/controller.js";
import {
  configuredJevModel,
  JevDecisionProvider,
  type DecisionProvider,
} from "../../src/controller/jev.js";
import type { AgentSnapshot, AgentInput } from "../../src/agent/protocol.js";
const base = "http://localhost:8060";
const admin = new MinecraftClient({ url: base + "/mcp", token: "e2e-token" });
const creator = new MinecraftClient({
  url: base + "/mcp/agent",
  token: "access-team-token",
});
const name = `Reactive_${Date.now().toString(36)}`,
  guideName = `${name}_G`;
const transport = new McpCharacterTransport({
  url: base + "/mcp/agent",
  token: "access-team-token",
  agent: name,
});
const reports: Record<string, unknown>[] = [];
const key = process.env["TYPESAFE_API_KEY"];
const decisionMs: number[] = [];
const decisions: unknown[] = [];
let inputTokens = 0;
const model = configuredJevModel();
const real = key ? new JevDecisionProvider({ apiKey: key, model }) : undefined;
const provider: DecisionProvider = {
  choose: async (state, options, signal) => {
    const start = performance.now();
    const decision = real
      ? await real.choose(state, options, signal)
      : { choice: Object.keys(options)[0]!, confidence: 1 };
    decisionMs.push(performance.now() - start);
    decisions.push({ state, options, decision });
    inputTokens += decision.inputTokens ?? 0;
    return decision;
  },
};
function save() {
  writeFileSync(
    "/tmp/reactive-controller-results.json",
    JSON.stringify(
      {
        provider: real ? model : "deterministic",
        inputTokens,
        estimatedCostUsd: (inputTokens * 0.042) / 1e6,
        decisionMs,
        decisions,
        reports,
      },
      null,
      2
    )
  );
}
async function call<T>(
  client: MinecraftClient,
  tool: string,
  args: Record<string, unknown>
): Promise<T> {
  const r = await client.sdk.callTool({ name: tool, arguments: args });
  const body = r.structuredContent as {
    success: boolean;
    message?: string;
    data: T;
  };
  assert(body?.success && !r.isError, body?.message ?? tool);
  return body.data;
}
const cmd = (command: string) => call(admin, "execute_command", { command });
async function check(name: string, fn: () => Promise<unknown>) {
  try {
    const data = await fn();
    reports.push({ name, passed: true, data });
    console.log(`PASS ${name}`);
  } catch (e) {
    reports.push({ name, passed: false, error: String(e) });
    console.log(`FAIL ${name}: ${String(e)}`);
  }
  save();
}
let player = "",
  guide = "";
await admin.connect();
await creator.connect();
try {
  await cmd("tickingarea remove reactive_test").catch(() => {});
  await cmd("tickingarea add 20 -64 14 31 -50 34 reactive_test");
  const actor = await call<AgentSnapshot>(creator, "agent", {
    action: "create",
    name,
  });
  player = actor.player_name!;
  const leader = await call<AgentSnapshot>(admin, "agent", {
    action: "create",
    name: guideName,
    spawn: { x: 24.5, y: -60, z: 26.5 },
  });
  guide = leader.player_name!;
  await call(creator, "agent", { action: "release" });
  await transport.connect();
  const step = async (input: AgentInput) => {
    const r = await transport.act({
      ...input,
      request_id: crypto.randomUUID(),
      wait_ms: 3000,
    });
    assert.equal(r.action?.state, "completed", JSON.stringify(r.action));
    return r;
  };
  await check("pitch replaces old target and remains correct", async () => {
    await step({ action: "turn", position: { x: 26, y: -61, z: 20 } });
    const results = [];
    for (const [yaw, pitch] of [
      [0, 0],
      [90, -35],
      [-90, 45],
      [179, 0],
    ]) {
      const r = await step({ action: "turn", yaw: yaw!, pitch: pitch! });
      await Bun.sleep(300);
      const v = await transport.observe();
      assert(Math.abs(v.camera.pitch - pitch!) < 2);
      assert(Math.abs(v.camera.yaw - yaw!) < 2);
      results.push({
        requested: { yaw, pitch },
        returned: r.rotation,
        observed: v.camera,
      });
    }
    return results;
  });
  await check(
    "fast observations bypass renderer and expose useful first-person state",
    async () => {
      await step({ action: "turn", yaw: 0, pitch: 0 });
      const times = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now(),
          o = await transport.observe();
        times.push(performance.now() - start);
        assert.equal(o.sampling.rays, 45);
        assert(o.blocks.length <= 45);
        assert(o.visible.length <= 32);
        assert.equal(o.self.agent_id, actor.agent_id);
        assert(o.movement.forward);
      }
      const start = performance.now();
      await call(creator, "observe", {
        agent: name,
        image: true,
        quality: "low",
      });
      const imageMs = performance.now() - start;
      return { nativeMs: times, imageMs };
    }
  );
  await check(
    "vision hides entities behind walls and outside facing",
    async () => {
      await cmd(`tp "${player}" 24.5 -60 20.5`);
      await cmd(`tp "${guide}" 24.5 -60 26.5`);
      await step({ action: "turn", yaw: 0, pitch: 0 });
      assert(
        (await transport.observe()).visible.some(
          (e) => e.entity_id === leader.entity_id
        )
      );
      await cmd("fill 23 -60 23 26 -57 23 stone");
      assert(
        !(await transport.observe()).visible.some(
          (e) => e.entity_id === leader.entity_id
        )
      );
      for (const block of ["minecraft:air", "minecraft:diamond_block"]) {
        const view = await transport.observe();
        const r = await transport.act({
          action: "turn",
          yaw: 0,
          request_id: crypto.randomUUID(),
          guard: {
            generation: view.generation,
            agent_id: view.self.agent_id!,
            tick: view.tick,
            max_age_ticks: 40,
            blocks: [{ position: { x: 24, y: -60, z: 24 }, block }],
          },
        });
        assert.equal(r.action?.reason, "GUARD_TARGET_NOT_VISIBLE");
      }
      await cmd("fill 23 -60 23 26 -57 23 air");
      await cmd("fill 23 -60 23 26 -60 23 stone");
      assert(
        (await transport.observe()).visible.some(
          (e) => e.entity_id === leader.entity_id
        ),
        "An exposed head above a low wall stays visible"
      );
      await cmd("fill 23 -60 23 26 -60 23 air");
      await step({ action: "turn", yaw: 180, pitch: 0 });
      assert(
        !(await transport.observe()).visible.some(
          (e) => e.entity_id === leader.entity_id
        )
      );
    }
  );
  await check(
    "native guards reject stale, future, wrong-generation and changed blocks",
    async () => {
      const o = await transport.observe();
      const guard = {
        generation: o.generation,
        agent_id: o.self.agent_id!,
        tick: o.tick,
        max_age_ticks: 40,
      };
      for (const bad of [
        { ...guard, tick: o.tick - 100 },
        { ...guard, tick: o.tick + 10000 },
        { ...guard, generation: "old" },
        {
          ...guard,
          blocks: [
            {
              position: { x: 26, y: -60, z: 20 },
              block: "minecraft:diamond_block",
            },
          ],
        },
      ]) {
        const r = await transport.act({
          action: "turn",
          yaw: 0,
          guard: bad,
          request_id: crypto.randomUUID(),
          wait_ms: 1000,
        });
        assert.equal(r.action?.state, "failed");
        assert(
          [
            "STALE_OBSERVATION",
            "WORLD_RESTARTED",
            "PRECONDITION_CHANGED",
          ].includes(r.action.reason!)
        );
      }
    }
  );
  await check(
    "farm selection exposes maturity and preserves young wheat",
    async () => {
      await cmd(`tp "${player}" 24.5 -60 20.5`);
      await cmd('setblock 26 -61 20 farmland ["moisturized_amount"=7]');
      await cmd('setblock 26 -60 20 wheat ["growth"=0]');
      await step({ action: "turn", position: { x: 26.5, y: -59.85, z: 20.5 } });
      const o = await transport.observe();
      assert(
        o.blocks.some(
          (b) => b.block === "minecraft:wheat" && b.states["growth"] === 0
        )
      );
      const r = await new ReactiveController(transport, provider).run({
        type: "farm",
        position: { x: 26, y: -60, z: 20 },
      });
      assert.equal(r.reason, "CROP_NOT_MATURE");
      assert.equal(r.decisions, 0);
      await cmd('testforblock 26 -60 20 wheat ["growth"=0]');
    }
  );
  await check("controller follows a visible guide", async () => {
    await cmd(`tp "${player}" 24.5 -60 20.5`);
    await cmd(`tp "${guide}" 24.5 -60 27.5`);
    await step({ action: "turn", yaw: 0, pitch: 0 });
    const r = await new ReactiveController(transport, provider).run({
      type: "follow",
      entity_id: leader.entity_id!,
      distance: 3,
    });
    assert.equal(r.state, "completed", JSON.stringify(r));
    return r;
  });
  await check(
    "controller harvests and replants using native block receipts",
    async () => {
      await cmd(`tp "${player}" 24.5 -60 20.5`);
      await cmd('setblock 26 -60 20 wheat ["growth"=7]');
      await cmd(`replaceitem entity "${player}" slot.hotbar 0 wheat_seeds 8`);
      await step({ action: "turn", position: { x: 26.5, y: -59.7, z: 20.5 } });
      const r = await new ReactiveController(transport, provider).run({
        type: "farm",
        position: { x: 26, y: -60, z: 20 },
      });
      assert.equal(r.state, "completed", JSON.stringify(r));
      await cmd('testforblock 26 -60 20 wheat ["growth"=0]');
      return r;
    }
  );
  await check("controller retreats from a visible husk", async () => {
    await cmd("difficulty easy");
    await cmd(`tp "${player}" 24.5 -60 20.5`);
    await cmd('summon husk "ReactiveThreat" 24.5 -60 24.5');
    await cmd(
      'effect @e[type=husk,name="ReactiveThreat"] slowness 60 255 true'
    );
    await step({ action: "turn", yaw: 0, pitch: 0 });
    const r = await new ReactiveController(transport, provider).run({
      type: "retreat",
      entity_types: ["husk"],
      distance: 6,
    });
    assert.equal(r.state, "completed", JSON.stringify(r));
    return r;
  });
  await check(
    "late model responses and provider failure leave the actor still",
    async () => {
      await cmd(`tp "${player}" 24.5 -60 20.5`);
      await cmd(`tp "${guide}" 24.5 -60 27.5`);
      await step({ action: "turn", yaw: 0, pitch: 0 });
      const before = (await transport.observe()).self.position!;
      const slow: DecisionProvider = {
        choose: async () => {
          await Bun.sleep(1600);
          return { choice: "approach", confidence: 1 };
        },
      };
      const r = await new ReactiveController(transport, slow).run({
        type: "follow",
        entity_id: leader.entity_id!,
        distance: 3,
      });
      assert.equal(r.reason, "STALE_OBSERVATION");
      assert.equal(r.actions, 0);
      const bad: DecisionProvider = {
        choose: async () => {
          throw new Error("offline");
        },
      };
      const b = await new ReactiveController(transport, bad).run({
        type: "follow",
        entity_id: leader.entity_id!,
        distance: 3,
      });
      assert.equal(b.state, "needs_plan");
      assert.equal(b.actions, 0);
      const after = (await transport.observe()).self.position!;
      assert(Math.hypot(after.x - before.x, after.z - before.z) < 0.1);
    }
  );
} finally {
  await transport.close().catch(() => {});
  await creator.close();
  for (const a of [name, guideName])
    await call(admin, "agent", { action: "remove", agent: a }).catch(() => {});
  await cmd("difficulty peaceful");
  await cmd('kill @e[type=husk,name="ReactiveThreat"]').catch(() => {});
  await cmd("fill 23 -60 23 26 -57 23 air").catch(() => {});
  await cmd("setblock 26 -60 20 air").catch(() => {});
  await cmd("setblock 26 -61 20 grass_block").catch(() => {});
  await cmd("kill @e[type=item,x=26,y=-60,z=20,r=3]").catch(() => {});
  await cmd("tickingarea remove reactive_test");
  await admin.close();
  save();
}
if (reports.some((r) => !r["passed"])) process.exitCode = 1;
