/**
 * Moves the same players through each bridge on a real server with their own tokens. The IDs of the
 * players exist only once the world has made them, so the first bridge of a run makes them and the
 * others start with their tokens, through a small program of yours:
 *
 *     for name in ts blood; do
 *       printf '#!/bin/bash\nMCP_PLAYER_CREDENTIALS="$(cat "$PARITY_DIR/players.json")" exec %s "$@"\n' \
 *         "$(realpath $([ $name = ts ] && echo ../dist/bedrock-mcp || echo ./bridge))" >/tmp/$name-players
 *       chmod +x /tmp/$name-players
 *     done
 *     MCP_AGENT_MODE=manual parity/real.sh parity/player-mode-real.ts \
 *       make=./bridge ts=/tmp/ts-players blood=/tmp/blood-players
 *
 * The first bridge with tokens records its results and the later ones must match them. No answer to
 * a player may hold where it is, an ID of anything, or the name of the world. An administrator works
 * on the same players in between.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import { difference } from "./delivery.js";
import { decodePng } from "./harness.js";
import { SECRETS } from "./player-world.js";

const [url, token, name] = process.argv.slice(2);
const dir = process.env["PARITY_DIR"];
assert(url && token && name && dir);
const playersFile = join(dir, "players.json");
const recordFile = join(dir, "player-mode.json");

type Args = Record<string, unknown>;
interface Told {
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
const admin = await connect("/mcp", token, "owner");
const ask = async (client: MinecraftClient, tool: string, args: Args) => {
  const reply = (await client.sdk.callTool({
    name: tool,
    arguments: args,
  })) as {
    structuredContent?: Told;
    content: Array<{ type: string; text?: string; data?: string }>;
  };
  const told = reply.structuredContent ?? {
    success: false,
    message: reply.content[0]!.text!.slice(0, 40),
  };
  return { told, images: reply.content.filter((c) => c.type === "image") };
};
const run = async (command: string, may = false) => {
  const { told } = await ask(admin, "execute_command", { command });
  assert(told.success || may, `${command}: ${told.message}`);
};

// Far from everything, so that these numbers appear nowhere else.
const X = 7320;
const Z = 5310;
const NAMES = ["Pipreal", "Quinreal"] as const;

if (!existsSync(playersFile)) {
  await run(
    `tickingarea add ${X - 8} -64 ${Z - 8} ${X + 16} -45 ${Z + 16} players true`
  );
  await Bun.sleep(2000);
  const tokens: Record<string, { token: string }> = {};
  for (const [i, agent] of NAMES.entries()) {
    const { told } = await ask(admin, "agent", {
      action: "create",
      name: agent,
      spawn: { x: X + 0.5 + i * 4, y: -60, z: Z + 0.5 },
      wait_ms: 8000,
    });
    assert(told.success, JSON.stringify(told));
    tokens[told.data!["agent_id"] as string] = { token: `real-${agent}` };
  }
  writeFileSync(playersFile, JSON.stringify(tokens));
  await admin.close();
  console.log("made two players");
  process.exit(0);
}

const ids = Object.keys(
  JSON.parse(readFileSync(playersFile, "utf8")) as Record<string, unknown>
);
const pip = await connect("/mcp/player", `real-${NAMES[0]}`, "pip");
const quin = await connect("/mcp/player", `real-${NAMES[1]}`, "quin");

// ── Searching ──────────────────────────────────────────────────────────────

const HIDDEN: Array<[string, RegExp]> = [
  // The simulated world has values of its own, but the names of members are the same.
  ...SECRETS.filter(
    ([what]) => what === "an internal member" || what === "a receipt"
  ),
  ["a coordinate", /(?<![\da-f])(?:73[12]\d|53[012]\d)(?![\da-f])/],
  ["the ID of a player", new RegExp(["agent_", ...ids].join("|"))],
  ["a random ID", /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab]/],
  ["a token", new RegExp(`${token}|real-`)],
];
let searched = 0;
function search(what: string, value: unknown): void {
  searched++;
  const text = JSON.stringify(value).replace(
    /"observation_after_ms\\*":\d+/g,
    ""
  );
  for (const [secret, pattern] of HIDDEN) {
    const found = pattern.exec(text);
    assert(
      !found,
      `${what} holds ${secret}: ${text.slice(Math.max(0, (found?.index ?? 0) - 60), (found?.index ?? 0) + 60)}`
    );
  }
}

// ── Steps ──────────────────────────────────────────────────────────────────

// The world remembers requests from bridge to bridge, so each bridge has its own.
const request_id = `planks-${name}`;
const results: Array<{ call: string; result: unknown }> = [];
/** What differs a little between two runs on one bridge. Only its type counts. */
const VARIES =
  /^(?:elapsed_ticks|observation_after_ms|id|cursor|moved|duration)$/;
const settle = (value: unknown, since: number): unknown =>
  Array.isArray(value)
    ? value.filter((v) => !isOld(v, since)).map((v) => settle(v, since))
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value).map(([key, v]) => [
            key,
            VARIES.test(key) && v !== null ? typeof v : settle(v, since),
          ])
        )
      : value;

/** Each player's last event before this bridge came, which the pack keeps in its inbox. */
const before = new Map<MinecraftClient, number>();
const isOld = (v: unknown, since: number) => {
  const event = v as { id?: unknown; kind?: unknown } | null;
  return typeof event?.id === "number" && !!event.kind && event.id <= since;
};

/** How much of a result must be equal: all of it, or only which members it has. */
type Care = "exact" | "shape";
const shapeOf = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.length
      ? "list"
      : "empty"
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            // These come and go with what is under the crosshair after a walk.
            .filter(([key]) => key !== "visible_floor_ahead")
            .map(([key, v]) => [
              key,
              typeof v === "object" ? "value" : typeof v,
            ])
        )
      : value;

async function use(
  who: MinecraftClient,
  tool: string,
  args: Args = {},
  care: Care = "exact",
  expect?: string
): Promise<Told> {
  const { told, images } = await ask(who, tool, args);
  const call =
    `${who === pip ? "Pip" : "Quin"} ${tool} ${JSON.stringify(args)}`.replace(
      request_id,
      "planks"
    );
  search(call, told);
  if (expect === undefined) assert(told.success, `${call}: ${told.message}`);
  else assert.equal(told.message, expect, call);
  results.push({
    call,
    result: {
      ...(care === "exact"
        ? (settle(told, before.get(who)!) as Args)
        : { success: told.success, data: shapeOf(told.data) }),
      images: images.map(({ data }) => {
        const { width, height, pixels } = decodePng(
          Buffer.from(data!, "base64")
        );
        return `${width}x${height} ${Bun.hash(pixels)}`;
      }),
    },
  });
  return told;
}

/** Everything as it was at the start. */
async function prepare(): Promise<void> {
  await run("gamerule domobspawning false");
  await run("gamerule dodaylightcycle false");
  await run("time set noon");
  await run("weather clear", true);
  await run(`fill ${X - 6} -60 ${Z - 6} ${X + 12} -50 ${Z + 12} air`, true);
  await run(
    `fill ${X - 6} -61 ${Z - 6} ${X + 12} -61 ${Z + 12} grass_block`,
    true
  );
  await run(`setblock ${X} -60 ${Z + 3} oak_log`);
  await run(`setblock ${X - 2} -60 ${Z + 2} stone`, true);
  for (const [i, agent] of NAMES.entries()) {
    await run(`clear ${agent}`, true);
    await run(`effect ${agent} clear`, true);
    await run(`tp ${agent} ${X + 0.5 + i * 4} -60 ${Z + 0.5} 0 0`);
  }
  await run("kill @e[type=item]", true);
  await Bun.sleep(1200);
}
await prepare();
for (const who of [pip, quin])
  before.set(
    who,
    (await ask(who, "observe", { image: false })).told.data!["cursor"] as number
  );

// Looking.
const lists = await Promise.all([pip, admin].map(({ sdk }) => sdk.listTools()));
results.push({ call: "tools", result: lists[0]!.tools });
assert(!lists[0]!.tools.some((t) => t.name === "agent"));
await use(pip, "status");
await use(pip, "inventory");
await use(pip, "look", { pitch: 30 });
await use(pip, "observe", { image: false });
await use(pip, "observe", { quality: "glance" });
await use(pip, "observe", { quality: "low" });
await use(quin, "status");
await use(quin, "observe", { image: false });

// Another player comes into view with a turn, and goes with another.
const sees = async () =>
  (
    (await use(pip, "observe", { image: false }, "shape")).data![
      "visible"
    ] as Args[]
  ).some((e) => e["name"] === NAMES[1]);
assert.equal(await sees(), false);
await use(pip, "look", { yaw: -90, pitch: -30, observe_after: true });
assert.equal(await sees(), true);
await use(pip, "attack", {}, "exact", "NO_TARGET");
await use(pip, "look", { yaw: 90 });

// Items, crafting and blocks. The same request twice is done once.
await run(`give ${NAMES[0]} oak_log 2`);
await Bun.sleep(300);
await use(pip, "craft", { recipe: "oak_planks", request_id });
await use(pip, "craft", { recipe: "oak_planks", request_id });
await use(pip, "inventory");
await use(pip, "craft", { recipe: "torch" }, "exact", "MISSING_INGREDIENTS");
const planks = (
  (await use(pip, "inventory")).data!["slots"] as Array<{
    slot: number;
    type: string;
  }>
).find((s) => s.type === "minecraft:oak_planks")!;
await use(pip, "equip", { slot: planks.slot });
await use(pip, "look", { pitch: 45, observe_after: true });
await use(pip, "place", {}, "shape");
await use(pip, "observe", { image: false });
await use(pip, "mine", {}, "shape");
await use(pip, "act", {
  steps: [
    { action: "look", yaw: 20 },
    { action: "look", yaw: -20 },
    { action: "jump" },
  ],
});
await use(pip, "block", { duration_ms: 100 }, "exact", "SHIELD_REQUIRED");

// Waiting: for nothing, for a chat and for a hit.
await use(pip, "wait", { duration_ms: 300 });
const { cursor } = (await use(pip, "observe", { image: false }, "shape"))
  .data as {
  cursor: number;
};
const chat = use(
  pip,
  "wait",
  { duration_ms: 6000, after: cursor, observe_after: true },
  "shape"
);
await Bun.sleep(500);
await use(quin, "chat", { message: 'Hello "Pip"! é' });
const heard = (await chat).data!;
assert.equal((heard["events"] as Args[])[0]!["message"], 'Hello "Pip"! é');
assert(heard["observation"], "the wait shows nothing");
const hurt = use(pip, "wait", { duration_ms: 6000 }, "shape");
await Bun.sleep(500);
await run(`damage ${NAMES[0]} 2 entity_attack`);
const felt = (await hurt).data!;
assert(
  (felt["events"] as Args[]).some((e) => e["kind"] === "damage"),
  JSON.stringify(felt)
);
await run(`effect ${NAMES[0]} instant_health 1 5 true`, true);

// Walking.
const walked = await use(
  pip,
  "move",
  { forward: -1, duration_ms: 600, observe_after: true },
  "shape"
);
const { moved } = walked.data!["action"] as { moved: number };
assert(moved > 1 && moved < 4, `walked ${moved} blocks`);

// An administrator cannot take a player away, and a player cannot either.
const { told: held } = await ask(admin, "agent", {
  action: "jump",
  agent: NAMES[0],
});
assert.match(held.message!, /CONTROL_IN_USE/);
await use(pip, "release");
const { told: taken } = await ask(admin, "agent", {
  action: "jump",
  agent: NAMES[0],
  wait_ms: 5000,
});
assert(taken.success, taken.message);
await use(pip, "jump", {}, "exact", "CONTROL_IN_USE");
await use(pip, "status");
await ask(admin, "agent", { action: "release" });
await use(pip, "jump");
// Hanging up ends a wait, and the player is free for the next action.
const cut = new AbortController();
const lost = pip.sdk
  .callTool(
    { name: "wait", arguments: { duration_ms: 9000 } },
    { signal: cut.signal }
  )
  .catch(() => "cut");
await Bun.sleep(400);
cut.abort();
assert.equal(await lost, "cut");
await Bun.sleep(400);
const after = Date.now();
await use(pip, "jump");
assert(Date.now() - after < 5000, "the wait went on");

// What is not a player's.
for (const uri of ["minecraft://diagnostics/tools", "minecraft://operations/x"])
  await pip.sdk.readResource({ uri }).then(
    () => assert.fail(uri),
    (error: Error) => results.push({ call: uri, result: error.message })
  );
for (const [tool, args] of [
  ["agent", { action: "list" }],
  ["execute_command", { command: "say x" }],
] as const)
  await pip.sdk.callTool({ name: tool, arguments: args }).then(
    () => assert.fail(tool),
    (error: Error) => results.push({ call: tool, result: error.message })
  );

for (const client of [pip, quin, admin]) await client.close();
if (!existsSync(recordFile)) {
  writeFileSync(recordFile, JSON.stringify(results));
  console.log(`${results.length} results recorded, ${searched} searched`);
} else {
  const first = JSON.parse(readFileSync(recordFile, "utf8")) as typeof results;
  let wrong = 0;
  assert.equal(results.length, first.length);
  for (const [i, { call, result }] of results.entries()) {
    const mine = JSON.parse(JSON.stringify(result)) as unknown;
    if (isDeepStrictEqual(first[i]!.result, mine)) continue;
    wrong++;
    console.log(`MISMATCH ${call}${difference(first[i]!.result, mine)}`);
  }
  console.log(
    `${results.length} results compared, ${searched} searched, ${wrong} mismatches`
  );
  if (wrong) process.exit(1);
}
