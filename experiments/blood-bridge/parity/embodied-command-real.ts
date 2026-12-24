/**
 * Runs `bridge embodied` and src/controller/embodied/cli.ts through each bridge on a real server, with
 * a fake decision service that this script runs. The ID of the player exists only once the world has
 * made it, so the first bridge of a run makes it and the others start with its token, through a small
 * program of yours: see player-mode-real.ts.
 *
 *     bun parity/controller-real.ts build /tmp/controller
 *     MCP_AGENT_MODE=manual PARITY_CONTROLLER=/tmp/controller \
 *       parity/real.sh parity/embodied-command-real.ts \
 *       make=./bridge ts=/tmp/ts-players blood=/tmp/blood-players
 *
 * Every plan runs four times: once for each program and bridge. How it ended, the exit status, what the
 * player remembers and what became of the world must be equal. How many steps it took differs from run
 * to run.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSnapshot } from "../../../src/agent/protocol.js";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import { usablePicture } from "../../../src/controller/embodied/vision.js";
import { FakeJev, type Question, reply } from "./jev-service.js";
import { KEY, type Program, programs } from "./terminal.js";
import type { JsonObject } from "./two-bridges.js";

const [url, token, name] = process.argv.slice(2);
const driver = process.env["PARITY_CONTROLLER"];
const dir = process.env["PARITY_DIR"];
assert(url && token && name && driver && dir);
const playersFile = join(dir, "players.json");
const recordFile = join(dir, "embodied-command.json");
const SECRET = "real-Pip";

const admin = new MinecraftClient({ url, token });
await admin.connect();
interface Told {
  success: boolean;
  message?: string;
  data?: unknown;
}
const raw = async (tool: string, args: JsonObject) =>
  (await admin.sdk.callTool({ name: tool, arguments: args }))
    .structuredContent as unknown as Told;
const command = (text: string) => raw("execute_command", { command: text });

await command("tickingarea remove_all");
await command("tickingarea add 16 -64 16 47 -40 47 parity");
await Bun.sleep(1500);
if (!existsSync(playersFile)) {
  await raw("agent", { action: "remove", agent: "Pip" });
  const made = await raw("agent", {
    action: "create",
    name: "Pip",
    spawn: { x: 24.5, y: -60, z: 20.5 },
    wait_ms: 8000,
  });
  assert(made.success, made.message);
  const { agent_id } = made.data as AgentSnapshot;
  writeFileSync(
    playersFile,
    JSON.stringify({ [agent_id!]: { token: SECRET } })
  );
  await admin.close();
  console.log("made the player");
  process.exit(0);
}

// ── The service and the programs ───────────────────────────────────────────

const jev = await FakeJev.start();
/** What to choose, the first one that is offered. */
let wants: string[] = [];
let asked = 0;
let pictures = 0;
let stopAt = 0;
let stop: (() => void) | undefined;
jev.answer = async ({ body, headers }) => {
  assert.equal(headers["authorization"], `Bearer ${KEY}`);
  const parsed = JSON.parse(body) as { questions: Record<string, Question> };
  if (++asked === stopAt) stop!();
  const at = body.indexOf("iVBOR");
  if (at >= 0) {
    pictures++;
    assert(
      usablePicture(body.slice(at, body.indexOf('"', at))),
      "a picture that nobody can read"
    );
  }
  const offered = Object.keys(parsed.questions["action"]!.criteria);
  const action = wants.find((w) => offered.includes(w)) ?? "listen";
  return reply({ pick: { action } }, parsed.questions);
};

interface Ended {
  status: number | null;
  result: JsonObject;
  memory: JsonObject;
}
async function play(
  program: Program,
  memories: string,
  plan: JsonObject,
  signalAt = 0
): Promise<Ended> {
  [asked, pictures, stopAt] = [0, 0, signalAt];
  const child = Bun.spawn(
    [...programs(driver!, "embodied")[program], JSON.stringify(plan)],
    {
      env: {
        PATH: process.env["PATH"]!,
        HOME: process.env["HOME"]!,
        MCP_PLAYER_URL: url!.replace(/\/mcp$/, "/mcp/player"),
        MCP_PLAYER_TOKEN: SECRET,
        JEV_MEMORY_DIR: memories,
        TYPESAFE_API_KEY: KEY,
        PARITY_JEV_URL: `http://127.0.0.1:${jev.port}/v1/systemone`,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    }
  );
  stop = () => child.kill("SIGTERM");
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  assert(!`${out}${err}`.includes(SECRET), "the token got out");
  assert(out, `no result: ${err}`);
  const [file] = readdirSync(memories);
  return {
    status: child.exitCode,
    result: JSON.parse(out) as JsonObject,
    memory: file
      ? (JSON.parse(readFileSync(join(memories, file), "utf8")) as JsonObject)
      : {},
  };
}

const outcome = ({ status, result }: Ended) => [
  status,
  result["state"],
  result["reason"],
  result["milestones"] ?? null,
  Object.keys(result).sort(),
];

const results: Array<{ name: string; result: unknown }> = [];
let broken = 0;
async function check(
  label: string,
  work: (program: Program, memories: string) => Promise<unknown>
): Promise<void> {
  const told: unknown[] = [];
  for (const program of ["TypeScript", "Blood"] as const) {
    const begun = performance.now();
    const memories = mkdtempSync(join(tmpdir(), "embodied-real-"));
    try {
      told.push(await work(program, memories));
    } catch (error) {
      broken++;
      told.push(String((error as Error).message));
    } finally {
      rmSync(memories, { recursive: true, force: true });
    }
    console.log(
      `${label}, ${program}: ${JSON.stringify(told.at(-1)).slice(0, 220)}, ${Math.round(performance.now() - begun)} ms`
    );
  }
  if (JSON.stringify(told[0]) !== JSON.stringify(told[1])) {
    broken++;
    console.log(`MISMATCH ${label} between the programs`);
  }
  results.push({ name: label, result: told[0] });
}

// ── The world ──────────────────────────────────────────────────────────────

const look = async () =>
  (await raw("agent", { action: "status", agent: "Pip" }))
    .data as AgentSnapshot;
async function place(pitch = 0): Promise<void> {
  await command("kill @e[type=husk]");
  await command("kill @e[type=item]");
  await command("clear Pip");
  await command("effect Pip instant_health 1 20 true");
  await command("tp Pip 24.5 -60 20.5 0 0");
  const turned = await raw("agent", {
    action: "turn",
    agent: "Pip",
    yaw: 0,
    pitch,
    wait_ms: 3000,
  });
  assert(turned.success, turned.message);
  await raw("agent", { action: "release" });
  await Bun.sleep(300);
}
/** Whether anybody can have the player now. */
const isFree = async () => {
  const { success } = await raw("agent", {
    action: "jump",
    agent: "Pip",
    wait_ms: 3000,
  });
  await raw("agent", { action: "release" });
  return success;
};

await command("fill 16 -61 16 40 -61 40 grass_block");
await command("fill 16 -60 16 40 -55 40 air");
await command("gamerule doMobSpawning false");
await command("gamerule doTileDrops true");
await command("time set 6000");
await command("difficulty peaceful");
await command("gamemode survival Pip");
const calm = { self_defense: false } as const;

await check("walks and remembers", async (program, memories) => {
  await place(45);
  wants = ["advance", "inspect"];
  const plan = { ...calm, objective: "explore", max_actions: 5 };
  const first = await play(program, memories, plan);
  const { z } = (await look()).position!;
  assert(z > 21.2 && z < 32, `it is at ${z}`);
  const second = await play(program, memories, { ...plan, max_actions: 1 });
  const count = (e: Ended) => (e.memory["episodes"] as unknown[]).length;
  return [
    outcome(first),
    first.result["actions"],
    outcome(second),
    [count(first), count(second)],
    await isFree(),
  ];
});
await check("gathers a log", async (program, memories) => {
  await place();
  await command("setblock 24 -59 22 oak_log");
  wants = ["gather", "face_oak", "advance"];
  const end = await play(program, memories, {
    ...calm,
    objective: "gather",
    allow_mining: true,
    duration_ms: 40_000,
  });
  const gone = await command("testforblock 24 -59 22 air");
  return [outcome(end), gone.success, await isFree()];
});
await check("crafts for an intent", async (program, memories) => {
  await place();
  await command("give Pip oak_log 1");
  wants = ["craft_oak_planks", "finish_task"];
  const end = await play(program, memories, {
    ...calm,
    intent: "Craft planks",
  });
  return [outcome(end), await isFree()];
});
await check("opens a door with a picture", async (program, memories) => {
  await place(20);
  for (const [y, upper] of [
    [-60, false],
    [-59, true],
  ])
    await command(
      `setblock 24 ${y as number} 22 wooden_door ["direction"=1,"upper_block_bit"=${upper as boolean}]`
    );
  wants = ["open_door", "aim_interaction", "finish_task"];
  const end = await play(program, memories, {
    intent: "Open the door",
    vision: "auto",
    permissions: { doors: true, combat: false },
    max_actions: 6,
  });
  await command("fill 24 -60 22 24 -59 22 air");
  assert(pictures > 0, "it never sent a picture");
  assert.equal(end.result["vision_requests"], pictures);
  return [outcome(end), await isFree()];
});
await check("defends itself against a husk", async (program, memories) => {
  await place();
  await command("replaceitem entity Pip slot.hotbar 0 diamond_sword 1");
  await command("difficulty easy");
  await command('summon husk "Threat" 24.5 -60 23.5');
  wants = ["listen"];
  const end = await play(program, memories, { duration_ms: 15_000 });
  const left = await raw("entities", { op: "count", entityType: "husk" });
  await command("kill @e[type=husk]");
  await command("difficulty peaceful");
  assert((end.result["attack_attempts"] as number) > 0, "it never struck");
  // Which members its report has depends on the fight.
  return [
    ...outcome(end).slice(0, 3),
    (left.data as { count: number }).count,
    await isFree(),
  ];
});
await check("stops at a signal", async (program, memories) => {
  await place(45);
  wants = ["advance", "inspect"];
  const end = await play(
    program,
    memories,
    { ...calm, objective: "explore", max_actions: 500 },
    4
  );
  const before = (await look()).position!.z;
  await Bun.sleep(700);
  assert(Math.abs((await look()).position!.z - before) < 0.1, "it walks on");
  const episodes = end.memory["episodes"] as Array<{ result: string }>;
  return [
    outcome(end),
    episodes.some((e) => e.result === "unknown"),
    await isFree(),
  ];
});
await check("somebody else has the player", async (program, memories) => {
  await place();
  await raw("agent", { action: "jump", agent: "Pip", wait_ms: 3000 });
  wants = ["scan_left"];
  const end = await play(program, memories, {
    ...calm,
    objective: "explore",
    max_actions: 2,
  });
  await raw("agent", { action: "release" });
  return outcome(end);
});
await admin.close();
jev.stop();

if (existsSync(recordFile)) {
  const first = JSON.parse(readFileSync(recordFile, "utf8")) as typeof results;
  for (const [i, { name: label, result }] of results.entries())
    if (JSON.stringify(first[i]!.result) !== JSON.stringify(result)) {
      broken++;
      console.log(`MISMATCH ${label} between the bridges`);
    }
} else writeFileSync(recordFile, JSON.stringify(results));
console.log(
  `${name}: ${results.length} plans with both programs, ${broken} mismatches`
);
process.exit(broken ? 1 : 0);
