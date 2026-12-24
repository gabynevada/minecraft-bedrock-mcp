/**
 * Stops each bridge on a real server while a goal walks its character, and has the next bridge see
 * what that left behind. The character must be free at once, and not only when its lease ends after 15
 * seconds, and its last action must have ended the same way. stopping.ts compares every detail.
 *
 *     export MCP_AGENT_MODE=manual MCP_AGENT_SPAWN='{"x":24.5,"y":-60,"z":20.5}'
 *     parity/real.sh parity/stopping-real.ts ts=../../dist/bedrock-mcp blood=/path/to/bridge last=/path/to/bridge
 *
 * The last bridge only looks at what the one before it left. No goal here needs a decision service.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSnapshot } from "../../../src/agent/protocol.js";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import type { GoalStatus } from "../../../src/controller/goals.js";
import { readToolEnvelope } from "../../../tests/helpers/mcp-result.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const file = join(process.env["PARITY_DIR"]!, "stopping.json");
interface Left {
  by: string;
  at: number;
  action: string;
}

const client = new MinecraftClient({ url, token });
await client.connect();
async function call<T>(tool: string, args: Record<string, unknown>) {
  const got = await client.sdk.callTool({ name: tool, arguments: args });
  const told = await readToolEnvelope(
    got,
    (uri) => client.sdk.readResource({ uri }),
    tool
  );
  assert(told.success, `${tool} ${JSON.stringify(args)}: ${told.message}`);
  return told.data as T;
}
/** A command that changes nothing counts as failed, which is fine here. */
const command = (text: string) =>
  client.sdk.callTool({
    name: "execute_command",
    arguments: { command: text },
  });
const act = (agent: string, args: Record<string, unknown>) =>
  call<AgentSnapshot>("agent", { agent, ...args });

if (existsSync(file)) {
  const left = JSON.parse(readFileSync(file, "utf8")) as Left;
  const { action } = await act("Tim", {
    action: "status",
    action_id: left.action,
  });
  // This fails with CONTROL_IN_USE if nobody released the character.
  await act("Tim", { action: "jump", wait_ms: 3000 });
  const passed = Date.now() - left.at;
  assert(passed < 14_000, `too late to tell: ${passed} ms`);
  assert.equal(action?.state, "completed", JSON.stringify(action));
  console.log(
    `${left.by} left its character free after at most ${passed} ms, and its ${action.action} ${action.state}`
  );
} else {
  await command("tickingarea add 16 -64 16 47 -40 47 parity");
  await Bun.sleep(1500);
  await command("difficulty peaceful");
  for (const [agent, z] of [
    ["Tim", 20.5],
    ["Gaby", 44.5],
  ] as const)
    await call("agent", {
      action: "create",
      name: agent,
      spawn: { x: 24.5, y: -60, z },
      wait_ms: 5000,
    });
}
if (name !== "last") {
  await command("fill 22 -60 18 27 -55 46 air");
  await command("fill 22 -61 18 27 -61 46 grass_block");
  await command("tp Tim 24.5 -60 20.5");
  await act("Tim", { action: "turn", yaw: 0, pitch: 0, wait_ms: 3000 });
  const { entity_id } = await act("Gaby", { action: "status" });
  await call("agent", { action: "release" });
  await call<GoalStatus>("agent_goal", {
    action: "start",
    agent: "Tim",
    request_id: crypto.randomUUID(),
    goal: { type: "follow", entity_id, distance: 3 },
  });
  let action: AgentSnapshot["action"];
  const until = Date.now() + 10_000;
  do {
    assert(Date.now() < until, "the character never moved");
    ({ action } = await act("Tim", { action: "status" }));
  } while (action?.state !== "running" || action.action !== "move");
  const left: Left = { by: name, at: Date.now(), action: action.action_id };
  writeFileSync(file, JSON.stringify(left));
}
// The bridge gets its signal as soon as this script is over.
process.exit(0);
