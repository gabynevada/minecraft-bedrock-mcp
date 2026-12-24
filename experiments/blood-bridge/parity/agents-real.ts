/**
 * Moves the same managed players through each bridge on a real server, as an administrator, as a
 * restricted caller and through several controllers. real.sh passes the settings on:
 *
 *     export MCP_AGENT_MODE=manual MCP_AGENT_SPAWN='{"x":24.5,"y":-60,"z":20.5}'
 *     export MCP_AGENT_CREDENTIALS='{"team":{"token":"real-team","max_agents":2},"other":{"token":"real-other"}}'
 *     parity/real.sh parity/agents-real.ts ts=../../dist/bedrock-mcp blood=./bridge
 *
 * The first bridge records its results and every later one must match them. Where a player ends up
 * differs a little from run to run, so places are rounded and the checks here say how close is enough.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import { decodePng } from "./harness.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const teamToken = "real-team";
const otherToken = "real-other";

type Args = Record<string, unknown>;
interface Envelope {
  success: boolean;
  message?: string;
  data?: Args;
}

const connect = async (path: string, secret: string, controllerId: string) => {
  const client = new MinecraftClient({
    url: url.replace(/\/mcp$/, path),
    token: secret,
    controllerId,
  });
  await client.connect();
  return client;
};
const admin = await connect("/mcp", token, "one");
const second = await connect("/mcp", token, "two");
const team = await connect("/mcp/agent", teamToken, "one");
const other = await connect("/mcp/agent", otherToken, "one");

/** Members whose values depend on the moment. Only their presence counts. */
const VARIES =
  /^(?:server_time|timestamp|started_at|completed_at|captured_at|elapsed_ms|durationMs|elapsed_ticks|tick|expires_tick|entity_id|agent_id|identity|generation|job_id|uniqueId|id|replans|failed_plans|remaining_distance|rose|waypoint|full_path|water_recovery|nativeSkin|blocks|crosshair|visible|movement|camera|distance|ticks|moves|position|initial_position|final_position|head_position|rotation|x|y|z|compass_bearing|minecraft_yaw|available_bytes|support_face|fresh_spawn|attempts|retries|swaps|expiresAt|uri|yaw|pitch|view)$/;

/** Leaves out what differs between two runs on the same bridge. */
function settle(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(settle);
  if (typeof value === "string")
    return (
      value
        .replace(/agent_[a-z0-9]+_[a-z0-9]+/g, "AGENT")
        .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "ID")
        .replace(/make-\d+/g, "make")
        // Its numbers follow the player's place and what lies around.
        .replace(/First-person view from [\s\S]*/, "VIEW")
    );
  if (typeof value !== "object" || !value) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      VARIES.test(key) && v !== null ? typeof v : settle(v),
    ])
  );
}

const results: { call: string; result: unknown; ms: number }[] = [];
/** Makes a call and records what came back. */
async function use(
  client: MinecraftClient,
  tool: string,
  args: Args,
  signal?: AbortSignal
): Promise<Envelope> {
  const started = performance.now();
  const got = await client.sdk
    .callTool({ name: tool, arguments: args }, signal ? { signal } : undefined)
    .catch((error: unknown) => ({
      structuredContent: undefined,
      content: [{ type: "text", text: signal ? "gone" : String(error) }],
    }));
  const pictures = (got.content as Array<{ type: string; data?: string }>)
    .filter(({ type }) => type === "image")
    .map(({ data }) => {
      const { width, height } = decodePng(Buffer.from(data!, "base64"));
      return `${width}x${height}`;
    });
  const who = { [token!]: "admin", [teamToken]: "team", [otherToken]: "other" };
  const { options } = client as unknown as { options: { token: string } };
  results.push({
    call: `${who[options.token]} ${client.controllerId} ${tool} ${JSON.stringify(args)}`,
    result: { pictures, answer: settle(got.structuredContent ?? got.content) },
    ms: Math.round(performance.now() - started),
  });
  return (got.structuredContent ?? { success: false }) as unknown as Envelope;
}
const act = (client: MinecraftClient, args: Args) => use(client, "agent", args);
const command = async (text: string) =>
  void (await admin.sdk.callTool({
    name: "execute_command",
    arguments: { command: text },
  }));

interface Place {
  x: number;
  y: number;
  z: number;
}
/** What did not go as it should on this bridge, whatever the other one did. */
const problems: string[] = [];
function expect(holds: boolean, got: Envelope, what: string): void {
  if (holds) return;
  const text = `UNEXPECTED ${results.at(-1)!.call.slice(0, 200)}: ${what}\n  ${JSON.stringify(got).slice(0, 700)}`;
  problems.push(text);
  console.log(text);
}
const near = (got: Envelope, x: number, z: number, most: number) => {
  const at = got.data?.["position"] as Place | undefined;
  const is = at && Math.hypot(at.x - x, at.z - z) <= most;
  expect(!!is, got, `not within ${most} of ${x}, ${z}`);
};
const good = (got: Envelope) => {
  expect(got.success, got, "should succeed");
  return got;
};
const bad = (got: Envelope, why: string) =>
  expect(!got.success && !!got.message?.includes(why), got, `not ${why}`);

// ── The same place for every bridge ────────────────────────────────────────

const names = ["Ann", "Bob", "Tim", "Tom", "Oda"];
const clean = async () => {
  for (const agent of [...names, "Annie"])
    await admin.sdk.callTool({
      name: "agent",
      arguments: { action: "remove", agent },
    });
};
await command("tickingarea remove_all");
await command("tickingarea add 16 -64 16 47 -40 47 parity");
await Bun.sleep(1500);
await clean();
await command("fill 16 -61 16 40 -61 40 grass_block");
await command("fill 16 -60 16 40 -55 40 air");
await command("fill 20 -60 30 28 -58 30 stone");
await command("gamerule doMobSpawning false");
// A dropped block flies off at random, so a player may or may not pick it up.
await command("gamerule doTileDrops false");
await command("kill @e[type=item]");
await command("time set 6000");

const checks = async () => {
  // ── An administrator ─────────────────────────────────────────────────────
  const spawn = { x: 24.5, y: -60, z: 20.5 };
  // The world remembers the requests of players who are gone.
  const make = `make-${Date.now()}`;
  near(
    good(
      await act(admin, {
        action: "create",
        name: "Ann",
        spawn,
        request_id: make,
      })
    ),
    24.5,
    20.5,
    1
  );
  good(
    await act(admin, {
      action: "create",
      name: "Ann",
      spawn,
      request_id: make,
    })
  );
  bad(await act(admin, { action: "create", name: "ann" }), "NAME_IN_USE");
  await command("give Ann stone 8");
  await command("give Ann diamond_pickaxe 1");
  await Bun.sleep(300);
  good(await act(admin, { action: "status", agent: "Ann" }));
  good(await act(admin, { action: "inventory", agent: "Ann" }));
  good(await act(admin, { action: "turn", agent: "Ann", yaw: 0, pitch: 10 }));
  good(await act(admin, { action: "jump", agent: "Ann", wait_ms: 3000 }));
  near(
    good(
      await act(admin, {
        action: "navigate",
        agent: "Ann",
        position: { x: 24.5, y: -60, z: 27.5 },
        wait_ms: 9000,
      })
    ),
    24.5,
    27.5,
    0.8
  );
  good(await act(admin, { action: "equip", agent: "Ann", slot: 1 }));
  good(
    await act(admin, {
      action: "mine",
      agent: "Ann",
      position: { x: 24, y: -59, z: 30 },
      wait_ms: 8000,
    })
  );
  good(
    await act(admin, {
      action: "place",
      agent: "Ann",
      slot: 0,
      position: { x: 24, y: -60, z: 30 },
      face: "Up",
      wait_ms: 3000,
    })
  );
  bad(
    await act(admin, { action: "attack", agent: "Ann", wait_ms: 3000 }),
    "NO_TARGET"
  );
  bad(
    await act(admin, {
      action: "equip",
      agent: "Ann",
      slot: 20,
      hotbar_slot: 3,
    }),
    "NO_ITEM"
  );
  good(
    await act(admin, {
      action: "batch",
      agent: "Ann",
      wait_ms: 9000,
      steps: [
        { action: "turn", yaw: 180 },
        { action: "move", forward: 1, duration_ms: 500 },
        { action: "rename", name: "Annie" },
        { action: "rename", name: "Ann" },
      ],
    })
  );
  // A retry is the same action, and another action under its name is refused.
  const turn = {
    action: "turn",
    agent: "Ann",
    yaw: 90,
    pitch: 0,
    request_id: "again",
  };
  good(await act(admin, turn));
  good(await act(admin, { request_id: "again", ...turn }));
  bad(await act(admin, { ...turn, yaw: 0 }), "REQUEST_ID_CONFLICT");
  // Queued actions, and a stop that ends them.
  good(
    await act(admin, {
      action: "move",
      agent: "Ann",
      forward: 0,
      duration_ms: 3000,
      wait_ms: 0,
    })
  );
  good(
    await act(admin, {
      action: "jump",
      agent: "Ann",
      wait_ms: 0,
      request_id: "late",
    })
  );
  good(await act(admin, { action: "stop", agent: "Ann" }));
  bad(
    await act(admin, { action: "status", agent: "Ann", action_id: "late" }),
    "STOPPED"
  );
  // Another controller sees the player but cannot move it before it is free.
  good(await act(second, { action: "status", agent: "Ann" }));
  bad(await act(second, { action: "jump", agent: "Ann" }), "CONTROL_IN_USE");
  good(await act(admin, { action: "release" }));
  good(await act(second, { action: "jump", agent: "Ann", wait_ms: 3000 }));
  bad(await act(admin, { action: "jump", agent: "Ann" }), "CONTROL_IN_USE");
  // Longer than the 15 seconds after which the game takes a player from a silent controller.
  await Bun.sleep(17_000);
  bad(await act(admin, { action: "jump", agent: "Ann" }), "CONTROL_IN_USE");
  // A client that hangs up takes its action with it.
  await use(
    second,
    "agent",
    {
      action: "move",
      agent: "Ann",
      forward: 0,
      duration_ms: 5000,
      wait_ms: 6000,
      request_id: "gone",
    },
    AbortSignal.timeout(700)
  );
  await Bun.sleep(400);
  bad(
    await act(second, { action: "status", agent: "Ann", action_id: "gone" }),
    "REQUEST_CANCELLED"
  );
  good(await act(second, { action: "release" }));

  // The other tools find the player by its new name too.
  good(await act(admin, { action: "rename", agent: "Ann", name: "Annie" }));
  for (const action of ["get_info", "get_location", "get_inventory"])
    good(await use(admin, "player", { action, agent: "Annie" }));
  bad(
    await use(admin, "player", { action: "get_info", agent: "Ann" }),
    "AGENT_NOT_FOUND"
  );
  good(await use(admin, "look", { agent: "Annie", quality: "low" }));
  good(await act(admin, { action: "rename", agent: "Annie", name: "Ann" }));
  good(
    await use(admin, "sequence", {
      steps: [
        {
          tool: "agent",
          arguments: { action: "turn", agent: "Ann", yaw: 0, pitch: 0 },
        },
        {
          tool: "agent",
          arguments: {
            action: "move",
            agent: "Ann",
            forward: 0,
            duration_ms: 1500,
          },
        },
        {
          tool: "player",
          arguments: { action: "get_location", agent: "Ann" },
        },
        { tool: "look", arguments: { agent: "Ann", quality: "low" } },
      ],
    })
  );
  // Out of the world and back, with what it had.
  good(await act(admin, { action: "leave", agent: "Ann" }));
  good(await act(admin, { action: "status", agent: "Ann" }));
  bad(
    await use(admin, "look", { agent: "Ann", quality: "low" }),
    "Error: Agent state"
  );
  good(await act(admin, { action: "join", agent: "Ann" }));
  good(await act(admin, { action: "inventory", agent: "Ann" }));

  // ── A restricted caller ──────────────────────────────────────────────────
  near(good(await act(team, { action: "create", name: "Tim" })), 24.5, 20.5, 1);
  await use(team, "agent", {
    action: "create",
    name: "Tom",
    spawn: { x: 0, y: 0, z: 0 },
  });
  good(await act(other, { action: "create", name: "Oda" }));
  const list = good(await act(team, { action: "list" }));
  const listed = (list.data!["agents"] as Args[]).map((a) => a["name"]);
  expect(listed.join() === "Tim", list, "should only list Tim");
  for (const agent of ["Ann", "Oda"]) {
    for (const action of ["status", "inventory", "jump", "stop"])
      bad(await act(team, { action, agent }), "AGENT_ACCESS_DENIED");
    bad(await use(team, "observe", { agent }), "AGENT_ACCESS_DENIED");
  }
  good(await act(team, { action: "create", name: "Tom" }));
  bad(await act(team, { action: "create", name: "Bob" }), "AGENT_QUOTA");
  good(await act(team, { action: "turn", agent: "Tim", yaw: 0, pitch: 15 }));
  for (const more of [
    { image: false },
    { quality: "glance" },
    { quality: "low" },
    { quality: "medium" },
  ])
    good(await use(team, "observe", { agent: "Tim", ...more }));
  bad(await act(admin, { action: "jump", agent: "Tim" }), "CONTROL_IN_USE");
  await use(team, "look", { agent: "Tim" });
  await use(team, "execute_command", { command: "say hi" });

  // ── Jobs ─────────────────────────────────────────────────────────────────
  await command("give Tim stone 16");
  await Bun.sleep(300);
  const about = good(await use(team, "jobs", { action: "capabilities" }));
  const generation = about.data!["generation"];
  const id = (label: string) => `${Date.now()}_parity-${label}-0000`;
  const cell = (x: number, z: number) => ({
    position: { x, y: -60, z },
    block: "stone",
  });
  const first = id("build");
  const built = good(
    await use(team, "jobs", {
      action: "blueprint",
      job_id: first,
      generation,
      agent: "Tim",
      wait_ms: 15_000,
      blocks: [cell(26, 23), cell(27, 23), cell(27, 24)],
    })
  );
  expect(built.data?.["state"] === "completed", built, "should be done");
  good(
    await use(team, "jobs", { action: "results", job_id: first, generation })
  );
  const steps = id("steps");
  good(
    await use(team, "jobs", {
      action: "create",
      job_id: steps,
      generation,
      kind: "agent",
      agent: "Tim",
    })
  );
  bad(await act(team, { action: "jump", agent: "Tim" }), "CONTROL_IN_USE");
  good(
    await use(team, "jobs", {
      action: "append",
      job_id: steps,
      generation,
      sequence: 0,
      operations: [
        { type: "agent", input: { action: "turn", yaw: 90 } },
        { type: "agent", input: { action: "jump" } },
        { type: "build", ...cell(26, 24) },
      ],
    })
  );
  good(await use(team, "jobs", { action: "seal", job_id: steps, generation }));
  for (let i = 0; i < 20; i++) {
    const { data } = (
      await team.sdk.callTool({
        name: "jobs",
        arguments: {
          action: "status",
          job_id: steps,
          generation,
          wait_ms: 1000,
        },
      })
    ).structuredContent as unknown as Envelope;
    if (data!["state"] !== "running" && data!["state"] !== "open") break;
  }
  good(
    await use(team, "jobs", { action: "results", job_id: steps, generation })
  );
  bad(
    await use(admin, "jobs", { action: "status", job_id: steps, generation }),
    "JOB_NOT_FOUND"
  );
  for (const [x, z] of [
    [26, 23],
    [27, 23],
    [27, 24],
    [26, 24],
  ])
    await use(admin, "block_query", { op: "get", x, y: -60, z });
  good(await act(team, { action: "jump", agent: "Tim", wait_ms: 3000 }));
};

try {
  await checks();
} finally {
  await clean();
  await command("fill 20 -60 16 28 -55 40 air");
  await command("tickingarea remove_all");
}
for (const client of [admin, second, team, other]) await client.close();

// real.sh gives the runs that it compares a folder of their own.
const file = join(process.env["PARITY_DIR"] ?? tmpdir(), "blood-agents.json");
if (!existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} results`);
  for (const { call, result, ms } of results)
    console.log(
      `  ${ms} ms ${call.slice(0, 90)} -> ${JSON.stringify(result).slice(0, 160)}`
    );
  process.exit(problems.length ? 1 : 0);
}
const wanted = JSON.parse(readFileSync(file, "utf8")) as typeof results;
let wrong = 0;
results.forEach((got, i) => {
  try {
    assert.deepEqual(got.result, wanted[i]!.result);
  } catch {
    wrong++;
    console.log(
      `DIFFERENT ${got.call.slice(0, 300)}\n  first: ${JSON.stringify(wanted[i]!.result)}\n  ${name}: ${JSON.stringify(got.result)}`
    );
  }
});
const total = (list: typeof results) =>
  list.reduce((sum, { ms }) => sum + ms, 0);
console.log(
  `${name}: ${results.length - wrong} of ${results.length} match, in ${total(results)} ms, the first bridge took ${total(wanted)} ms`
);
for (const [i, { call, ms }] of results.entries())
  if (Math.abs(ms - wanted[i]!.ms) > 400)
    console.log(`  ${ms} ms, first ${wanted[i]!.ms} ms: ${call.slice(0, 100)}`);
process.exit(wrong || problems.length ? 1 : 0);
