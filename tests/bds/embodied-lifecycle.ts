/** Disposable local-test-world with MCP_AGENT_MODE=manual. --paid permits
 * up to four Jev requests from the bridge. The default spends zero. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { McpTestClient } from "../helpers/mcp-client.js";
import type { Frame } from "../../src/controller/embodied/transport.js";

const paid = process.argv.includes("--paid");
const token = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const admin = new McpTestClient("http://localhost:8060", token);
const inspector = new McpTestClient("http://localhost:8060", token);
const suffix = randomUUID().slice(0, 6);
const area = "hosted" + suffix;
const name = "Pip" + suffix;
type Status = {
  agent_id: string;
  run_id: string;
  state: string;
  actions: number;
  model_calls: number;
  result?: {
    reason: string;
    actions: number;
    model_calls: number;
    model?: string;
    input_tokens: number;
  };
};
async function call<T = Status>(
  args: Record<string, unknown>,
  tool = "embodied_agent",
  client = admin
) {
  const response = await client.callTool(tool, args);
  assert(!response.isError, tool + " " + response.text);
  return (response.raw.result!["structuredContent"] as { data: T }).data;
}
async function finish(agent_id: string) {
  for (let i = 0; i < 100; i++) {
    const record = await call({ action: "status", agent_id });
    if (record.result) return record.result;
    await Bun.sleep(100);
  }
  throw new Error("Run did not terminate");
}

let id: string | undefined;
await admin.connect();
await inspector.connect();
try {
  await call(
    { command: "tickingarea add 16 -64 16 31 -40 31 " + area + " true" },
    "execute_command"
  );
  await Bun.sleep(1000);
  const request = {
    action: "create",
    name,
    request_id: randomUUID(),
    objective: "explore",
    max_actions: 1,
    max_model_calls: paid ? 3 : 0,
    duration_ms: 15000,
  };
  const created = await call(request);
  id = created.agent_id;
  assert(id);
  const selector = { agent_id: id };
  if (paid) {
    const paused = await call({ action: "pause", ...selector });
    assert.equal(paused.state, "paused");
    const busy = await inspector.callTool("agent", {
      action: "turn",
      ...selector,
      yaw: 10,
      pitch: 0,
    });
    assert(busy.isError && busy.text.includes("CONTROL_IN_USE"), busy.text);
  }
  const replay = await call(request, "embodied_agent", inspector);
  assert.equal(replay.run_id, created.run_id);
  const list = await call<{ agents: Status[] }>({ action: "list" });
  assert.equal(list.agents.filter((a) => a.agent_id === id).length, 1);
  const frame = await call<Frame>({ action: "observe", ...selector });
  assert.equal(frame.view.name, name);
  assert.equal(frame.view.lifecycle, "alive");
  assert.doesNotMatch(
    JSON.stringify(frame),
    /"(?:agent_id|position|generation|entity_id|owner|fingerprint|camera|evidence|x|y|z)"\s*:/
  );
  if (paid) {
    const resumed = await call(
      { action: "resume", ...selector },
      "embodied_agent",
      inspector
    );
    assert.equal(resumed.run_id, created.run_id);
    assert.equal(resumed.state, "running");
  }
  const first = await finish(id);
  console.log(JSON.stringify({ paid, name, first }));
  assert(first.model_calls <= request.max_model_calls);
  if (paid) {
    assert(first.model && first.input_tokens > 0);
    assert.equal(first.actions, 1);
  } else assert.equal(first.reason, "MODEL_CALL_LIMIT");

  const next = await call({
    action: "objective",
    ...selector,
    objective: "survive",
    max_model_calls: paid ? 1 : 0,
    max_actions: 1,
  });
  assert.notEqual(next.run_id, created.run_id);
  const second = await finish(id);
  console.log(JSON.stringify({ second }));
  assert(second.model_calls <= (paid ? 1 : 0));
  const adaptive = await call<{
    run_id: string;
    plan: { objective: string; self_defense: boolean };
  }>({
    action: "intent",
    ...selector,
    intent: "Catch up with my group.",
    players: ["Kai", "Sam"],
    permissions: { combat: false },
    max_model_calls: 0,
  });
  assert.notEqual(adaptive.run_id, next.run_id);
  assert.equal(adaptive.plan.objective, "intent");
  assert.equal(adaptive.plan.self_defense, false);
  assert.equal((await finish(id)).model_calls, 0);
  const attached = await call({
    action: "start",
    ...selector,
    max_model_calls: 0,
  });
  assert.notEqual(attached.run_id, next.run_id);
  const stopped = await call({ action: "stop", ...selector });
  assert(["stopped", "limit"].includes(stopped.state));
  const character = await call<{ lifecycle: string }>(
    { action: "status", ...selector },
    "agent",
    inspector
  );
  assert.equal(character.lifecycle, "alive");
  assert.deepEqual(await call({ action: "remove", ...selector }), {
    ...selector,
    removed: true,
    memory_removed: true,
  });
  id = undefined;
  const missing = await inspector.callTool("agent", {
    action: "status",
    ...selector,
  });
  assert(
    missing.isError && missing.text.includes("AGENT_NOT_FOUND"),
    missing.text
  );
  console.log("Hosted lifecycle passed");
} finally {
  if (id)
    await admin.callTool("embodied_agent", { action: "remove", agent_id: id });
  await admin.callTool("execute_command", {
    command: "tickingarea remove " + area,
  });
  await Promise.all([admin.close(), inspector.close()]);
}
