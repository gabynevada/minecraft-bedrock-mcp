/**
 * Runs `bridge controller` and src/controller/cli.ts through each bridge on a real server, with a fake
 * decision service that this script runs.
 *
 *     bun parity/controller-real.ts build /tmp/controller
 *     export MCP_AGENT_MODE=manual MCP_AGENT_SPAWN='{"x":24.5,"y":-60,"z":20.5}'
 *     export MCP_AGENT_CREDENTIALS='{"team":{"token":"real-team","max_agents":2}}'
 *     export PARITY_CONTROLLER=/tmp/controller
 *     parity/real.sh parity/controller-real.ts ts=../dist/bedrock-mcp blood=./bridge
 *
 * Every goal runs four times: once for each program and bridge. How it ended, the exit status and what
 * became of the world must be equal. How many steps it took differs from run to run.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import { choose, type Service } from "./goal-scenes.js";
import { withExecutable } from "./harness.js";
import { FakeJev, type Question, reply } from "./jev-service.js";
import type { JsonObject } from "./two-bridges.js";

if (process.argv[2] === "build") {
  await withExecutable(
    "bridge.parity.controller.main",
    ["controller"],
    async (built) => copyFileSync(built, process.argv[3]!),
    true
  );
  process.exit(0);
}

const [url, token, name] = process.argv.slice(2);
const driver = process.env["PARITY_CONTROLLER"];
const dir = process.env["PARITY_DIR"];
assert(url && token && name && driver && dir);
const jev = await FakeJev.start();
let service: Service = choose();
let asked = 0;
let onQuestion: ((n: number) => void) | undefined;
jev.answer = async ({ body, headers }) => {
  assert.equal(headers["authorization"], "Bearer parity-key");
  const { state, questions } = JSON.parse(body) as {
    state: JsonObject;
    questions: Record<string, Question>;
  };
  onQuestion?.(++asked);
  return reply(service({ n: asked, state, questions }), questions);
};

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
interface Told {
  success: boolean;
  message?: string;
  data?: unknown;
}
const raw = async (client: MinecraftClient, tool: string, args: JsonObject) =>
  (await client.sdk.callTool({ name: tool, arguments: args }))
    .structuredContent as unknown as Told;
const command = (text: string) =>
  raw(admin, "execute_command", { command: text });
const look = async (agent: string) =>
  (await raw(admin, "agent", { action: "status", agent }))
    .data as AgentSnapshot;

const programs = {
  TypeScript: [
    process.execPath,
    "--preload",
    resolve(import.meta.dir, "controller-fetch.ts"),
    resolve(import.meta.dir, "../../src/controller/cli.ts"),
  ],
  Blood: [driver, "controller"],
};
type Program = keyof typeof programs;

interface Ended {
  status: number | null;
  signal: string | null;
  result: JsonObject | null;
}
async function control(
  program: Program,
  who: string,
  goal: JsonObject,
  stopAt?: number
): Promise<Ended> {
  asked = 0;
  const child = Bun.spawn([...programs[program], who, JSON.stringify(goal)], {
    env: {
      PATH: process.env["PATH"]!,
      HOME: process.env["HOME"]!,
      MCP_CONTROLLER_URL: url!.replace(/\/mcp$/, "/mcp/agent"),
      MCP_AGENT_TOKEN: "real-team",
      TYPESAFE_API_KEY: "parity-key",
      PARITY_JEV_URL: `http://127.0.0.1:${jev.port}/v1/systemone`,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  onQuestion = (n) => void (n === stopAt && child.kill("SIGTERM"));
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  assert(!`${out}${program === "Blood" ? err : ""}`.includes("real-team"));
  // The reason why there is no result.
  if (!out)
    console.log(`  ${/(?:Error|controller): .*/.exec(err)?.[0] ?? err}`);
  return {
    status: child.exitCode,
    signal: child.signalCode as string | null,
    result: out ? (JSON.parse(out) as JsonObject) : null,
  };
}

const results: Array<{ name: string; result: unknown }> = [];
let broken = 0;
async function check(
  label: string,
  work: (program: Program) => Promise<unknown>
): Promise<void> {
  const told: unknown[] = [];
  for (const program of ["TypeScript", "Blood"] as const) {
    const begun = performance.now();
    try {
      told.push(await work(program));
    } catch (error) {
      broken++;
      told.push(String((error as Error).message));
    }
    console.log(
      `${label}, ${program}: ${JSON.stringify(told.at(-1))}, ${Math.round(performance.now() - begun)} ms`
    );
  }
  if (JSON.stringify(told[0]) !== JSON.stringify(told[1])) {
    broken++;
    console.log(`MISMATCH ${label} between the programs`);
  }
  results.push({ name: label, result: told[0] });
}
/** How a run ended, without how long it took. */
const outcome = ({ status, signal, result }: Ended) => [
  status,
  signal,
  result?.["state"],
  result?.["reason"],
];

const names = ["Tim", "Gaby"];
async function places(z: { Tim: number; Gaby: number }) {
  await command("kill @e[type=husk]");
  await command("kill @e[type=item]");
  for (const [i, agent] of names.entries()) {
    const at = (z as Record<string, number>)[agent]!;
    await command(`clear ${agent}`);
    await command(
      `tp ${agent} ${at === 38 ? 18 + 4 * i : 24}.5 -60 ${at}.5 0 0`
    );
    await raw(admin, "agent", {
      action: "turn",
      agent,
      yaw: 0,
      pitch: 0,
      wait_ms: 3000,
    });
  }
  await raw(admin, "agent", { action: "release" });
  await Bun.sleep(300);
}
/** Whether anybody can have the character now. */
const isFree = async () => {
  const { success } = await raw(admin, "agent", {
    action: "jump",
    agent: "Tim",
    wait_ms: 3000,
  });
  await raw(admin, "agent", { action: "release" });
  return success;
};

/** The place of the crop, and whether it has grown so far. */
const farm = { type: "farm", position: { x: 26, y: -60, z: 20 } };
async function field(growth: number) {
  await places({ Tim: 20, Gaby: 38 });
  await command('setblock 26 -61 20 farmland ["moisturized_amount"=7]');
  await command(`setblock 26 -60 20 wheat ["growth"=${growth}]`);
  await command("replaceitem entity Tim slot.hotbar 0 wheat_seeds 8");
  await raw(admin, "agent", {
    action: "turn",
    agent: "Tim",
    position: { x: 26.5, y: -59.8, z: 20.5 },
    wait_ms: 3000,
  });
  await raw(admin, "agent", { action: "release" });
}
const crop = async (growth: number) =>
  (await command(`testforblock 26 -60 20 wheat ["growth"=${growth}]`)).success;

await command("tickingarea remove_all");
await command("tickingarea add 16 -64 16 47 -40 47 parity");
await Bun.sleep(1500);
for (const agent of names)
  await raw(admin, "agent", { action: "remove", agent });
await command("fill 16 -61 16 40 -61 40 grass_block");
await command("fill 16 -60 16 40 -55 40 air");
await command("gamerule doMobSpawning false");
await command("gamerule doTileDrops false");
await command("time set 6000");
await command("difficulty normal");
try {
  await raw(team, "agent", { action: "create", name: "Tim", wait_ms: 8000 });
  await raw(team, "agent", { action: "release" });
  await raw(admin, "agent", {
    action: "create",
    name: "Gaby",
    spawn: { x: 24.5, y: -60, z: 36.5 },
    wait_ms: 8000,
  });
  for (const agent of names) await command(`gamemode survival ${agent}`);
  const guide = (await look("Gaby")).entity_id!;
  const follow = { type: "follow", entity_id: guide, distance: 3 };
  const z = async () => (await look("Tim")).position!.z;

  await check("follows until near", async (program) => {
    await places({ Tim: 20, Gaby: 30 });
    const end = await control(program, "Tim", follow);
    assert(Math.abs((await z()) - 30.5) <= 3.2, "it is still far");
    return [...outcome(end), await isFree()];
  });
  await check("stops at water", async (program) => {
    await places({ Tim: 20, Gaby: 30 });
    await command("fill 22 -61 23 27 -61 23 water");
    const end = await control(program, "Tim", follow);
    await command("fill 22 -61 23 27 -61 23 grass_block");
    assert((await z()) < 23, "it went into the water");
    return [...outcome(end), await isFree()];
  });
  await check("stops at a signal", async (program) => {
    await places({ Tim: 20, Gaby: 36 });
    const end = await control(program, "Tim", follow, 3);
    const before = await z();
    await Bun.sleep(700);
    assert(Math.abs((await z()) - before) < 0.1, "it still walks");
    assert(before < 34, "it went on to the end");
    return [...outcome(end), await isFree()];
  });
  await check("is told to plan", async (program) => {
    await places({ Tim: 20, Gaby: 30 });
    service = choose("", "request_plan");
    const end = await control(program, "Tim", follow);
    service = choose();
    return [...outcome(end), await isFree()];
  });
  await check("leaves young wheat", async (program) => {
    await field(0);
    const end = await control(program, "Tim", farm);
    return [...outcome(end), await crop(0), await isFree()];
  });
  await check("harvests and replants ripe wheat", async (program) => {
    await field(7);
    const end = await control(program, "Tim", farm);
    return [...outcome(end), await crop(0), await isFree()];
  });
  await check("backs away from a husk", async (program) => {
    await places({ Tim: 26, Gaby: 38 });
    // It stands still behind glass, so that only the character moves.
    await command("summon husk 24.5 -60 29.5");
    await command("effect @e[type=husk] slowness 100 255 true");
    await command("fill 23 -60 28 26 -58 28 glass");
    await Bun.sleep(300);
    const end = await control(program, "Tim", {
      type: "retreat",
      entity_types: ["husk"],
      distance: 6,
    });
    await command("fill 23 -60 28 26 -58 28 air");
    await command("kill @e[type=husk]");
    return [...outcome(end), await isFree()];
  });
  await check("somebody else has the character", async (program) => {
    await raw(admin, "agent", { action: "jump", agent: "Tim", wait_ms: 3000 });
    const end = await control(program, "Tim", follow);
    await raw(admin, "agent", { action: "release" });
    return outcome(end);
  });
  await check("nobody has this name", async (program) =>
    outcome(await control(program, "Nobody", follow))
  );
} finally {
  for (const agent of names)
    await raw(admin, "agent", { action: "remove", agent });
  await admin.close();
  await team.close();
  jev.stop();
}

const file = join(dir, "controller.json");
if (existsSync(file)) {
  const first = JSON.parse(readFileSync(file, "utf8")) as typeof results;
  for (const [i, { name: label, result }] of results.entries())
    if (JSON.stringify(first[i]!.result) !== JSON.stringify(result)) {
      broken++;
      console.log(`MISMATCH ${label} between the bridges`);
    }
} else writeFileSync(file, JSON.stringify(results));
console.log(
  `${name}: ${results.length} goals with both programs, ${broken} mismatches`
);
process.exit(broken ? 1 : 0);
