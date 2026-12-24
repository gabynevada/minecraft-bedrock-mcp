/**
 * Runs the same goals through each bridge on a real server. Follow, farm and retreat need no decision
 * service. Protect and hunt ask a fake one that this script runs.
 *
 *     blood build -o bridge   # not needed: this builds a bridge that asks the fake service
 *     bun parity/goals-real.ts build /tmp/goals-bridge
 *     export MCP_AGENT_MODE=manual MCP_AGENT_SPAWN='{"x":24.5,"y":-60,"z":20.5}'
 *     export MCP_AGENT_CREDENTIALS='{"team":{"token":"real-team","max_agents":2}}'
 *     export TYPESAFE_API_KEY=parity-key PARITY_JEV_URL=http://127.0.0.1:28561/
 *     parity/real.sh parity/goals-real.ts ts=parity/goals-real-ts.ts blood=/tmp/goals-bridge
 *
 * The first bridge records what came of each goal and every later one must match it. In the game a
 * fight never goes twice the same way, so only its outcome is compared: how it ended, which phases and
 * behaviors it had, and what was hurt or killed. goals.ts compares every detail.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../../src/agent/protocol.js";
import type { GoalStatus } from "../../../src/controller/goals.js";
import { readToolEnvelope } from "../../../tests/helpers/mcp-result.js";
import { choose, type Service } from "./goal-scenes.js";
import { withExecutable } from "./harness.js";
import { FakeJev, http, type Question, reply } from "./jev-service.js";
import type { JsonObject } from "./two-bridges.js";

if (process.argv[2] === "build") {
  await withExecutable(
    "bridge.parity.goals.main",
    ["goals"],
    async (built) => copyFileSync(built, process.argv[3]!),
    true
  );
  process.exit(0);
}

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const jev = await FakeJev.start(
  undefined,
  Number(new URL(process.env["PARITY_JEV_URL"]!).port)
);
let service: Service | undefined;
let asked = 0;
jev.answer = async ({ body, headers }) => {
  assert.equal(headers["authorization"], "Bearer parity-key");
  const { state, questions } = JSON.parse(body) as {
    state: JsonObject;
    questions: Record<string, Question>;
  };
  if (!service) return http(500, "nobody should ask");
  return reply(service({ n: ++asked, state, questions }), questions);
};

type Args = Record<string, unknown>;
const connect = async (path: string, secret: string) => {
  const client = new MinecraftClient({
    url: url.replace(/\/mcp$/, path),
    token: secret,
  });
  await client.connect();
  return client;
};
const admin = await connect("/mcp", token);
const team = await connect("/mcp/agent", "real-team");

async function raw(client: MinecraftClient, tool: string, args: Args) {
  const got = await client.sdk.callTool({ name: tool, arguments: args });
  if (!got.structuredContent) return { success: false, message: "INVALID" };
  return readToolEnvelope(got, (uri) => client.sdk.readResource({ uri }), tool);
}
async function call<T>(client: MinecraftClient, tool: string, args: Args) {
  const got = await raw(client, tool, args);
  assert(got.success, `${tool} ${JSON.stringify(args)}: ${got.message}`);
  return got.data as T;
}
const command = async (text: string) =>
  void (await raw(admin, "execute_command", { command: text }));
const act = (client: MinecraftClient, agent: string, args: Args) =>
  call<AgentSnapshot>(client, "agent", { agent, ...args });
const look = (agent: string) => act(admin, agent, { action: "status" });
const goal = (client: MinecraftClient, args: Args) =>
  call<GoalStatus>(client, "agent_goal", args);
const start = (client: MinecraftClient, agent: string, args: Args) =>
  goal(client, {
    action: "start",
    agent,
    request_id: crypto.randomUUID(),
    ...args,
  });
const about = (
  client: MinecraftClient,
  action: string,
  { goal_id }: GoalStatus
) => goal(client, { action, goal_id });
async function ended(client: MinecraftClient, s: GoalStatus) {
  for (let i = 0; i < 5; i++) {
    const now = await about(client, "wait", s);
    if (!["running", "pausing", "cancelling"].includes(now.state)) return now;
  }
  throw new Error("a goal did not end");
}
/** Looks at a goal until something is true of it. */
async function until(
  client: MinecraftClient,
  s: GoalStatus,
  done: (s: GoalStatus) => boolean
) {
  let now = s;
  for (let i = 0; i < 150; i++) {
    now = await about(client, "status", s);
    if (done(now)) return now;
    assert.equal(now.state, "running", JSON.stringify(now).slice(0, 1500));
    await Bun.sleep(100);
  }
  throw new Error(`waited in vain: ${JSON.stringify(now).slice(0, 1500)}`);
}
/** How a goal ended, without what differs from fight to fight. */
const outcome = ({
  state,
  reason,
  goal: { type },
  decision,
  limits,
}: GoalStatus) => ({
  state,
  reason,
  type,
  decision,
  limits,
});

// ── The same place for every bridge ────────────────────────────────────────

const results: { name: string; result: unknown; ms: number }[] = [];
const problems: string[] = [];
async function check(label: string, work: () => Promise<unknown>) {
  const begun = performance.now();
  asked = 0;
  service = undefined;
  let result: unknown;
  try {
    result = await work();
  } catch (error) {
    result = "failed";
    problems.push(
      `${label}: ${String((error as Error).message).slice(0, 1500)}`
    );
    console.log(`FAILED ${problems.at(-1)}`);
  }
  results.push({
    name: label,
    result,
    ms: Math.round(performance.now() - begun),
  });
}

const names = ["Tim", "Gaby", "Bob"];
const clean = async () => {
  for (const { goal_id } of (
    await call<{ goals: GoalStatus[] }>(team, "agent_goal", { action: "list" })
  ).goals)
    await goal(team, { action: "cancel", goal_id });
  for (const agent of names)
    await raw(admin, "agent", { action: "remove", agent });
  await command("kill @e[type=husk]");
  await command("kill @e[type=item]");
};
await command("tickingarea remove_all");
await command("tickingarea add 16 -64 16 47 -40 47 parity");
await Bun.sleep(1500);
await clean();
await command("fill 16 -61 16 40 -61 40 grass_block");
await command("fill 16 -60 16 40 -55 40 air");
await command("gamerule doMobSpawning false");
await command("gamerule doTileDrops false");
await command("time set 6000");
await command("difficulty peaceful");

/** Puts everybody at their places, healthy and unarmed. */
async function places(z: { Tim?: number; Gaby?: number; Bob?: number }) {
  await raw(admin, "agent", { action: "release" });
  for (const [i, agent] of names.entries()) {
    const at = (z as Record<string, number | undefined>)[agent] ?? 38;
    const current = await look(agent);
    if (current.lifecycle === "dead")
      await act(admin, agent, { action: "respawn", wait_ms: 5000 });
    const x = at === 38 ? 18 + 4 * i : 24;
    await command(`clear ${agent}`);
    await command(`effect ${agent} instant_health 1 20 true`);
    await command(`tp ${agent} ${x}.5 -60 ${at}.5`);
    await act(admin, agent, {
      action: "turn",
      yaw: 0,
      pitch: 0,
      wait_ms: 3000,
    });
  }
  await raw(admin, "agent", { action: "release" });
  await Bun.sleep(300);
}

try {
  await act(team, "Tim", {
    action: "create",
    agent: undefined,
    name: "Tim",
  } as Args);
  for (const agent of ["Gaby", "Bob"])
    await act(admin, agent, {
      action: "create",
      agent: undefined,
      name: agent,
      spawn: { x: 24.5, y: -60, z: 36.5 },
    } as Args);
  for (const agent of names) await command(`gamemode survival ${agent}`);
  await raw(team, "agent", { action: "release" });
  const guide = (await look("Gaby")).entity_id!;
  const follow = { goal: { type: "follow", entity_id: guide, distance: 3 } };
  const far = async (agent: string, z: number) =>
    Math.abs((await look(agent)).position!.z - z);

  await check(
    "follows until near, and nobody else moves the player",
    async () => {
      await places({ Tim: 20, Gaby: 30 });
      const s = await start(team, "Tim", follow);
      const taken = await raw(admin, "agent", { action: "jump", agent: "Tim" });
      const second = await raw(team, "agent_goal", {
        action: "start",
        agent: "Tim",
        request_id: "second",
        ...follow,
      });
      const foreign = await raw(admin, "agent_goal", {
        action: "status",
        goal_id: s.goal_id,
      });
      const end = await ended(team, s);
      assert((await far("Tim", 30.5)) <= 3.2);
      const free = await raw(admin, "agent", {
        action: "jump",
        agent: "Tim",
        wait_ms: 3000,
      });
      return [
        outcome(end),
        end.model_calls,
        taken.message,
        second.message,
        foreign.message,
        free.success,
      ];
    }
  );
  await check("pauses, changes and goes on", async () => {
    await places({ Tim: 20, Gaby: 30 });
    const s = await start(team, "Tim", follow);
    await Bun.sleep(700);
    const paused = await about(team, "pause", s);
    const own = await raw(team, "agent", {
      action: "turn",
      agent: "Tim",
      yaw: 0,
      wait_ms: 3000,
    });
    await raw(team, "agent", { action: "release" });
    const updated = await goal(team, {
      action: "update",
      goal_id: s.goal_id,
      behavior: { threat_response: "retreat" },
    });
    assert.equal(updated.expires_at, s.expires_at);
    await about(team, "resume", s);
    const end = await ended(team, s);
    assert(end.actions >= paused.actions);
    return [outcome(paused), own.success, updated.behavior, outcome(end)];
  });
  await check("ends with its actions", async () => {
    await places({ Tim: 20, Gaby: 30 });
    const end = await ended(
      team,
      await start(team, "Tim", { ...follow, limits: { max_actions: 1 } })
    );
    return [outcome(end), end.actions];
  });
  await check("is cancelled and stands still", async () => {
    await places({ Tim: 20, Gaby: 30 });
    const s = await start(team, "Tim", follow);
    await Bun.sleep(500);
    const end = await about(team, "cancel", s);
    const before = (await look("Tim")).position!.z;
    await Bun.sleep(700);
    assert(Math.abs((await look("Tim")).position!.z - before) < 0.1);
    return outcome(end);
  });
  await check("stops at water", async () => {
    await places({ Tim: 20, Gaby: 30 });
    await command("fill 22 -61 23 27 -61 23 water");
    const end = await ended(team, await start(team, "Tim", follow));
    await command("fill 22 -61 23 27 -61 23 grass_block");
    assert((await look("Tim")).position!.z < 23);
    return outcome(end);
  });
  await check(
    "leaves young wheat, and harvests and replants the ripe one",
    async () => {
      await places({ Tim: 20 });
      const farm = {
        goal: { type: "farm", position: { x: 26, y: -60, z: 20 } },
        behavior: { allow_block_breaking: true },
      };
      const face = () =>
        act(admin, "Tim", {
          action: "turn",
          position: { x: 26.5, y: -59.8, z: 20.5 },
          wait_ms: 3000,
        });
      await command('setblock 26 -61 20 farmland ["moisturized_amount"=7]');
      await command('setblock 26 -60 20 wheat ["growth"=0]');
      await face();
      await raw(admin, "agent", { action: "release" });
      const young = await ended(team, await start(team, "Tim", farm));
      await command('setblock 26 -60 20 wheat ["growth"=7]');
      await command("replaceitem entity Tim slot.hotbar 0 wheat_seeds 8");
      await face();
      await raw(admin, "agent", { action: "release" });
      const ripe = await ended(team, await start(team, "Tim", farm));
      const { data } = await raw(admin, "block_query", {
        op: "get",
        x: 26,
        y: -60,
        z: 20,
      });
      const { block, states } = data as { block: string; states: unknown };
      await command("setblock 26 -60 20 air");
      await command("setblock 26 -61 20 grass_block");
      return [outcome(young), outcome(ripe), ripe.actions, block, states];
    }
  );
  await check("backs away from a husk", async () => {
    await places({ Tim: 22 });
    await command("difficulty easy");
    await command('summon husk "Threat" 24.5 -60 26.5');
    await command('effect @e[type=husk,name="Threat"] slowness 60 255 true');
    const end = await ended(
      team,
      await start(team, "Tim", {
        goal: { type: "retreat", entity_types: ["husk"], distance: 6 },
      })
    );
    const { position } = await look("Tim");
    assert(position!.z < 21, `at ${position!.z}`);
    await command("kill @e[type=husk]");
    await command("difficulty peaceful");
    return outcome(end);
  });

  const guard = {
    goal: {
      type: "protect",
      player: "Gaby",
      calm_check_ms: 0,
      max_chase_distance: 16,
    },
    limits: { duration_ms: 40_000, max_actions: 300 },
  };
  const arm = async (agent: string) => {
    await command(`replaceitem entity ${agent} slot.hotbar 0 diamond_sword 1`);
    await Bun.sleep(200);
  };
  await check("walks along with its ward", async () => {
    await places({ Tim: 20, Gaby: 22 });
    const s = await start(admin, "Tim", guard);
    const calm = await until(admin, s, ({ phase }) => phase === "watch");
    await command("tp Gaby 24.5 -60 31.5");
    await until(admin, s, ({ phase }) => phase === "escort");
    for (let i = 0; (await far("Tim", 31.5)) > 4.5; i++) {
      assert(i < 60, "the guardian does not follow");
      await Bun.sleep(200);
    }
    const end = await about(admin, "cancel", s);
    return [
      outcome(end),
      calm.model_calls,
      end.model_calls,
      end.protection!.player_name,
      end.protection!.coverage,
      asked,
    ];
  });
  await check("fights whoever hits its ward", async () => {
    await places({ Tim: 22, Gaby: 24, Bob: 26 });
    await arm("Tim");
    service = choose("attacker", "melee");
    const s = await start(admin, "Tim", guard);
    await until(admin, s, ({ protection }) => !!protection?.player_entity_id);
    await act(admin, "Bob", {
      action: "attack",
      entity_id: guide,
      wait_ms: 3000,
    });
    const won = await until(
      admin,
      s,
      ({ protection }) => (protection?.strikes ?? 0) > 0
    );
    const end = await about(admin, "cancel", s);
    const bob = await look("Bob");
    const { protection: p } = end;
    assert(p!.observed_damage > 0 && (bob.health ?? 0) < 20);
    assert(
      won.model_calls > 0 && end.input_tokens > 0 && asked === end.model_calls
    );
    return [
      outcome(end),
      p!.decision_source,
      p!.last_behavior?.action,
      p!.selected_item,
      p!.aggression!.every((e) => e.victim_id === guide),
    ];
  });
  await check("comes back after its death", async () => {
    await places({ Tim: 20, Gaby: 23 });
    const s = await start(admin, "Tim", {
      goal: { ...guard.goal, persistent: true },
      limits: { duration_ms: 60_000, max_actions: 500 },
    });
    await until(
      admin,
      s,
      ({ phase }) => phase === "watch" || phase === "escort"
    );
    await command("kill Tim");
    const back = await until(
      admin,
      s,
      ({ protection, phase }) =>
        protection!.guardian!.respawns > 0 && phase !== "recovering"
    );
    const end = await about(admin, "cancel", s);
    return [
      outcome(end),
      back.protection!.guardian!.respawns,
      back.protection!.guardian!.joins,
      back.generation === s.generation,
    ];
  });
  await check("hunts and kills", async () => {
    await places({ Tim: 20, Bob: 30 });
    await arm("Tim");
    service = choose("quarry", "melee");
    const s = await start(admin, "Tim", {
      goal: {
        type: "hunt",
        players: ["Bob"],
        head_start_ms: 500,
        respawn_grace_ms: 0,
        allow_retaliation: "none",
        announce: false,
        arena: { center: { x: 24, y: -60, z: 27 }, radius: 14 },
      },
      limits: { duration_ms: 40_000, max_actions: 100 },
    });
    const end = await ended(admin, s);
    const { hunt: h } = end;
    assert(h!.strikes! > 0 && h!.pursuits! > 0 && asked === end.model_calls);
    return [
      outcome(end),
      h!.kills,
      h!.killed,
      h!.quarry.map(({ name: who, state }) => [who, state]),
      (await look("Bob")).lifecycle,
    ];
  });
  await check("may not hunt the player of another", async () => {
    await places({ Tim: 20, Bob: 30 });
    service = choose("quarry");
    const end = await ended(
      team,
      await start(team, "Tim", {
        goal: { type: "hunt", players: ["Bob"], head_start_ms: 0 },
      })
    );
    return [outcome(end), asked];
  });
} finally {
  service = undefined;
  await clean();
  await command("tickingarea remove_all");
  for (const client of [admin, team]) await client.close();
  jev.stop();
}

// real.sh gives the runs that it compares a folder of their own.
const file = join(process.env["PARITY_DIR"] ?? tmpdir(), "blood-goals.json");
if (!existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} goals`);
  for (const { name: label, result, ms } of results)
    console.log(
      `  ${ms} ms ${label} -> ${JSON.stringify(result).slice(0, 300)}`
    );
  process.exit(problems.length ? 1 : 0);
}
const wanted = JSON.parse(readFileSync(file, "utf8")) as typeof results;
let wrong = 0;
for (const [i, got] of results.entries()) {
  // As the first one was read back from a file.
  const result = JSON.parse(JSON.stringify(got.result)) as unknown;
  const first = wanted[i]!;
  const same = JSON.stringify(result) === JSON.stringify(first.result);
  if (!same) {
    wrong++;
    console.log(
      `DIFFERENT ${got.name}\n  first: ${JSON.stringify(first.result)}\n  ${name}: ${JSON.stringify(result)}`
    );
  }
  console.log(`  ${got.ms} ms, first ${first.ms} ms: ${got.name}`);
}
console.log(`${name}: ${results.length - wrong} of ${results.length} match`);
process.exit(wrong || problems.length ? 1 : 0);
