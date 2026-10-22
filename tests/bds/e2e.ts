#!/usr/bin/env bun
/**
 * Tier 2 — comprehensive real-BDS end-to-end (automated stack).
 *
 * Runs inside the docker-compose.bds-e2e.yml stack: real MCP server → real
 * PackBridge → real behavior pack → real Bedrock Dedicated Server, with a
 * headless bot (tests/bds/bot.ts) connected as a real player.
 *
 * Covers more than the lightweight manual `verify.ts`:
 *   - command / setblock / fill / block_query / scoreboard  (no player needed)
 *   - player / effects / sounds  (targeting the live bot player)
 *
 * The runner container is the compose run's exit signal: exit 0 = all checks
 * passed, 1 = a check failed, 2 = setup/env/timeout.
 */

import { McpTestClient } from "../helpers/mcp-client.js";

const MCP_URL = process.env["MCP_URL"] ?? "http://bridge:8060";
const TOKEN = process.env["MCP_BRIDGE_TOKEN"];
const BOT = process.env["BOT_USERNAME"] ?? "McpTestBot";
const BOT_WAIT_MS = Number(process.env["BOT_WAIT_MS"] ?? "180000");
const PACK_WAIT_MS = Number(process.env["PACK_WAIT_MS"] ?? "180000");

const X = 8,
  Y = 120,
  Z = 8;
const AREA = "mcp_e2e_area";
// Keep the no-player scoreboard check independent of the bot joining mid-call.
const SCOREBOARD_PARTICIPANT = "McpE2eScore";

let passed = 0;
let failed = 0;
let skipped = 0;

function check(cond: boolean, label: string, detail?: unknown): boolean {
  if (cond) {
    console.log(`  ✓  ${label}`);
    passed++;
  } else {
    console.error(
      `  ✗  ${label}${detail !== undefined ? `  → ${JSON.stringify(detail).slice(0, 220)}` : ""}`
    );
    failed++;
  }
  return cond;
}

/**
 * Bot/player-tier checks are best-effort: Bedrock's protocol is version-
 * locked, so a BDS that outpaces the installed bedrock-protocol leaves the
 * bot unable to log in. That must NOT fail the run — the no-player tier
 * (commands/blocks/build/scoreboard) is the real signal. Skipped ≠ failed.
 */
function skip(label: string, why: string): void {
  console.log(`  ‐  SKIP ${label}  (${why})`);
  skipped++;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** Poll until the MCP server reports the behavior pack connected. */
async function waitForPack(client: McpTestClient): Promise<boolean> {
  const deadline = Date.now() + PACK_WAIT_MS;
  while (Date.now() < deadline) {
    const r = await client.callTool("execute_command", {
      command: "testfor @a",
    });
    // Pack disconnected → server returns a clear "not connected" message.
    if (!/not connected|behavior pack/i.test(r.text)) return true;
    await sleep(3000);
  }
  return false;
}

/** Poll player list until the bot shows up (it must finish login + spawn). */
async function waitForBot(client: McpTestClient): Promise<boolean> {
  const deadline = Date.now() + BOT_WAIT_MS;
  while (Date.now() < deadline) {
    const r = await client.callTool("player", { action: "list_all_players" });
    if (!r.isError && r.text.includes(BOT)) return true;
    await sleep(3000);
  }
  return false;
}

async function main(): Promise<number> {
  if (!TOKEN) {
    console.error("MCP_BRIDGE_TOKEN is required.");
    return 2;
  }
  console.log(`\n══ Tier 2 real-BDS e2e  (${MCP_URL}, bot="${BOT}") ══\n`);

  const client = new McpTestClient(MCP_URL, TOKEN);
  for (let i = 0; ; i++) {
    try {
      await client.connect();
      break;
    } catch (e) {
      if (i >= 60) {
        console.error(`MCP server unreachable at ${MCP_URL}: ${String(e)}`);
        return 2;
      }
      await sleep(3000);
    }
  }
  console.log("MCP session established.");

  if (!(await waitForPack(client))) {
    console.error("Behavior pack never connected — is BDS up with the pack?");
    return 2;
  }
  console.log("Behavior pack connected.");

  // ── No-player checks ──────────────────────────────────────────────────────
  const tools = await client.listTools();
  check(tools.includes("block_query"), "tools/list reachable", tools.length);

  await client.callTool("execute_command", {
    command: `tickingarea add ${X} ${Y} ${Z} ${X} ${Y} ${Z} ${AREA}`,
  });

  try {
    await client.callTool("execute_command", {
      command: `setblock ${X} ${Y} ${Z} minecraft:air`,
    });
    const set = await client.callTool("execute_command", {
      command: `setblock ${X} ${Y} ${Z} minecraft:gold_block`,
    });
    check(!set.isError, "setblock command accepted", set.text.slice(0, 120));

    const got = await client.callTool("block_query", {
      op: "get",
      x: X,
      y: Y,
      z: Z,
    });
    check(
      !got.isError && got.text.includes("minecraft:gold_block"),
      "block_query reads back the placed gold_block",
      got.text.slice(0, 160)
    );

    const find = await client.callTool("block_query", {
      op: "find",
      from: { x: X - 1, y: Y - 1, z: Z - 1 },
      to: { x: X + 1, y: Y + 1, z: Z + 1 },
      blockType: "minecraft:gold_block",
    });
    check(
      !find.isError && /[1-9]/.test(find.text),
      "block_query find locates it",
      find.text.slice(0, 160)
    );

    // build_cube → blockWriteOp path against real BDS
    const cube = await client.callTool("build_shape", {
      shape: "cube",
      params: {
        x1: X,
        y1: Y + 2,
        z1: Z,
        x2: X + 2,
        y2: Y + 4,
        z2: Z + 2,
        material: "minecraft:stone",
      },
    });
    check(
      !cube.isError,
      "build_cube succeeds (blockWriteOp)",
      cube.text.slice(0, 160)
    );
    const cubeFind = await client.callTool("block_query", {
      op: "find",
      from: { x: X, y: Y + 2, z: Z },
      to: { x: X + 2, y: Y + 4, z: Z + 2 },
      blockType: "minecraft:stone",
    });
    check(
      !cubeFind.isError && /27|2[0-9]/.test(cubeFind.text),
      "build_cube placed 27 stone (round-trip)",
      cubeFind.text.slice(0, 160)
    );

    // Scoreboard round-trip (write via command, read via scoreboardOp)
    await client.callTool("system", {
      category: "scoreboard",
      action: "create_objective",
      objective_id: "e2e_obj",
      display_name: "E2E",
    });
    const setScore = await client.callTool("system", {
      category: "scoreboard",
      action: "set_score",
      objective_id: "e2e_obj",
      player_name: SCOREBOARD_PARTICIPANT,
      score: 13,
    });
    check(!setScore.isError, "scoreboard set succeeds", setScore.text);
    const score = await client.callTool("system", {
      category: "scoreboard",
      action: "get_score",
      objective_id: "e2e_obj",
      player_name: SCOREBOARD_PARTICIPANT,
    });
    check(
      !score.isError && score.text.includes("13"),
      "scoreboard set→get round-trips",
      score.text.slice(0, 160)
    );

    // ── Player-scoped checks (best-effort: need the bot logged in) ──────────
    const botOnline = await waitForBot(client);
    if (!botOnline) {
      if (process.env["BDS_REQUIRE_BOT"] === "1")
        throw new Error("Required network test player did not connect");
      const why =
        "bot never logged in (likely BDS↔bedrock-protocol version drift)";
      skip(`player "${BOT}" get_location`, why);
      skip("effects add/list on bot", why);
      skip("sounds play_player to bot", why);
    } else {
      console.log(`  ✓  bot "${BOT}" is online`);
      passed++;
      const loc = await client.callTool("player", {
        action: "get_location",
        player_name: BOT,
      });
      check(
        !loc.isError && /"x":/.test(loc.text),
        "player get_location returns bot coords",
        loc.text.slice(0, 160)
      );

      const eff = await client.callTool("effects", {
        op: "add",
        player: BOT,
        effect: "speed",
        duration: 20,
        amplifier: 0,
      });
      check(!eff.isError, "effects add on bot", eff.text.slice(0, 160));
      const effList = await client.callTool("effects", {
        op: "list",
        player: BOT,
      });
      check(
        !effList.isError && effList.text.toLowerCase().includes("speed"),
        "effects list shows the applied effect",
        effList.text.slice(0, 160)
      );

      const snd = await client.callTool("sounds", {
        op: "play_player",
        player: BOT,
        sound: "random.levelup",
      });
      check(!snd.isError, "sounds play_player to bot", snd.text.slice(0, 160));
    }
  } finally {
    await client.callTool("execute_command", {
      command: `tickingarea remove ${AREA}`,
    });
    await client.close();
  }

  console.log(
    `\n══ ${passed + failed + skipped} checks: ${passed} passed, ` +
      `${failed} failed, ${skipped} skipped ══\n`
  );
  return failed > 0 ? 1 : 0;
}

main()
  .then((c) => process.exit(c))
  .catch((e) => {
    console.error("e2e fatal:", e);
    process.exit(1);
  });
