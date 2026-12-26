/**
 * How long large reads take on a real server, and how much they hold up everybody else: another
 * client's small calls, and players that fight for a goal. Compares limits, not bridges, so nothing
 * has to match. Start it like goals-real.ts, with every bridge twice so that drift of the server shows:
 *
 *     LOAD_PART=reads parity/real.sh parity/load-real.ts old=A new=B old2=A new2=B
 *     LOAD_PART=fights parity/real.sh parity/load-real.ts old=A new=B old2=A new2=B
 *
 * The decision service is a fake one that takes JEV_MS (300) to answer.
 */
import assert from "node:assert/strict";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";
import { readToolEnvelope } from "../../tests/helpers/mcp-result.js";
import { choose } from "./goal-scenes.js";
import { FakeJev, type Question, reply } from "./jev-service.js";
import type { JsonObject } from "./two-bridges.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name, "Run this through real.sh");
const part = process.env["LOAD_PART"] ?? "reads";
const rounds = Number(process.env["ROUNDS"] ?? 8);
/** Only these loads, separated by commas. */
const only = process.env["LOADS"]?.split(",");
const wanted = (what: string) => !only || only.includes(what);
const thinking = Number(process.env["JEV_MS"] ?? 300);

type Args = Record<string, unknown>;
const connect = async () => {
  const client = new MinecraftClient({ url, token });
  await client.connect();
  return client;
};
const [admin, reader, other] = await Promise.all([
  connect(),
  connect(),
  connect(),
]);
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

const at = (sorted: number[], share: number) =>
  Math.round(
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0
  );
function spread(times: number[]) {
  const sorted = times.toSorted((a, b) => a - b);
  return `${at(sorted, 0.5)} / ${at(sorted, 0.95)} / ${at(sorted, 1)} ms (${sorted.length})`;
}

// ── What keeps the game busy ───────────────────────────────────────────────

const box = (x: number, y: number, z: number, size: number) => ({
  min: { x, y, z },
  max: { x: x + size - 1, y: y + size - 1, z: z + size - 1 },
});
/** Stripes and layers, so that every slice holds several blocks. */
const scan = (i = 0) =>
  call(reader, "scan", {
    action: "inspect",
    bounds: box(64, -60 + i, 0, 32),
    render: { format: "text" },
  });
const loads: Record<string, () => Promise<unknown>> = {
  nothing: () => Bun.sleep(1000),
  "one scan": () => scan(),
  "four scans": () => Promise.all([0, 1, 2, 3].map(scan)),
  picture: () =>
    call(reader, "look", {
      x: 56,
      y: -50,
      z: 16,
      look_at_x: 80,
      look_at_y: -55,
      look_at_z: 16,
      quality: "high",
    }),
  survey: () =>
    call(reader, "scan", {
      action: "survey",
      bounds: { min: { x: 0, z: 0 }, max: { x: 63, z: 63 } },
      render: { format: "text" },
    }),
};

await command("tickingarea remove_all");
await command("tickingarea add 0 -64 0 63 -33 63 parity true");
await command("tickingarea add 64 -64 0 95 -20 63 stripes true");
await Bun.sleep(1500);
for (const rule of [
  "domobspawning false",
  "dodaylightcycle false",
  "randomtickspeed 0",
  "dotiledrops false",
])
  await command(`gamerule ${rule}`);
await command("time set 6000");
await command("difficulty peaceful");
for (let i = 0; i < 36; i++)
  await command(
    `fill 64 ${-60 + i} 0 95 ${-60 + i} 31 ${["stone", "andesite", "diorite", "cobblestone"][i % 4]}`
  );
for (let i = 0; i < 16; i++)
  await command(`fill ${65 + i * 2} -60 0 ${65 + i * 2} -25 31 glass`);

/** Repeats a load until `stop`, and says how long each took. */
function keepBusy(what: string) {
  const times: number[] = [];
  let going = true;
  const done = (async () => {
    while (going) {
      const begun = performance.now();
      await loads[what]!();
      times.push(performance.now() - begun);
    }
  })();
  return { times, stop: async () => ((going = false), await done) };
}

async function reads() {
  for (const what of Object.keys(loads).filter(wanted)) {
    await loads[what]!();
    const busy = keepBusy(what);
    const small: number[] = [];
    const end = performance.now() + (what === "nothing" ? 3000 : 9000);
    while (performance.now() < end) {
      const begun = performance.now();
      await call(other, "block_query", { op: "get", x: 1, y: -61, z: 1 });
      small.push(performance.now() - begun);
      // Not in step with the reads.
      await Bun.sleep(Math.random() * 60);
    }
    await busy.stop();
    console.log(
      `  ${what}: ${spread(busy.times)}; small calls ${spread(small)}`
    );
  }
}

// ── Fights ─────────────────────────────────────────────────────────────────

async function fights() {
  const jev = await FakeJev.start(
    undefined,
    Number(new URL(process.env["PARITY_JEV_URL"]!).port)
  );
  let asked = 0;
  const hunts = choose("quarry", "melee");
  jev.answer = async ({ body }) => {
    const { state, questions } = JSON.parse(body) as {
      state: JsonObject;
      questions: Record<string, Question>;
    };
    await Bun.sleep(thinking);
    return reply(hunts({ n: ++asked, state, questions }), questions);
  };
  const act = (agent: string, args: Args) =>
    call<AgentSnapshot>(admin, "agent", { agent, ...args });
  const names = ["Tim", "Bob"];
  const goal = (args: Args) => call<GoalStatus>(admin, "agent_goal", args);
  try {
    await command("fill 16 -61 16 40 -61 40 grass_block");
    await command("fill 16 -60 16 40 -55 40 air");
    for (const agent of names) {
      await raw(admin, "agent", { action: "remove", agent });
      await call(admin, "agent", {
        action: "create",
        name: agent,
        spawn: { x: 24.5, y: -60, z: 36.5 },
      });
      await command(`gamemode survival ${agent}`);
    }
    for (const what of Object.keys(loads).filter(wanted)) {
      const busy = keepBusy(what);
      const first: number[] = [];
      const kill: number[] = [];
      const ends: Record<string, number> = {};
      let strikes = 0;
      asked = 0;
      for (let i = 0; i < rounds; i++) {
        await raw(admin, "agent", { action: "release" });
        for (const [agent, z] of [
          ["Tim", 20],
          ["Bob", 28],
        ] as const) {
          const { lifecycle } = await act(agent, { action: "status" });
          if (lifecycle === "dead")
            await act(agent, { action: "respawn", wait_ms: 5000 });
          await command(`clear ${agent}`);
          await command(`effect ${agent} instant_health 1 20 true`);
          await command(`tp ${agent} 24.5 -60 ${z}.5`);
          await act(agent, {
            action: "turn",
            yaw: 0,
            pitch: 0,
            wait_ms: 3000,
          });
        }
        await command("replaceitem entity Tim slot.hotbar 0 diamond_sword 1");
        await raw(admin, "agent", { action: "release" });
        await Bun.sleep(300);
        const begun = performance.now();
        let s = await goal({
          action: "start",
          agent: "Tim",
          request_id: crypto.randomUUID(),
          goal: {
            type: "hunt",
            players: ["Bob"],
            head_start_ms: 0,
            respawn_grace_ms: 0,
            allow_retaliation: "none",
            announce: false,
            arena: { center: { x: 24, y: -60, z: 27 }, radius: 14 },
          },
          limits: { duration_ms: 40_000, max_actions: 100 },
        });
        let hit = 0;
        while (s.state === "running") {
          await Bun.sleep(20);
          s = await goal({ action: "status", goal_id: s.goal_id });
          if (!hit && s.hunt?.strikes) hit = performance.now() - begun;
        }
        const end = `${s.state} ${s.reason ?? ""} kills ${s.hunt?.kills ?? 0}`;
        ends[end] = (ends[end] ?? 0) + 1;
        strikes += s.hunt?.strikes ?? 0;
        if (hit) first.push(hit);
        if (s.hunt?.kills) kill.push(performance.now() - begun);
      }
      await busy.stop();
      console.log(
        `  ${what}: first hit ${spread(first)}, kill ${spread(kill)}, ${(strikes / rounds).toFixed(1)} strikes, ${(asked / rounds).toFixed(1)} decisions, ${JSON.stringify(ends)}; load ${spread(busy.times)}`
      );
    }
  } finally {
    for (const agent of names)
      await raw(admin, "agent", { action: "remove", agent });
    jev.stop();
  }
}

try {
  await (part === "fights" ? fights() : reads());
  const status = (await (
    await fetch("http://127.0.0.1:8059/api/status")
  ).json()) as {
    performance: { dispatch: { budget: number }; tickIntervalsMs: unknown };
  };
  console.log(
    `  budget ${status.performance.dispatch.budget}, ticks ${JSON.stringify(status.performance.tickIntervalsMs)}`
  );
} finally {
  await command("tickingarea remove_all");
  for (const client of [admin, reader, other]) await client.close();
}
process.exit(0);
