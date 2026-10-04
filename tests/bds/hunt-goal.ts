/** Bounded real-Jev hunt acceptance. Run alone against the disposable local BDS
 * stack with manual agents and TYPESAFE_API_KEY configured on its bridge.
 * No network bot; no global gamerule/difficulty changes. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";

const client = new MinecraftClient({
  url: "http://localhost:8060/mcp",
  token: process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token",
});
const prefix = `Hunt_${Date.now().toString(36)}`;
const area = `${prefix}_area`;
const output =
  process.env["HUNT_TEST_OUTPUT"] ?? "/tmp/hunt-goal-bds-results.json";
const names = new Set<string>();
const goals = new Set<string>();
const cleanupErrors: string[] = [];
const report: Record<string, unknown> = {
  started_at: new Date().toISOString(),
  passed: false,
};

async function raw(tool: string, args: Record<string, unknown>) {
  const invoke = () => client.sdk.callTool({ name: tool, arguments: args });
  let result;
  try {
    result = await invoke();
  } catch (error) {
    const safe =
      tool === "observe" ||
      ["status", "pause", "resume", "cancel"].includes(
        String(args["action"])
      ) ||
      typeof args["request_id"] === "string";
    if (!safe || !String(error).includes("socket connection was closed"))
      throw error;
    result = await invoke();
  }
  return result.structuredContent as {
    success: boolean;
    message?: string;
    data: unknown;
  };
}
async function call<T>(
  tool: string,
  args: Record<string, unknown>
): Promise<T> {
  const result = await raw(tool, args);
  assert(result?.success, JSON.stringify(result));
  return result.data as T;
}
const command = (command: string) => call("execute_command", { command });
async function fill(commandText: string) {
  await command(commandText).catch((error: unknown) => {
    if (!String(error).includes("zero successful results")) throw error;
  });
}
const snapshot = (agent: AgentSnapshot) =>
  call<AgentSnapshot>("agent", {
    action: "status",
    agent_id: agent.agent_id,
  });
const step = (agent: AgentSnapshot, input: Record<string, unknown>) =>
  call<AgentSnapshot>("agent", {
    agent_id: agent.agent_id,
    ...input,
    wait_ms: 5000,
    request_id: crypto.randomUUID(),
  });
const goal = (input: Record<string, unknown>) =>
  call<GoalStatus>("agent_goal", input);
async function create(suffix: string, x: number, z: number) {
  const name = `${prefix}_${suffix}`;
  names.add(name); // Also clean a mutation whose network outcome is unknown.
  const agent = await call<AgentSnapshot>("agent", {
    action: "create",
    name,
    spawn: { x, y: -60, z },
    request_id: crypto.randomUUID(),
    wait_ms: 5000,
  });
  assert(agent.agent_id && agent.entity_id && agent.player_name);
  assert.equal(agent.lifecycle, "alive");
  await command(`gamemode survival "${agent.player_name}"`);
  return agent;
}

await client.connect();
try {
  // Separate from the standard scene and performance arena; all writes stay
  // within this disposable flat-world patch.
  await command(`tickingarea add 192 -64 192 223 -40 223 ${area} true`);
  await Bun.sleep(500);
  await fill("fill 200 -61 200 216 -61 216 grass_block");
  await fill("fill 200 -60 200 216 -55 216 air");
  const hunter = await create("H", 208.5, 205.5);
  const quarry = await create("Q", 208.5, 208.5);
  const bystander = await create("B", 211.5, 205.5);
  report["actors"] = { hunter, quarry, bystander };
  await command(
    `replaceitem entity "${hunter.player_name}" slot.hotbar 0 iron_sword 1`
  );
  await step(hunter, { action: "equip", slot: 0 });
  await step(hunter, { action: "turn", yaw: 0, pitch: 0 });
  // Four five-block-high walls enclose the quarry without replacing its feet
  // or floor. It can be heard nearby but cannot be struck through these walls.
  for (const bounds of [
    "207 -60 207 209 -56 207",
    "207 -60 209 209 -56 209",
    "207 -60 208 207 -56 208",
    "209 -60 208 209 -56 208",
  ])
    await fill(`fill ${bounds} stone`);
  const initial = await snapshot(quarry);
  const initialBystander = await snapshot(bystander);
  assert.equal(initial.health, 20);
  assert.equal(initialBystander.health, 20);
  const started = await goal({
    action: "start",
    agent_id: hunter.agent_id,
    request_id: crypto.randomUUID(),
    decision: "jev",
    goal: {
      type: "hunt",
      players: [quarry.player_name],
      tracking: "sight",
      head_start_ms: 0,
      respawn_grace_ms: 0,
      until: "all_killed",
      allow_retaliation: "none",
      announce: false,
      arena: { center: { x: 208, y: -60, z: 208 }, radius: 12 },
    },
    limits: { duration_ms: 30000, max_actions: 50, max_model_calls: 30 },
  });
  goals.add(started.goal_id);
  const blocked = await raw("agent", {
    action: "turn",
    agent_id: hunter.agent_id,
    yaw: 90,
    request_id: crypto.randomUUID(),
  });
  assert.equal(blocked.message, "CONTROL_IN_USE");
  await command("testforblock 208 -59 207 stone");
  await Bun.sleep(1200);
  const hidden = await snapshot(quarry);
  const hiddenGoal = await goal({ action: "status", goal_id: started.goal_id });
  assert.equal(hidden.health, initial.health, "Occluded quarry was damaged");
  assert.equal(
    hiddenGoal.hunt?.strikes ?? 0,
    0,
    "Hunt struck an occluded target"
  );
  assert.equal((await snapshot(bystander)).health, initialBystander.health);
  report["hidden"] = { quarry: hidden, goal: hiddenGoal };
  console.log("PASS hidden quarry and non-quarry remain unharmed");

  const paused = await goal({ action: "pause", goal_id: started.goal_id });
  assert.equal(paused.state, "paused", JSON.stringify(paused));
  const manual = await step(hunter, { action: "turn", yaw: 0, pitch: 0 });
  assert.equal(
    manual.action?.state,
    "completed",
    "Pause did not release native ownership"
  );
  report["pause"] = { goal: paused, manual_action: manual.action };
  console.log("PASS pause releases native ownership");

  await fill("fill 207 -60 207 209 -56 209 air");
  await command(`tp "${hunter.player_name}" 208.5 -60 205.5`);
  await command(`tp "${quarry.player_name}" 208.5 -60 208.5`);
  await step(hunter, { action: "turn", entity_id: quarry.entity_id });
  const resumedAt = Date.now();
  await goal({ action: "resume", goal_id: started.goal_id });
  const deadline = Math.min(started.expires_at + 1000, Date.now() + 20000);
  let current = await goal({ action: "status", goal_id: started.goal_id });
  let target = await snapshot(quarry);
  let firstDamageMs: number | undefined;
  while (Date.now() < deadline) {
    const nonQuarry = await snapshot(bystander);
    assert.equal(
      nonQuarry.health,
      initialBystander.health,
      "Non-quarry took damage"
    );
    if ((target.health ?? 20) < initial.health && firstDamageMs === undefined)
      firstDamageMs = Date.now() - resumedAt;
    if (current.state !== "running") break;
    await Bun.sleep(200);
    [current, target] = await Promise.all([
      goal({ action: "status", goal_id: started.goal_id }),
      snapshot(quarry),
    ]);
  }
  report["combat"] = {
    goal: current,
    quarry: target,
    first_damage_ms: firstDamageMs,
  };
  assert.equal(current.state, "completed", JSON.stringify(current));
  assert.equal(current.reason, "ALL_KILLED", JSON.stringify(current));
  assert.equal(target.lifecycle, "dead");
  assert.equal(target.health, 0);
  assert(firstDamageMs !== undefined, "No physical quarry damage observed");
  assert(current.model_calls > 0 && current.model_calls <= 30);
  assert(current.input_tokens > 0, "Requires successful real Jev inference");
  assert((current.hunt?.strikes ?? 0) > 0);
  assert((current.hunt?.kills ?? 0) >= 1);
  assert.equal(
    (await step(hunter, { action: "turn", yaw: 90 })).action?.state,
    "completed"
  );
  console.log(
    "PASS real Jev selects guarded melee, kills named quarry, and releases ownership"
  );
  report["passed"] = true;
} catch (error) {
  report["error"] = String(error);
  console.error(`FAIL hunt acceptance: ${String(error)}`);
  process.exitCode = 1;
} finally {
  for (const goal_id of goals)
    await goal({ action: "cancel", goal_id }).catch((error: unknown) =>
      cleanupErrors.push(`goal ${goal_id}: ${String(error)}`)
    );
  for (const agent of names)
    await call("agent", {
      action: "remove",
      agent,
      request_id: crypto.randomUUID(),
      wait_ms: 5000,
    }).catch((error: unknown) =>
      cleanupErrors.push(`agent ${agent}: ${String(error)}`)
    );
  await fill("fill 207 -60 207 209 -56 209 air").catch((error: unknown) =>
    cleanupErrors.push(`walls: ${String(error)}`)
  );
  await command("kill @e[type=item,x=208,y=-60,z=208,r=12]").catch(
    (error: unknown) => {
      if (!/zero successful results|No targets matched/.test(String(error)))
        cleanupErrors.push(`drops: ${String(error)}`);
    }
  );
  await command(`tickingarea remove ${area}`).catch((error: unknown) =>
    cleanupErrors.push(`area: ${String(error)}`)
  );
  await client
    .close()
    .catch((error: unknown) => cleanupErrors.push(`client: ${String(error)}`));
  report["cleanup_errors"] = cleanupErrors;
  report["finished_at"] = new Date().toISOString();
  if (cleanupErrors.length) {
    report["passed"] = false;
    process.exitCode = 1;
  }
  writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(`Hunt acceptance evidence: ${output}`);
}
