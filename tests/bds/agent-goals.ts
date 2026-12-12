/** MCP goal lifecycle and physical behavior acceptance against real Bedrock. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";
const url = "http://localhost:8060";
const admin = new MinecraftClient({ url: url + "/mcp", token: "e2e-token" });
const actor = new MinecraftClient({
  url: url + "/mcp/agent",
  token: "access-team-token",
});
const reconnect = new MinecraftClient({
  url: url + "/mcp/agent",
  token: "access-team-token",
});
const other = new MinecraftClient({
  url: url + "/mcp/agent",
  token: "access-other-token",
});
const name = `Goal_${Date.now().toString(36)}`,
  guideName = `${name}_G`;
const reports: Record<string, unknown>[] = [],
  ids: string[] = [];
async function raw(
  c: MinecraftClient,
  tool: string,
  input: Record<string, unknown>
) {
  const r = await c.sdk.callTool({ name: tool, arguments: input });
  return r.structuredContent as {
    success: boolean;
    message?: string;
    data: unknown;
  };
}
async function call<T>(
  c: MinecraftClient,
  tool: string,
  input: Record<string, unknown>
): Promise<T> {
  const r = await raw(c, tool, input);
  assert(r?.success, JSON.stringify(r));
  return r.data as T;
}
const cmd = (command: string) => call(admin, "execute_command", { command });
const goalCall = (input: Record<string, unknown>, c = reconnect) =>
  call<GoalStatus>(c, "agent_goal", input);
const status = (id: string) => goalCall({ action: "status", goal_id: id });
async function wait(id: string) {
  for (let i = 0; i < 100; i++) {
    const s = await status(id);
    if (!["running", "pausing", "cancelling"].includes(s.state)) return s;
    await Bun.sleep(150);
  }
  throw new Error(`Goal did not finish ${id}`);
}
async function start(goal: Record<string, unknown>, extra = {}, c = reconnect) {
  const s = await goalCall(
    {
      action: "start",
      agent: name,
      request_id: crypto.randomUUID(),
      goal,
      ...extra,
    },
    c
  );
  ids.push(s.goal_id);
  return s;
}
async function check(label: string, fn: () => Promise<unknown>) {
  try {
    const data = await fn();
    reports.push({ label, passed: true, data });
    console.log(`PASS ${label}`);
  } catch (e) {
    reports.push({ label, passed: false, error: String(e) });
    console.error(`FAIL ${label}: ${String(e)}`);
  }
  writeFileSync(
    "/tmp/agent-goals-bds-results.json",
    JSON.stringify(reports, null, 2)
  );
}
let self: AgentSnapshot, guide: AgentSnapshot;
await Promise.all([
  admin.connect(),
  actor.connect(),
  reconnect.connect(),
  other.connect(),
]);
try {
  await cmd("tickingarea remove goal_test").catch(() => {});
  await cmd("tickingarea add 20 -64 14 31 -50 36 goal_test");
  self = await call(actor, "agent", { action: "create", name });
  guide = await call(admin, "agent", {
    action: "create",
    name: guideName,
    spawn: { x: 24.5, y: -60, z: 30.5 },
  });
  const follow = { type: "follow", entity_id: guide.entity_id!, distance: 3 };
  const step = (input: Record<string, unknown>, c = reconnect) =>
    call<AgentSnapshot>(c, "agent", {
      agent: name,
      ...(input["action"] === "status" ? {} : { wait_ms: 3000 }),
      ...input,
    });
  const reset = async () => {
    for (const id of ids) await goalCall({ action: "cancel", goal_id: id });
    await cmd(`tp "${self.player_name}" 24.5 -60 20.5`);
    await cmd(`tp "${guide.player_name}" 24.5 -60 30.5`);
    await step({ action: "turn", yaw: 0, pitch: 0 });
  };
  await check(
    "tool discovery, principal isolation, idempotent start and native exclusion",
    async () => {
      assert(
        (await reconnect.sdk.listTools()).tools.some(
          (t) => t.name === "agent_goal"
        )
      );
      await step({ action: "turn", yaw: 0, pitch: 0 }, actor);
      const input = {
        action: "start",
        agent: name,
        request_id: crypto.randomUUID(),
        goal: follow,
      };
      const s = await goalCall(input, actor);
      ids.push(s.goal_id);
      assert.equal((await goalCall(input, actor)).goal_id, s.goal_id);
      assert.equal(
        (
          await raw(actor, "agent_goal", {
            ...input,
            goal: { ...follow, distance: 4 },
          })
        ).message,
        "REQUEST_ID_CONFLICT"
      );
      assert.equal(
        (
          await raw(other, "agent_goal", {
            action: "status",
            goal_id: s.goal_id,
          })
        ).message,
        "GOAL_NOT_FOUND"
      );
      assert.equal(
        (
          await raw(other, "agent_goal", {
            action: "cancel",
            goal_id: s.goal_id,
          })
        ).message,
        "GOAL_NOT_FOUND"
      );
      const blocked = await raw(actor, "agent", {
        action: "turn",
        agent: name,
        yaw: 90,
      });
      assert.equal(blocked.message, "CONTROL_IN_USE");
      const caps = await call<{ generation: string; server_time: number }>(
        actor,
        "jobs",
        { action: "capabilities" }
      );
      const job = await raw(actor, "jobs", {
        action: "create",
        kind: "agent",
        agent: name,
        generation: caps.generation,
        job_id: `${caps.server_time}_${crypto.randomUUID()}`,
      });
      assert.equal(job.message, "CONTROL_IN_USE");
      // Closing the initiating HTTP controller must not kill the server-owned goal.
      await actor.close();
      const result = await wait(s.goal_id);
      assert.equal(result.state, "completed", JSON.stringify(result));
      assert.equal(result.model_calls, 0);
      const after = await step({ action: "status" });
      assert.equal(after.entity_id, self.entity_id);
      assert(Math.abs(after.position!.z - 30.5) <= 3.1);
      return result;
    }
  );
  await check(
    "pause, manual takeover, settings update, resume and total action budget",
    async () => {
      await reset();
      const s = await start(follow);
      const paused = await goalCall({ action: "pause", goal_id: s.goal_id });
      assert.equal(paused.state, "paused", JSON.stringify(paused));
      await step({ action: "turn", yaw: 0, pitch: 0 });
      const updated = await goalCall({
        action: "update",
        goal_id: s.goal_id,
        behavior: { threat_response: "retreat" },
      });
      assert.equal(updated.behavior.threat_response, "retreat");
      assert.equal(updated.expires_at, s.expires_at);
      await goalCall({ action: "resume", goal_id: s.goal_id });
      const complete = await wait(s.goal_id);
      assert.equal(complete.state, "completed", JSON.stringify(complete));
      await reset();
      const limited = await start(follow, { limits: { max_actions: 1 } });
      const r = await wait(limited.goal_id);
      assert.equal(r.state, "limit");
      assert.equal(r.actions, 1);
      return { paused, complete, limited: r };
    }
  );
  await check(
    "cancel releases control and stops movement; paused goals expire",
    async () => {
      await reset();
      const s = await start(follow);
      assert.equal(
        (await goalCall({ action: "cancel", goal_id: s.goal_id })).state,
        "cancelled"
      );
      const before = await step({ action: "status" });
      await Bun.sleep(700);
      const after = await step({ action: "status" });
      assert(Math.abs(before.position!.z - after.position!.z) < 0.1);
      await step({ action: "turn", yaw: 90, pitch: 0 });
      const expiring = await start(follow, { limits: { duration_ms: 1500 } });
      await goalCall({ action: "pause", goal_id: expiring.goal_id });
      await Bun.sleep(1700);
      assert.equal((await status(expiring.goal_id)).state, "limit");
      return { cancelled: s.goal_id, expired: await status(expiring.goal_id) };
    }
  );
  await check(
    "farm permission, young wheat protection and verified mature harvest/replant",
    async () => {
      await reset();
      const crop = { type: "farm", position: { x: 26, y: -60, z: 20 } };
      // The advertised farm schema requires explicit permission. The SDK
      // rejects invalid input before the tool can return structuredContent.
      for (const permission of [
        {},
        { behavior: { allow_block_breaking: false } },
      ]) {
        const denied = await reconnect.sdk.callTool({
          name: "agent_goal",
          arguments: {
            action: "start",
            agent: name,
            request_id: crypto.randomUUID(),
            goal: crop,
            ...permission,
          },
        });
        assert.equal(denied.isError, true, JSON.stringify(denied));
        assert.match(
          denied.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
          /Input validation error: Invalid arguments for tool agent_goal/i
        );
      }
      await cmd('setblock 26 -61 20 farmland ["moisturized_amount"=7]');
      await cmd('setblock 26 -60 20 wheat ["growth"=0]');
      await step({ action: "turn", position: { x: 26.5, y: -59.85, z: 20.5 } });
      const young = await start(crop, {
        behavior: { allow_block_breaking: true },
      });
      assert.equal((await wait(young.goal_id)).reason, "CROP_NOT_MATURE");
      await cmd('testforblock 26 -60 20 wheat ["growth"=0]');
      await cmd('setblock 26 -60 20 wheat ["growth"=7]');
      await cmd(
        `replaceitem entity "${self.player_name}" slot.hotbar 0 wheat_seeds 8`
      );
      await step({ action: "turn", position: { x: 26.5, y: -59.7, z: 20.5 } });
      const mature = await start(crop, {
        behavior: { allow_block_breaking: true },
      });
      const r = await wait(mature.goal_id);
      assert.equal(r.state, "completed", JSON.stringify(r));
      await cmd('testforblock 26 -60 20 wheat ["growth"=0]');
      return r;
    }
  );
  await check(
    "water blocks movement instead of falling into a channel",
    async () => {
      await reset();
      await cmd("fill 23 -61 22 26 -61 22 water");
      try {
        const s = await start(follow);
        const r = await wait(s.goal_id);
        assert.equal(r.state, "needs_plan", JSON.stringify(r));
        assert.equal(r.reason, "NO_SAFE_STEP");
        const p = (await step({ action: "status" })).position!;
        assert(p.z < 22 && p.y > -60.1);
        return { result: r, position: p };
      } finally {
        await cmd("fill 23 -61 22 26 -61 22 grass_block");
      }
    }
  );
  await check(
    "retreat goal and retreat behavior preempt follow without competing movement",
    async () => {
      await reset();
      await cmd("difficulty easy");
      await cmd('summon husk "GoalThreat" 24.5 -60 24.5');
      await cmd('effect @e[type=husk,name="GoalThreat"] slowness 60 255 true');
      const s = await start({
        type: "retreat",
        entity_types: ["husk"],
        distance: 6,
      });
      const retreat = await wait(s.goal_id);
      assert.equal(retreat.state, "completed", JSON.stringify(retreat));
      assert((await step({ action: "status" })).position!.z < 20);
      await reset();
      const combined = await start(follow, {
        behavior: { threat_response: "retreat", threat_types: ["husk"] },
      });
      let seen: GoalStatus | undefined;
      for (let i = 0; i < 30; i++) {
        const current = await status(combined.goal_id);
        if (current.phase === "retreat" && current.actions >= 1) {
          seen = current;
          break;
        }
        await Bun.sleep(80);
      }
      assert(seen, "Retreat should interrupt following");
      assert.equal(
        (await goalCall({ action: "pause", goal_id: combined.goal_id })).state,
        "paused"
      );
      const p = (await step({ action: "status" })).position!;
      assert(p.z < 20.5);
      // Move the fixture threat safely out of range but keep it visible, then resume.
      await cmd('tp @e[type=husk,name="GoalThreat"] 24.5 -60 29.5');
      await cmd(`tp "${guide.player_name}" 24.5 -60 22.5`);
      await goalCall({ action: "resume", goal_id: combined.goal_id });
      const r = await wait(combined.goal_id);
      assert.equal(r.state, "completed", JSON.stringify(r));
      return { retreat, combined: r };
    }
  );
} finally {
  for (const id of ids)
    await goalCall({ action: "cancel", goal_id: id }).catch(() => {});
  await Promise.all([
    actor.close().catch(() => {}),
    reconnect.close(),
    other.close(),
  ]);
  for (const n of [name, guideName])
    await call(admin, "agent", { action: "remove", agent: n }).catch(() => {});
  await cmd('kill @e[type=husk,name="GoalThreat"]').catch(() => {});
  await cmd("difficulty peaceful");
  await cmd("setblock 26 -60 20 air").catch(() => {});
  await cmd("setblock 26 -61 20 grass_block").catch(() => {});
  await cmd("fill 23 -61 22 26 -61 22 grass_block").catch(() => {});
  await cmd("kill @e[type=item,x=26,y=-60,z=20,r=3]").catch(() => {});
  await cmd("tickingarea remove goal_test").catch(() => {});
  await admin.close();
}
if (reports.some((r) => !r["passed"])) process.exitCode = 1;
