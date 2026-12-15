/** Disposable local test world only. Reconfigures temporary player credentials.
 * Only --paid sends model requests, up to 20 across the four runs. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { recordingDirectory, trial } from "../helpers/recording/trial.js";
import { joinClips } from "../helpers/recording/video.js";
import { followCamera } from "../helpers/recording/spectator.js";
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
const leaderToken = randomUUID();
const leaderClient = new PlayerClient(base + "/mcp/player", leaderToken);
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
          id
            ? {
                [id]: { token },
                [created[1]!]: { token: leaderToken },
                [created[2]!]: { token: witnessToken },
              }
            : {}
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
const spectator = process.argv
  .find((a) => a.startsWith("--spectator="))
  ?.slice("--spectator=".length);
const recording = process.argv.includes("--record") || spectator !== undefined;
if (
  spectator !== undefined &&
  (!spectator || process.env["BDS_SPECTATOR"] !== "1")
)
  throw Error("Use BDS_SPECTATOR=1 with --spectator=<exact player name>");
const settings = recording
  ? {
      root: await recordingDirectory(),
      glance: client.glance.bind(client),
      live: paid,
      ...(spectator && {
        spectator: { camera: followCamera(admin, spectator), position },
      }),
    }
  : undefined;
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
          level: frame.view.level_walk_ahead,
          aimed: frame.view.crosshair_entity,
          nearby: frame.view.visible
            .filter((e) => e.type !== "player")
            .map((e) => [e.type, e.distance]),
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
  // Bind the other test players before a long recording or paid run hits
  // the pack's 60-second suspension timeout for unclaimed characters.
  await leaderClient.connect();
  await leaderClient.observe(AbortSignal.timeout(5000));
  await witness.observe(AbortSignal.timeout(5000));
  await command("tp " + name + " 20.5 -60 20.5 0 0");
  await Bun.sleep(300);
  const first = await observe();
  assert.deepEqual(
    new Set(
      first.view.visible.filter((e) => e.type === "player").map((e) => e.name)
    ),
    new Set([leader, friend])
  );
  // Keep one assignment through approach, a quiet interval, losing sight
  // of the leader and reacquisition. Only the fixture can relocate anyone.
  const start = await position();
  const companionActions = paid ? 16 : 24;
  let holds = 0;
  let walkedForward = false;
  let facedLeader = false;
  let separated = false;
  let reunited = false;
  const companion = await trial(
    settings,
    "companion",
    {
      observe: (signal) => client.observe(signal),
      async act(commandToRun, receive) {
        if (
          !separated &&
          (commandToRun.tool === "move" || commandToRun.tool === "wait")
        ) {
          const { view } = await observe();
          const target = view.visible.find((e) => e.name === leader);
          if (commandToRun.tool === "move") {
            walkedForward ||=
              commandToRun.args.gait === "walk" && Math.abs(view.pitch) <= 8;
          } else if (
            target &&
            target.distance <= 4 &&
            Math.abs(target.pitch ?? 90) <= 5 &&
            Math.abs(view.pitch) <= 5
          )
            facedLeader = true;
        }
        const relocate = commandToRun.tool === "wait" && ++holds === 3;
        const result = await client.act(
          commandToRun,
          relocate ? undefined : receive
        );
        if (relocate) {
          const here = await position();
          await command("tp " + leader + " 14.5 -60 " + here.z);
          await Bun.sleep(200);
          separated = !(await observe()).view.visible.some(
            (e) => e.name === leader
          );
        }
        if (separated && commandToRun.tool === "look")
          reunited ||= (await observe()).view.visible.some(
            (e) => e.name === leader
          );
        return result;
      },
    },
    provider(["follow_group", "search_players"])
  ).run({
    mode: "role",
    intent:
      "Be " +
      leader +
      "'s adventure companion. Follow them, stay nearby and look for them if separated.",
    players: [leader],
    max_actions: companionActions,
    max_model_calls: 4,
    duration_ms: 30000,
  });
  console.log(JSON.stringify({ companion, holds, separated, reunited }));
  assert.equal(companion.reason, "CONTROL_LIMIT");
  assert.equal(companion.actions, companionActions);
  assert(companion.model_calls < companion.actions);
  assert(companion.recent_goals?.includes("find"));
  assert(separated && reunited && (await position()).z > start.z + 0.15);
  assert.equal(companion.current_goal, "follow");
  assert(walkedForward, "No forward-facing walk on the flat approach");
  assert(facedLeader, "Did not face the nearby companion at eye level");
  await command("tp " + leader + " 19 -60 27.5");
  await command("tp " + name + " 20.5 -60 20.5 0 0");
  await Bun.sleep(300);
  const initial = await position();
  const follow = await trial(
    settings,
    "group",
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
  const search = await trial(
    settings,
    "search",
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
  const swap = await trial(
    settings && { ...settings, live: false },
    "bystander",
    client,
    {
      async choose(_, options) {
        assert(options["announce_found"]);
        await command("tp " + leader + " 27.5 -60 " + after.z);
        await command("tp " + friend + " 14.5 -60 " + after.z);
        await Bun.sleep(250);
        return { choice: "announce_found", confidence: 1 };
      },
    }
  ).run({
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
    const doorRun = await trial(
      settings && { ...settings, live: false },
      "door",
      client,
      {
        async choose(_, options) {
          const choice =
            ["free_hand", "open_door", "aim_interaction", "follow_group"].find(
              (k) => k in options
            ) ?? "request_plan";
          actions.push(choice);
          return { choice, confidence: 1 };
        },
      }
    ).run({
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
    const exit = await position();
    if (exit.z <= 23)
      assert.fail(
        "Player did not pass through the door " +
          JSON.stringify({
            exit,
            actions,
            doorRun,
            view: (await observe()).view,
          })
      );
    assert.equal(
      (await observe()).inventory.slots.find((s) => s.slot === 0)?.type,
      "minecraft:stone"
    );
    console.log(
      "Crossed the door with an empty hand and retained the held item."
    );

    // Repeat in role mode. Check the physical crossing independently of
    // the chosen strategy, which may cover several steps.
    await command("tp " + name + " 20.5 -60 20.5 0 0");
    await command("fill 20 -60 22 20 -59 22 air");
    await command(
      'setblock 20 -60 22 spruce_door ["direction"=1,"open_bit"=false]'
    );
    await Bun.sleep(300);
    await client.act({ tool: "equip", args: { slot: 0, hotbar_slot: 0 } });
    await client.act({
      tool: "look",
      args: { yaw: 0, pitch: 20 - (await observe()).view.pitch },
    });
    const passage = await trial(
      settings,
      "passage",
      client,
      provider(["free_hand", "open_door", "aim_interaction", "follow_group"])
    ).run({
      mode: "role",
      intent:
        "Be " +
        leader +
        "'s companion. Open the door and follow them through it. Stay near them.",
      players: [leader],
      permissions: { doors: true },
      vision: "auto",
      max_actions: 12,
      max_model_calls: 4,
    });
    console.log(JSON.stringify({ passage }));
    assert(passage.milestones?.includes("opened_passage"));
    assert.equal(passage.actions, 12);
    assert((await position()).z > 23, "Companion did not cross the door");
    const beyond = (await observe()).view;
    assert(
      Math.abs(beyond.pitch) <= 8 &&
        beyond.visible.some((e) => e.name === leader),
      "Did not look up toward the companion after crossing"
    );
    assert.equal(
      (await observe()).inventory.slots.find((s) => s.slot === 0)?.type,
      "minecraft:stone"
    );
  } finally {
    await command("fill 17 -60 22 23 -57 22 air");
  }
} finally {
  await leaderClient.close().catch(() => {});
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
if (settings)
  await joinClips(
    settings.root,
    ["companion", "group", "search", "bystander", "door", "passage"],
    !!spectator
  );
