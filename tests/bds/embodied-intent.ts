/** Disposable local test world only. Reconfigures temporary player credentials.
 * Only --paid sends model requests, up to 12 across the two runs. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EmbodiedAgentController } from "../../src/controller/embodied/controller.js";
import {
  PlayerClient,
  type Frame,
} from "../../src/controller/embodied/transport.js";
import {
  configuredJev,
  type DecisionProvider,
} from "../../src/controller/jev.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import { McpTestClient } from "../helpers/mcp-client.js";

const paid = process.argv.includes("--paid");
const live = paid ? configuredJev() : undefined;
// Only the host's provider needs this credential. Keep it out of child processes.
delete process.env["TYPESAFE_API_KEY"];
const base = "http://localhost:8060";
const admin = new McpTestClient(
  base,
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const nonce = randomUUID().slice(0, 6);
const name = "Pip" + nonce,
  leader = "Kai" + nonce,
  friend = "Sam" + nonce;
const area = "group" + nonce;
const created: string[] = [];
const token = randomUUID();
const client = new PlayerClient(base + "/mcp/player", token);
const witnessToken = randomUUID();
const witness = new PlayerClient(base + "/mcp/player", witnessToken);
async function configure(id?: string) {
  const command = Bun.spawn(
    [".agents/skills/local-test-world/scripts/bds.sh", "bridge"],
    {
      env: {
        ...process.env,
        TYPESAFE_API_KEY: "",
        MCP_AGENT_MODE: "manual",
        MCP_PLAYER_CREDENTIALS: JSON.stringify(
          id ? { [id]: { token }, [created[2]!]: { token: witnessToken } } : {}
        ),
      },
      stdout: "ignore",
      stderr: "inherit",
    }
  );
  assert.equal(await command.exited, 0);
}
async function call(tool: string, args: Record<string, unknown>) {
  const response = await admin.callTool(tool, args);
  assert(!response.isError, response.text);
  return (response.raw.result!["structuredContent"] as { data: AgentSnapshot })
    .data;
}
const command = (command: string) => call("execute_command", { command });
const observe = () => client.observe(AbortSignal.timeout(5000));
const position = async () =>
  (await call("agent", { action: "status", agent: name })).position!;
function provider(order: string[]): DecisionProvider {
  return {
    reportsDispatch: !!live,
    async choose(state, options, signal, context) {
      assert.doesNotMatch(
        JSON.stringify(state),
        /"(?:agent_id|position|generation|entity_id|owner|camera|rotation|x|y|z)"\s*:/
      );
      const frame = (state as { observed: Frame }).observed;
      const decision = live
        ? await live.choose(state, options, signal, context)
        : {
            choice: order.find((k) => k in options) ?? "request_plan",
            confidence: 1,
          };
      console.log(
        JSON.stringify({
          players: frame.view.visible.filter((e) => e.type === "player"),
          pitch: frame.view.pitch,
          choice: decision.choice,
        })
      );
      return decision;
    },
  };
}
const stack = Bun.spawnSync([
  "docker",
  "compose",
  "-f",
  "docker-compose.bds-e2e.yml",
  "ps",
  "--status",
  "running",
  "--services",
]);
assert.match(
  stack.stdout.toString(),
  /^bridge$/m,
  "Start the disposable BDS stack first"
);
await admin.connect();
try {
  await command("tickingarea add 10 -64 10 31 -45 31 " + area + " true");
  await Bun.sleep(1000);
  for (const [who, x, z] of [
    [name, 20.5, 20.5],
    [leader, 19, 27.5],
    [friend, 22, 27.5],
  ] as const) {
    const player = await call("agent", {
      action: "create",
      name: who,
      spawn: { x, y: -60, z },
    });
    created.push(player.agent_id!);
  }
  await call("agent", { action: "release" });
  await configure(created[0]);
  await client.connect();
  await witness.connect();
  await command("tp " + name + " 20.5 -60 20.5 0 0");
  await Bun.sleep(300);
  const first = await observe();
  assert.deepEqual(
    new Set(
      first.view.visible.filter((e) => e.type === "player").map((e) => e.name)
    ),
    new Set([leader, friend])
  );
  const initial = await position();
  const follow = await new EmbodiedAgentController(
    client,
    provider(["follow_group"])
  ).run({
    intent:
      "Stay close to " +
      leader +
      " and " +
      friend +
      ". Approach the group and keep following them.",
    players: [leader, friend],
    max_actions: 4,
    max_model_calls: 5,
  });
  const after = await position();
  console.log(
    JSON.stringify({
      paid,
      follow: follow.recent_goals,
      calls: follow.model_calls,
      model: follow.model,
      decision_ms: follow.decision_ms,
      input_tokens: follow.input_tokens,
      stale: follow.stale,
      reason: follow.reason,
      progress: after.z - initial.z,
    })
  );
  assert(follow.recent_goals?.includes("follow") && after.z > initial.z + 0.15);
  // Move the named player out of sight. The other player remains in front.
  // Only the fixture knows where to look.
  await command("tp " + leader + " 14.5 -60 " + after.z);
  await Bun.sleep(300);
  assert(!(await observe()).view.visible.some((e) => e.name === leader));
  // Subscribe independently before the search so a successful receipt alone
  // cannot pass the announcement check.
  const listen = () => witness.observe(AbortSignal.timeout(5000));
  const cursor = (await listen()).view.cursor;
  const search = await new EmbodiedAgentController(
    client,
    provider(["announce_found", "search_players"])
  ).run({
    intent:
      "Find " +
      leader +
      ". Search by looking around until you see them. Announce when found, then finish.",
    permissions: { chat: true },
    max_actions: 6,
    max_model_calls: 7,
  });
  console.log(
    JSON.stringify({
      search: search.recent_goals,
      calls: search.model_calls,
      model: search.model,
      decision_ms: search.decision_ms,
      input_tokens: search.input_tokens,
      stale: search.stale,
      reason: search.reason,
      found: search.found_player,
      last: search.last_skill,
    })
  );
  assert.equal(search.found_player, leader);
  assert.equal(search.last_skill, "announce_found");
  assert((await observe()).view.visible.some((e) => e.name === leader));
  const announcements = async () =>
    (await listen()).view.events.filter(
      (e) =>
        e.kind === "chat" &&
        e.id > cursor &&
        e.from === name &&
        e.message === "I found " + leader + "!"
    );
  assert.equal((await announcements()).length, 1);
  console.log("A separate player heard the correct announcement.");

  // Change the scene while deliberating. This probe always uses a scripted
  // choice and no extra Jev requests, even during a paid trial.
  const swap = await new EmbodiedAgentController(client, {
    async choose(_, options) {
      assert(options["announce_found"]);
      await command("tp " + leader + " 27.5 -60 " + after.z);
      await command("tp " + friend + " 14.5 -60 " + after.z);
      await Bun.sleep(250);
      return { choice: "announce_found", confidence: 1 };
    },
  }).run({
    intent: "Find " + leader + " and announce when found.",
    players: [leader],
    permissions: { chat: true, combat: false },
    max_model_calls: 1,
  });
  const visible = (await observe()).view.visible.map((e) => e.name);
  assert(visible.includes(friend) && !visible.includes(leader));
  assert.equal(swap.stale, 1);
  assert.equal(swap.actions, 0);
  assert.equal(swap.found_player, undefined);
  assert.equal((await announcements()).length, 1);
  console.log(
    "Discarded the stale announcement after a bystander replaced the target."
  );
  // Real first-person rendering, empty-hand selection and native interaction.
  // Keep this regression scripted even in paid mode.
  await command("tp " + friend + " 30 -60 11");
  await command("tp " + leader + " 20.5 -60 30.5");
  await command("tp " + name + " 20.5 -60 20.5 0 0");
  await command("fill 17 -60 22 23 -57 22 stone");
  try {
    await command("fill 20 -60 22 20 -59 22 air");
    await command(
      'setblock 20 -60 22 spruce_door ["direction"=1,"open_bit"=false]'
    );
    await command("replaceitem entity " + name + " slot.hotbar 0 stone 1");
    await Bun.sleep(300);
    await client.act({
      tool: "look",
      args: { yaw: 0, pitch: 20 - (await observe()).view.pitch },
    });
    const actions: string[] = [];
    const doorRun = await new EmbodiedAgentController(client, {
      async choose(_, options) {
        const choice =
          ["free_hand", "open_door", "aim_interaction", "follow_group"].find(
            (k) => k in options
          ) ?? "request_plan";
        actions.push(choice);
        return { choice, confidence: 1 };
      },
    }).run({
      intent: "Follow " + leader + " through the door.",
      players: [leader],
      vision: "auto",
      permissions: { doors: true },
      max_actions: 8,
      max_model_calls: 8,
    });
    assert(
      doorRun.vision_requests > 0,
      "No first-person PNG reached the decision provider"
    );
    assert.deepEqual(actions.slice(0, 2), ["free_hand", "open_door"]);
    assert.equal(actions.filter((k) => k === "open_door").length, 1);
    assert((await position()).z > 23, "Player did not pass through the door");
    assert.equal(
      (await observe()).inventory.slots.find((s) => s.slot === 0)?.type,
      "minecraft:stone"
    );
    console.log(
      "Crossed the door with an empty hand and retained the held item."
    );
  } finally {
    await command("fill 17 -60 22 23 -57 22 air");
  }
} finally {
  await witness.close().catch(() => {});
  await client.close().catch(() => {});
  for (const agent_id of created)
    await admin
      .callTool("agent", { action: "remove", agent_id })
      .catch(() => {});
  await admin
    .callTool("execute_command", { command: "tickingarea remove " + area })
    .catch(() => {});
  await admin.close();
  await configure();
}
