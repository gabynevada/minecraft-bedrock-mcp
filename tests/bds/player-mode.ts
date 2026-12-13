/** Disposable local-test-world only. Restarts its bridge with temporary player credentials. */
import { PlayerClient } from "../../src/controller/embodied/transport.js";
import { EmbodiedAgentController } from "../../src/controller/embodied/controller.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import { McpTestClient } from "../helpers/mcp-client.js";
import type { AgentSnapshot, PlayerEvent } from "../../src/agent/protocol.js";
const base = "http://localhost:8060";
const adminToken = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const admin = new McpTestClient(base, adminToken);
const tokens = [randomUUID(), randomUUID(), randomUUID()];
const [pip, friend] = tokens.map(
  (t) => new McpTestClient(base, t, "override", "/mcp/player")
) as [McpTestClient, McpTestClient];
const nonce = randomUUID().slice(0, 6);
const area = "play" + nonce;
const names = ["Pip" + nonce, "Buddy" + nonce, "Scout" + nonce];
const bindings: Record<string, { token: string }> = {};
async function configure(players: typeof bindings) {
  const command = Bun.spawn(
    [".agents/skills/local-test-world/scripts/bds.sh", "bridge"],
    {
      env: {
        ...process.env,
        MCP_AGENT_MODE: "manual",
        MCP_PLAYER_CREDENTIALS: JSON.stringify(players),
      },
      stdout: "inherit",
      stderr: "inherit",
    }
  );
  assert.equal(await command.exited, 0);
}
async function call<T = Record<string, unknown>>(
  client: McpTestClient,
  tool: string,
  args: Record<string, unknown> = {}
) {
  const r = await client.callTool(tool, args);
  assert(!r.isError, tool + " " + r.text);
  if (client !== admin)
    assert.doesNotMatch(
      r.text,
      /"(?:agent_id|position|entity_id|generation|fingerprint|evidence|head_position|x|y|z|camera|rotation|movement|render)"\s*:/
    );
  if (tool === "observe" && args["image"]) {
    assert.equal(r.images.length, 1, r.text);
    await Bun.write(
      "/tmp/player-mode.png",
      Buffer.from(r.images[0]!.data, "base64")
    );
  }
  return (r.raw.result!["structuredContent"] as { data: T }).data;
}
const run = (command: string) => call(admin, "execute_command", { command });
// Optional, unseeded encounter. Only the fixture sees the world-level evidence.
// The scripted provider can only listen. All responses must come from the controller.
async function verifySelfDefense(preempt: boolean) {
  const name = names[2]!;
  const tag = "threat" + nonce;
  const player = new PlayerClient(base + "/mcp/player", tokens[2]!);
  await player.connect();
  try {
    await run("tp " + name + " 28.5 -60 28.5 0 0");
    // Teleporting can preserve the native look-at target from the roof build.
    // Establish the test pose before the controller receives any observations.
    const pose = await player.observe(new AbortController().signal);
    assert.equal(
      await player.act({
        tool: "look",
        args: { yaw: 0, pitch: -pose.view.pitch },
      }),
      "completed"
    );
    await run("give " + name + " iron_sword 1");
    await run("gamerule naturalregeneration false");
    await run("difficulty normal");
    const choiceStarted = Promise.withResolvers<void>();
    const delay = 1100;
    let started = 0;
    let interruptedMs: number | undefined;
    const controller = new EmbodiedAgentController(player, {
      choose: async (_, __, signal) => {
        if (preempt && !started) {
          started = performance.now();
          choiceStarted.resolve();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                interruptedMs = performance.now() - started;
                resolve();
              },
              { once: true }
            );
          });
        }
        return { choice: "listen", confidence: 1 };
      },
    });
    // Subscribe before the first hit, without providing a bearing or target.
    const initial = await player.observe(new AbortController().signal);
    assert.equal(initial.view.health, 20);
    assert(Math.abs(initial.view.pitch) < 3, "Expected level starting view");
    const remaining = async () =>
      (
        await call<{ count: number }>(admin, "entities", {
          op: "query",
          tags: [tag],
        })
      ).count;
    const summon = async () => {
      await run(
        'summon husk "' + tag + '" 28.5 -60 ' + (preempt ? 30.5 : 26.5)
      );
      await run('tag @e[type=husk,name="' + tag + '"] add ' + tag);
      assert.equal(await remaining(), 1);
    };
    if (!preempt) await summon();
    const abort = new AbortController();
    const trial = controller.run(
      {
        objective: "survive",
        max_actions: 20,
        duration_ms: 12000,
      },
      abort.signal
    );
    try {
      if (preempt) {
        await Promise.race([choiceStarted.promise, trial]);
        assert(started, "Expected a routine decision before the encounter");
        await summon();
      }
    } catch (error) {
      abort.abort();
      await trial;
      throw error;
    }
    const result = await trial;
    const status = await call<AgentSnapshot>(admin, "agent", {
      action: "status",
      agent: name,
    });
    const enemies = await remaining();
    console.log("Embodied defense", {
      result,
      health: status.health,
      lifecycle: status.lifecycle,
      enemies,
      interruptedMs,
    });
    if (preempt) {
      assert(result.preemptions > 0);
      assert(interruptedMs !== undefined && interruptedMs < delay);
    }
    assert.equal(status.lifecycle, "alive");
    assert(result.attack_attempts > 0);
    assert.equal(enemies, 0);
  } finally {
    await player.close();
    await run("difficulty peaceful");
    await run("gamerule naturalregeneration true");
  }
}

const slots = async () =>
  (
    await call<{ slots: { type: string; slot: number; count: number }[] }>(
      pip,
      "inventory"
    )
  ).slots;
const inspect = () =>
  call<{ cursor: number; crosshair: { block: string; face: string } | null }>(
    pip,
    "observe",
    { image: false }
  );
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
assert.equal(stack.exitCode, 0);
assert.match(
  stack.stdout.toString(),
  /^bridge$/m,
  "Start the disposable BDS stack first"
);
await admin.connect();
try {
  await run("tickingarea add 15 -64 15 31 -45 31 " + area + " true");
  await Bun.sleep(500);
  for (const [i, name] of names.entries()) {
    const s = await call<AgentSnapshot>(admin, "agent", {
      action: "create",
      name,
      spawn:
        i === 2
          ? { x: 26.5, y: -60, z: 26.5 }
          : { x: 20.5 + i * 4, y: -60, z: 20.5 },
    });
    bindings[s.agent_id!] = { token: tokens[i]! };
  }
  await run("give " + names[0] + " oak_log 1");
  await call(admin, "agent", { action: "release" });
  await configure(bindings);
  // Select only offered skills. The controller has a single player token.
  await run("tp " + names[2] + " 26.5 -60 26.5 0 0");
  await Bun.sleep(500);
  const builder = new PlayerClient(base + "/mcp/player", tokens[2]!);
  await run("setblock 26 -59 27 oak_log");
  await builder.connect();
  try {
    const requester = new PlayerClient(base + "/mcp/player", tokens[1]!);
    // An initial personal read subscribes this character to nearby events.
    const ready = await builder.observe(new AbortController().signal);
    assert.equal(ready.view.crosshair?.block, "minecraft:oak_log");
    await requester.connect();
    try {
      // Face away from the scout's tree so only the scout sees it.
      assert.equal(
        await requester.act({ tool: "look", args: { yaw: 90, pitch: 0 } }),
        "completed"
      );
      const ask = new EmbodiedAgentController(requester, {
        choose: async () => ({ choice: "request_oak", confidence: 1 }),
      });
      assert.equal(
        (
          await ask.run({
            objective: "explore",
            cooperate: true,
            max_actions: 1,
          })
        ).actions,
        1
      );
      const reply = new EmbodiedAgentController(builder, {
        choose: async () => ({ choice: "report_oak", confidence: 1 }),
      });
      assert.equal(
        (
          await reply.run({
            objective: "explore",
            cooperate: true,
            max_actions: 1,
          })
        ).actions,
        1
      );
      const recent = await requester.observe(new AbortController().signal);
      assert(
        recent.view.events.some(
          (e) => e.kind === "chat" && e.message === "I see oak near me."
        )
      );
      assert.equal(
        await requester.act({ tool: "look", args: { yaw: -90, pitch: 0 } }),
        "completed"
      );
      console.log(
        "First-person scouts exchanged an oak request and a witnessed sighting."
      );
    } finally {
      await requester.close();
    }
    // Drops can land outside pickup range. Prove collection independently,
    // then restore the centered starting pose required by the shelter plan.
    const gather = new EmbodiedAgentController(builder, {
      choose: async (_, offers) => ({
        choice:
          ["gather", "advance", "inspect", "listen"].find((k) => k in offers) ??
          "request_plan",
        confidence: 1,
      }),
    });
    const gathered = await gather.run({
      objective: "gather",
      allow_mining: true,
      max_model_calls: 7,
    });
    console.log("First-person gathering", gathered);
    assert.equal(gathered.state, "completed");
    await run("testforblock 26 -59 27 air");
    await run("tp " + names[2] + " 26.5 -60 26.5 0 0");
    await run("give " + names[2] + " oak_log 1");
    const demo = new EmbodiedAgentController(builder, {
      choose: async (state, offers) => {
        assert.doesNotMatch(
          JSON.stringify(state),
          /"(?:agent_id|position|entity_id|generation|fingerprint|camera|rotation)"\s*:/
        );
        const choice =
          ["craft_oak_planks", "prepare_shelter", "shelter", "listen"].find(
            (k) => k in offers
          ) ?? "request_plan";
        return { choice, confidence: 1 };
      },
    });
    const outcome = await demo.run({
      objective: "shelter",
      allow_building: true,
      max_model_calls: 7,
      duration_ms: 90000,
    });
    console.log("First-person shelter", outcome);
    assert.equal(outcome.state, "completed");
    assert.equal(outcome.blocks_placed, 8);
    for (const [x, z, height] of [
      [26, 27, 2],
      [25, 26, 2],
      [26, 25, 3],
      [26, 26, 3],
    ] as const) {
      for (let y = 0; y < height; y++) {
        const expected = z === 26 && x === 26 && y < 2 ? "air" : "oak_planks";
        await run(`testforblock ${x} ${-60 + y} ${z} ${expected}`);
      }
    }
    await run("testforblock 27 -60 26 air");
    console.log("Verified three walls, roof, headroom and entrance.");
  } finally {
    await builder.close();
    await run("setblock 26 -59 27 air").catch(() => {});
    await run("fill 25 -60 25 26 -58 27 air replace oak_planks").catch(
      () => {}
    );
  }

  await pip.connect();
  await friend.connect();
  assert.equal(
    (await pip.callTool("jobs", { action: "capabilities" })).isError,
    true
  );
  assert.equal(
    (await pip.callTool("observe", { agent: names[1] })).isError,
    true
  );
  const self = await call(pip, "status");
  assert.equal(self["name"], names[0]);
  assert.equal((await call(friend, "status"))["name"], names[1]);
  const canSeeFriend = async () => {
    const result = await call<{ visible: { name?: string }[] }>(
      pip,
      "observe",
      { image: false }
    );
    return result.visible.some((e) => e.name === names[1]);
  };
  assert.equal(await canSeeFriend(), false);
  await call(pip, "look", { yaw: -90 });
  assert.equal(await canSeeFriend(), true);
  const aim = async () =>
    (
      await call<{
        crosshair_entity: null | { in_reach: boolean; type: string };
      }>(pip, "observe", { image: false })
    ).crosshair_entity;
  assert.equal((await aim())?.in_reach, false);
  assert.match((await pip.callTool("attack")).text, /NO_TARGET/);
  await run("effect " + names[1] + " invisibility 30 1 true");
  assert.equal(await canSeeFriend(), false);
  assert.equal(await aim(), null);
  await run("effect " + names[1] + " clear");
  assert.equal(await canSeeFriend(), true);
  await run("fill 22 -60 18 22 -57 22 stone");
  assert.equal(await canSeeFriend(), false);
  assert.equal(await aim(), null);
  await call(pip, "observe", { image: true });
  await run("fill 22 -60 18 22 -57 22 air");
  assert.equal(await canSeeFriend(), true);
  await call(pip, "look", { yaw: 90 });
  console.log("Field of view, invisibility and opaque wall occlusion passed.");
  const cursor = (await inspect()).cursor;
  const waiting = call<{
    events: { id: number; message: string }[];
    cursor: number;
    observation: {
      cursor: number;
      events: { id: number; message?: string }[];
      inventory: unknown;
    };
    observation_after_ms: number;
  }>(pip, "wait", {
    duration_ms: 4000,
    after: cursor,
    observe_after: true,
  });
  await Bun.sleep(350);
  await call(friend, "chat", { message: "Hello Pip!" });
  const wake = await waiting;
  assert.equal(wake.events[0]?.message, "Hello Pip!");
  assert(wake.observation.inventory);
  assert(wake.observation_after_ms > 0);
  assert.equal(wake.cursor, wake.observation.cursor);
  assert.deepEqual(
    wake.events,
    wake.observation.events.filter((e) => e.id > cursor)
  );
  console.log(
    "Bound identities, first-person image and nearby chat wake passed."
  );
  const receipt = { recipe: "oak_planks", request_id: randomUUID() };
  await call(pip, "craft", receipt);
  await call(pip, "craft", receipt);
  assert.equal(
    (await slots()).find((s) => s.type === "minecraft:oak_planks")?.count,
    4
  );
  assert.match(
    (await pip.callTool("craft", { recipe: "torch" })).text,
    /MISSING_INGREDIENTS/
  );
  await call(pip, "craft", { recipe: "stick" });
  const planks = (await slots()).find(
    (s) => s.type === "minecraft:oak_planks"
  )!;
  assert.equal(planks.count, 2);
  assert.equal(
    (await slots()).find((s) => s.type === "minecraft:stick")?.count,
    4
  );
  await call(pip, "act", {
    steps: [
      { action: "equip", slot: planks.slot },
      { action: "look", pitch: 46 },
    ],
  });
  const ground = await inspect();
  assert.equal(ground.crosshair?.face, "Up");
  await call(pip, "place");
  assert.equal((await inspect()).crosshair?.block, "minecraft:oak_planks");
  const heard = await call<{ events: { kind: string }[] }>(friend, "observe", {
    image: false,
  });
  assert(
    heard.events.some((e) => e.kind === "block_place"),
    JSON.stringify(heard.events)
  );
  await call(pip, "mine");
  assert.equal((await inspect()).crosshair?.block, ground.crosshair?.block);
  console.log(
    "Crafting, retry, material checks, sequenced aiming, placement and mining passed."
  );
  // Only the two temporary simulated characters participate in this fixture.
  await call(pip, "look", { yaw: -90, pitch: -46 });
  await run("tp " + names[1] + " 22.0 -60 20.0");
  assert.equal((await aim())?.in_reach, true);
  assert.match(
    (await pip.callTool("attack", { if_mob: "husk" })).text,
    /NO_TARGET/
  );
  assert.equal((await call(friend, "status"))["health"], 20);
  const beforeHit = await call<{ cursor: number }>(friend, "observe", {
    image: false,
  });
  const damage = call<{
    events: PlayerEvent[];
  }>(friend, "wait", { after: beforeHit.cursor, duration_ms: 4000 });
  await Bun.sleep(300);
  await call(pip, "attack");
  const hurt = (await damage).events.find((e) => e.kind === "damage");
  assert(hurt && hurt.amount > 0, JSON.stringify(hurt));
  // A prompt receipt may catch the short-lived, relative knockback cue.
  const { push_yaw, ...damageFields } = hurt;
  if (push_yaw !== undefined) {
    assert(Number.isInteger(push_yaw / 45) && Math.abs(push_yaw) <= 180);
  }
  assert.deepEqual(Object.keys(damageFields).sort(), [
    "amount",
    "cause",
    "id",
    "kind",
  ]);
  console.log("Crosshair attack and private damage event passed.");
  assert.match((await pip.callTool("block")).text, /SHIELD_REQUIRED/);
  await run("give " + names[0] + " shield");
  const equipItem = async (type: string) => {
    const item = (await slots()).find((s) => s.type === "minecraft:" + type);
    assert(item, type);
    await call(pip, "equip", { slot: item.slot });
  };
  await equipItem("shield");
  assert.equal((await call(pip, "inventory"))["shield_equipped"], true);
  await run("tp " + names[1] + " 22.0 -60 20.0");
  await call(friend, "look", { yaw: 90, pitch: 12 });
  const received = async () =>
    (
      await call<{ events: { kind: string }[] }>(pip, "observe", {
        image: false,
      })
    ).events.filter((e) => e.kind === "damage").length;
  const baseline = await received();
  const hold = call(pip, "block", { duration_ms: 2200 });
  await Bun.sleep(750);
  await call(friend, "attack");
  await hold;
  assert.equal(
    await received(),
    baseline,
    "Unexpected damage during a shield hold"
  );
  await run("tp " + names[1] + " 22.0 -60 20.0");
  await call(friend, "attack");
  await Bun.sleep(250);
  assert.equal(
    await received(),
    baseline + 1,
    "Expected damage after lowering the shield"
  );
  console.log(
    "Shield prevented damage during the hold and lowered on completion."
  );
  assert.match((await pip.callTool("shoot")).text, /BOW_REQUIRED/);
  await run("give " + names[0] + " bow");
  await equipItem("bow");
  assert.match((await pip.callTool("shoot")).text, /NO_AMMUNITION/);
  await run("give " + names[0] + " arrow 5");
  const arrows = async () =>
    (await slots()).find((s) => s.type === "minecraft:arrow")?.count;
  await call(pip, "look", { yaw: 90, pitch: 10 });
  const pending = pip.callTool("shoot");
  await Bun.sleep(450);
  await call(pip, "stop");
  assert((await pending).isError);
  assert.equal(await arrows(), 5);
  const shot = { request_id: randomUUID() };
  await call(pip, "shoot", shot);
  await call(pip, "shoot", shot);
  assert.equal(await arrows(), 4);
  console.log("Shield hold, shot cancellation, release and retry passed.");
  await call(pip, "move", { forward: 1, gait: "sneak", duration_ms: 200 });
  await run("gamemode creative " + names[0]);
  assert.match(
    (await pip.callTool("move", { forward: 1 })).text,
    /PLAYER_MODE_UNAVAILABLE/
  );
  await run("gamemode survival " + names[0]);
  await pip.close();
  const reconnect = new McpTestClient(
    base,
    tokens[0]!,
    undefined,
    "/mcp/player"
  );
  await reconnect.connect();
  await call(reconnect, "move", {
    forward: 1,
    gait: "sprint",
    duration_ms: 250,
  });
  assert.equal((await call(reconnect, "status"))["name"], names[0]);
  await run("kill " + names[0]);
  await Bun.sleep(1500);
  assert.equal((await call(reconnect, "status"))["lifecycle"], "dead");
  await call(reconnect, "respawn");
  assert.equal((await call(reconnect, "status"))["lifecycle"], "alive");
  await reconnect.close();
  const sdk = new MinecraftClient({
    url: base + "/mcp/player",
    token: tokens[0]!,
  });
  await sdk.connect();
  try {
    assert(
      !(await sdk.sdk.callTool({ name: "look", arguments: { yaw: 10 } }))
        .isError
    );
  } finally {
    await sdk.close();
  }
  await pip.connect();
  await call(pip, "look", { yaw: -10 });
  await pip.close();
  console.log(
    "Movement, survival-only controls, respawn, SDK release and reconnect passed."
  );
  const preempt = process.argv.includes("--preemption");
  if (preempt || process.argv.includes("--defense"))
    await verifySelfDefense(preempt);
} finally {
  for (const client of [pip, friend]) await client.close();
  for (const name of names)
    await admin
      .callTool("agent", { action: "remove", agent: name })
      .catch(() => {});
  await admin
    .callTool("execute_command", { command: "tickingarea remove " + area })
    .catch(() => {});
  await admin.close();
  await configure({});
}
