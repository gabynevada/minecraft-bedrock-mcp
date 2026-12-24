/**
 * Lets each bridge play the same characters on a real server, with a fake decision service that this
 * script runs.
 *
 *     bun parity/goals-real.ts build /tmp/goals-bridge    # a bridge that asks the fake service
 *     export MCP_AGENT_MODE=manual MCP_AGENT_SPAWN='{"x":24.5,"y":-60,"z":20.5}'
 *     export TYPESAFE_API_KEY=parity-key PARITY_JEV_URL=http://127.0.0.1:28561/
 *     export JEV_MEMORY_DIR=$(mktemp -d)
 *     parity/real.sh parity/embodied-real.ts ts=parity/goals-real-ts.ts blood=/tmp/goals-bridge
 *
 * The first bridge records what came of each run and every later one must match it. In the game no two
 * runs see quite the same, so only their outcomes are compared: how they ended, what they achieved and
 * what the world looks like afterwards. embodied-service.ts compares every detail.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSnapshot } from "../../../src/agent/protocol.js";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import { usablePicture } from "../../../src/controller/embodied/vision.js";
import { readToolEnvelope } from "../../../tests/helpers/mcp-result.js";
import { FakeJev, http, type Question, reply } from "./jev-service.js";

type Args = Record<string, unknown>;
interface Status extends Args {
  agent_id: string;
  state: string;
  actions?: number;
  model_calls?: number;
  result?: Args & { state: string; reason: string; actions: number };
}

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const memories = process.env["JEV_MEMORY_DIR"]!;
assert(memories, "JEV_MEMORY_DIR must name a directory for this test");

// ── The service ────────────────────────────────────────────────────────────

const jev = await FakeJev.start(
  undefined,
  Number(new URL(process.env["PARITY_JEV_URL"]!).port)
);
/** What to choose, the first one that is offered, by the name of the character. */
let wants: Record<string, string[]> = {};
let late = 0;
let asked = 0;
let pictures = 0;
/** Every text of a value. */
function* texts(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (value && typeof value === "object")
    for (const v of Object.values(value)) yield* texts(v);
}
jev.answer = async ({ body, headers }) => {
  assert.equal(headers["authorization"], "Bearer parity-key");
  const parsed = JSON.parse(body) as {
    state: Args;
    questions: Record<string, Question>;
  };
  asked++;
  for (const text of texts(parsed)) {
    const at = text.indexOf("iVBOR");
    if (at < 0) continue;
    assert(usablePicture(text.slice(at)), "a picture that nobody can read");
    pictures++;
  }
  const state = (parsed.state["observation"] ?? parsed.state) as {
    observed: { view: { name: string } };
  };
  const offered = Object.keys(parsed.questions["action"]!.criteria);
  const want = wants[state.observed.view.name];
  if (!want) return http(500, "nobody should ask");
  if (late) await Bun.sleep(late);
  const action = want.find((w) => offered.includes(w)) ?? "listen";
  if (only)
    console.log(
      asked,
      action,
      offered.join(),
      JSON.stringify((state.observed.view as Args)["crosshair"])
    );
  return reply({ pick: { action } }, parsed.questions);
};

// ── Calls ──────────────────────────────────────────────────────────────────

const admin = new MinecraftClient({ url, token });
await admin.connect();
async function raw(tool: string, args: Args) {
  const got = await admin.sdk.callTool({ name: tool, arguments: args });
  if (!got.structuredContent) return { success: false, message: "INVALID" };
  return readToolEnvelope(got, (uri) => admin.sdk.readResource({ uri }), tool);
}
async function call<T>(tool: string, args: Args): Promise<T> {
  const got = await raw(tool, args);
  assert(got.success, `${tool} ${JSON.stringify(args)}: ${got.message}`);
  return got.data as T;
}
const command = async (text: string) =>
  void (await raw("execute_command", { command: text }));
const ids: Record<string, string> = {};
const embodied = (action: string, who: string, args: Args = {}) =>
  call<Status>("embodied_agent", { action, agent_id: ids[who], ...args });
const look = (agent: string) =>
  call<AgentSnapshot>("agent", { action: "status", agent });
const block = async (x: number, y: number, z: number) => {
  const { block: id, states } = await call<{ block: string; states: Args }>(
    "block_query",
    { op: "get", x, y, z }
  );
  return { id, states };
};

async function until(
  who: string,
  done: (s: Status) => boolean,
  what: string
): Promise<Status> {
  let now: Status | undefined;
  for (let i = 0; i < 900; i++) {
    now = await embodied("status", who);
    if (done(now)) return now;
    await Bun.sleep(50);
  }
  throw new Error(`waited in vain for ${what}: ${JSON.stringify(now)}`);
}
const ended = (who: string) => until(who, (s) => !!s.result, "an end");
/** How a run ended, without what differs from run to run. */
const outcome = ({ state, result }: Status) => ({
  state,
  reason: result!.reason,
  members: Object.keys(result!).sort(),
});

const results: { name: string; result: unknown; ms: number }[] = [];
const problems: string[] = [];
const only = process.env["ONLY"];
async function check(label: string, work: () => Promise<unknown>) {
  // The first one makes the character.
  if (only && results.length && !label.includes(only)) return;
  const begun = performance.now();
  [asked, pictures, late, wants] = [0, 0, 0, {}];
  let result: unknown;
  try {
    result = await work();
  } catch (error) {
    result = "failed";
    problems.push(
      `${label}: ${String((error as Error).message).slice(0, 1800)}`
    );
    console.log(`FAILED ${problems.at(-1)}`);
  }
  results.push({
    name: label,
    result,
    ms: Math.round(performance.now() - begun),
  });
}

// ── The same place for every bridge ────────────────────────────────────────

const NAMES = ["Pip", "Gaby"];
const clean = async () => {
  for (const agent of NAMES) await raw("agent", { action: "remove", agent });
  await command("kill @e[type=husk]");
  await command("kill @e[type=item]");
};
/** Puts somebody at a place, healthy, with empty hands and the eyes to the south. */
async function place(agent: string, z: number, pitch = 0, x = 24) {
  await command(`clear ${agent}`);
  await command(`effect ${agent} instant_health 1 20 true`);
  await command(`tp ${agent} ${x}.5 -60 ${z}.5`);
  await call("agent", {
    action: "turn",
    agent,
    yaw: 0,
    pitch,
    wait_ms: 3000,
  });
  await raw("agent", { action: "release" });
  await Bun.sleep(300);
}
const calm = { self_defense: false } as const;

await command("tickingarea remove_all");
await command("tickingarea add 16 -64 16 47 -40 47 parity");
await Bun.sleep(1500);
await clean();
await command("fill 16 -61 16 40 -61 40 grass_block");
await command("fill 16 -60 16 40 -55 40 air");
await command("gamerule doMobSpawning false");
await command("gamerule doTileDrops true");
await command("time set 6000");
await command("difficulty peaceful");

try {
  await check("makes a character that explores", async () => {
    wants = { Pip: ["scan_left"] };
    const s = await call<Status>("embodied_agent", {
      action: "create",
      name: "Pip",
      ...calm,
      objective: "explore",
      max_actions: 3,
    });
    ids["Pip"] = s.agent_id;
    const end = await ended("Pip");
    return [
      s.state,
      Object.keys(s).sort(),
      outcome(end),
      end.result!.actions,
      asked,
      end.result!["input_tokens"],
      readdirSync(memories).length > 0,
    ];
  });
  await check("sees through its eyes", async () => {
    await place("Pip", 20, 30);
    const { view, inventory } = (await embodied(
      "observe",
      "Pip"
    )) as unknown as { view: Args; inventory: unknown };
    const { blocks, crosshair, ...rest } = view as {
      blocks: { block: string }[];
      crosshair: unknown;
    } & Args;
    assert(blocks.length > 0);
    return [
      crosshair,
      [...new Set(blocks.map((b) => b.block))],
      { ...rest, cursor: 0, events: [], action: null },
      inventory,
    ];
  });
  await check("walks", async () => {
    await place("Pip", 20, 45);
    wants = { Pip: ["advance", "inspect"] };
    await embodied("start", "Pip", {
      ...calm,
      objective: "explore",
      max_actions: 5,
    });
    const end = await ended("Pip");
    const { z } = (await look("Pip")).position!;
    assert(z > 21.2 && z < 32, `it is at ${z}`);
    return outcome(end);
  });
  await check("gathers a log", async () => {
    await place("Pip", 20);
    await command("setblock 24 -59 22 oak_log");
    // It has to walk over to what falls down.
    wants = { Pip: ["gather", "face_oak", "advance"] };
    await embodied("start", "Pip", {
      ...calm,
      objective: "gather",
      allow_mining: true,
      duration_ms: 40_000,
    });
    const end = await ended("Pip");
    return [outcome(end), (await block(24, -59, 22)).id];
  });
  await check("crafts for an intent", async () => {
    await place("Pip", 20);
    await command("give Pip oak_log 1");
    wants = { Pip: ["craft_oak_planks", "finish_task"] };
    await embodied("start", "Pip", { ...calm, intent: "Craft planks" });
    const end = await ended("Pip");
    return [outcome(end), end.result!["milestones"]];
  });
  await check("opens a door that it asks about with a picture", async () => {
    await place("Pip", 20, 20);
    await command(
      'setblock 24 -60 22 wooden_door ["direction"=1,"upper_block_bit"=false]'
    );
    await command(
      'setblock 24 -59 22 wooden_door ["direction"=1,"upper_block_bit"=true]'
    );
    wants = { Pip: ["open_door", "aim_interaction", "finish_task"] };
    await embodied("start", "Pip", {
      intent: "Open the door",
      vision: "auto",
      permissions: { doors: true, combat: false },
      max_actions: 6,
    });
    const end = await ended("Pip");
    const { states } = await block(24, -60, 22);
    await command("fill 24 -60 22 24 -59 22 air");
    assert(pictures > 0, "it never sent a picture");
    assert.equal(end.result!["vision_requests"], pictures);
    return [outcome(end), end.result!["milestones"], states["open_bit"]];
  });
  await check("defends itself against a husk", async () => {
    await place("Pip", 20);
    await command("replaceitem entity Pip slot.hotbar 0 diamond_sword 1");
    await command("difficulty easy");
    await command('summon husk "Threat" 24.5 -60 23.5');
    wants = { Pip: ["listen"] };
    await embodied("start", "Pip", { duration_ms: 60_000 });
    let isWon = false;
    for (let i = 0; i < 400 && !isWon; i++) {
      await Bun.sleep(100);
      const { count } = await call<{ count: number }>("entities", {
        op: "count",
        entityType: "husk",
      });
      isWon = count === 0;
    }
    const end = await embodied("stop", "Pip");
    await command("kill @e[type=husk]");
    await command("difficulty peaceful");
    assert((end.result!["attack_attempts"] as number) > 0);
    // Whether it also asks something between two blows is luck, and shows in the report.
    return [end.state, end.result!.reason, isWon];
  });
  await check("pauses, goes on and stops", async () => {
    await place("Pip", 20, 45);
    wants = { Pip: ["advance", "inspect"] };
    late = 300;
    await embodied("start", "Pip", {
      ...calm,
      objective: "explore",
      max_actions: 500,
    });
    await until("Pip", (s) => (s.actions ?? 0) >= 2, "two actions");
    const paused = await embodied("pause", "Pip");
    const before = (await look("Pip")).position!.z;
    await Bun.sleep(1200);
    assert(Math.abs((await look("Pip")).position!.z - before) < 0.1);
    const taken = await raw("agent", { action: "jump", agent: "Pip" });
    const again = await embodied("resume", "Pip");
    await until(
      "Pip",
      (s) => (s.actions ?? 0) > paused.actions!,
      "another action"
    );
    const end = await embodied("stop", "Pip");
    const free = await raw("agent", {
      action: "jump",
      agent: "Pip",
      wait_ms: 3000,
    });
    await raw("agent", { action: "release" });
    return [
      paused.state,
      taken.message,
      again.state,
      outcome(end),
      free.success,
    ];
  });
  await check("follows somebody while another run goes on", async () => {
    const made = await call<AgentSnapshot>("agent", {
      action: "create",
      name: "Gaby",
      spawn: { x: 24.5, y: -60, z: 36.5 },
    });
    ids["Gaby"] = made.agent_id!;
    await command("gamemode survival Gaby");
    await place("Pip", 20);
    await place("Gaby", 29);
    wants = {
      Pip: ["follow_group", "search_players", "check_route"],
      Gaby: ["scan_left"],
    };
    await embodied("start", "Gaby", {
      ...calm,
      objective: "explore",
      max_actions: 200,
    });
    await embodied("start", "Pip", {
      mode: "role",
      intent: "Stay with Gaby",
      players: ["Gaby"],
      permissions: { combat: false },
      duration_ms: 60_000,
    });
    for (let i = 0; ; i++) {
      const [a, b] = [await look("Pip"), await look("Gaby")];
      const far = Math.hypot(
        a.position!.x - b.position!.x,
        a.position!.z - b.position!.z
      );
      if (far <= 4.5) break;
      assert(i < 300, `still ${far} blocks apart`);
      await Bun.sleep(100);
    }
    const list = await call<{ agents: Status[] }>("embodied_agent", {
      action: "list",
    });
    const [a, b] = await Promise.all([
      embodied("stop", "Pip"),
      embodied("stop", "Gaby"),
    ]);
    return [
      list.agents.map((s) => [s["name"], s.state]),
      outcome(a),
      outcome(b),
    ];
  });
  await check("dies and says so", async () => {
    await place("Gaby", 29);
    wants = { Gaby: ["scan_left"] };
    late = 200;
    await embodied("start", "Gaby", { ...calm, objective: "explore" });
    await until("Gaby", (s) => (s.actions ?? 0) >= 1, "an action");
    await command("kill Gaby");
    const end = await ended("Gaby");
    const again = await raw("embodied_agent", {
      action: "start",
      agent_id: ids["Gaby"],
      objective: "explore",
    });
    return [end.state, end.result!.reason, again.message];
  });
  await check("removes them and what they remember", async () => {
    const before = readdirSync(memories).length;
    const out = [
      await embodied("remove", "Gaby"),
      await embodied("remove", "Pip"),
    ];
    assert.equal(readdirSync(memories).length, before - 2);
    const gone = await raw("agent", { action: "status", agent: "Pip" });
    return [
      out.map((o) => [o["removed"], o["memory_removed"]]),
      gone.success,
      await call("embodied_agent", { action: "list" }),
    ];
  });
} finally {
  wants = {};
  await clean();
  await command("tickingarea remove_all");
  await admin.close();
  jev.stop();
}

// real.sh gives the runs that it compares a folder of their own.
const file = join(process.env["PARITY_DIR"] ?? tmpdir(), "blood-embodied.json");
if (!existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} checks`);
  for (const { name: label, result, ms } of results)
    console.log(
      `  ${ms} ms ${label} -> ${JSON.stringify(result).slice(0, 400)}`
    );
  process.exit(problems.length ? 1 : 0);
}
const wanted = JSON.parse(readFileSync(file, "utf8")) as typeof results;
let wrong = 0;
for (const [i, got] of results.entries()) {
  const first = wanted[i]!;
  const [a, b] = [first.result, got.result].map((r) => JSON.stringify(r));
  if (a !== b) {
    wrong++;
    console.log(`DIFFERENT ${got.name}\n  first: ${a}\n  ${name}: ${b}`);
  }
  console.log(`  ${got.ms} ms, first ${first.ms} ms: ${got.name}`);
}
console.log(`${name}: ${results.length - wrong} of ${results.length} match`);
process.exit(wrong || problems.length ? 1 : 0);
