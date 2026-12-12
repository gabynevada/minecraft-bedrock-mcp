/** Disposable local-test-world only. Restarts its bridge with temporary player credentials. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import { McpTestClient } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
const base = "http://localhost:8060";
const adminToken = process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token";
const admin = new McpTestClient(base, adminToken);
const tokens = [randomUUID(), randomUUID()];
const [pip, friend] = tokens.map(
  (t) => new McpTestClient(base, t, "override", "/mcp/player")
) as [McpTestClient, McpTestClient];
const nonce = randomUUID().slice(0, 6);
const area = "play" + nonce;
const names = ["Pip" + nonce, "Buddy" + nonce];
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
      spawn: { x: 20.5 + i * 4, y: -60, z: 20.5 },
    });
    bindings[s.agent_id!] = { token: tokens[i]! };
  }
  await run("give " + names[0] + " oak_log 1");
  await call(admin, "agent", { action: "release" });
  await configure(bindings);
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
  const waiting = call<{ events: { message: string }[] }>(pip, "wait", {
    duration_ms: 4000,
    after: cursor,
  });
  await Bun.sleep(350);
  await call(friend, "chat", { message: "Hello Pip!" });
  assert.equal((await waiting).events[0]?.message, "Hello Pip!");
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
  const beforeHit = await call<{ cursor: number }>(friend, "observe", {
    image: false,
  });
  const damage = call<{
    events: { kind: string; amount: number; cause: string }[];
  }>(friend, "wait", { after: beforeHit.cursor, duration_ms: 4000 });
  await Bun.sleep(300);
  await call(pip, "attack");
  const hurt = (await damage).events.find((e) => e.kind === "damage");
  assert(hurt && hurt.amount > 0, JSON.stringify(hurt));
  assert.deepEqual(Object.keys(hurt).sort(), ["amount", "cause", "id", "kind"]);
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
