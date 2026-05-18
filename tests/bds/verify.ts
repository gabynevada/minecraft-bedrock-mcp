#!/usr/bin/env bun
/**
 * Tier 2 — real-BDS verification (manual / gated, NOT run in CI).
 *
 * Unlike the hermetic Tier 1 harness, this drives the *real* MCP server that
 * is talking to a *real* Bedrock Dedicated Server with the *real* behavior
 * pack. It proves the wire contract end-to-end against actual Minecraft: it
 * mutates the world with a command, then reads the same coordinates back with
 * the scripting block-query path and asserts they agree.
 *
 * Prerequisites (see docs/INTEGRATION-TESTING.md):
 *   1. `docker compose up -d`  (minecraft-bedrock + bridge)
 *   2. A player must be ONLINE and near origin (chunks must be loaded; this
 *      script adds a temporary tickingarea but a player anchors the world).
 *   3. Env:  MCP_URL (default http://localhost:8060)
 *            MCP_BRIDGE_TOKEN (must match the bridge's token)
 *
 * Run:  MCP_BRIDGE_TOKEN=… bun run test:bds
 *
 * Exit 0 = all checks passed.  Exit 1 = a check failed.  Exit 2 = setup/env.
 */

import { McpTestClient } from "../helpers/mcp-client.js";

const MCP_URL = process.env["MCP_URL"] ?? "http://localhost:8060";
const TOKEN = process.env["MCP_BRIDGE_TOKEN"];

// A spot near origin, well above terrain so it is empty before we write.
const X = 8;
const Y = 120;
const Z = 8;
const AREA = "mcp_verify_area";

let passed = 0;
let failed = 0;

function check(cond: boolean, label: string, detail?: unknown): void {
  if (cond) {
    console.log(`  ✓  ${label}`);
    passed++;
  } else {
    console.error(
      `  ✗  ${label}${detail !== undefined ? `  → ${JSON.stringify(detail)}` : ""}`
    );
    failed++;
  }
}

async function main(): Promise<number> {
  if (!TOKEN) {
    console.error(
      "MCP_BRIDGE_TOKEN is required (must match the running bridge)."
    );
    return 2;
  }

  console.log(`\n══ Tier 2 real-BDS verification  (${MCP_URL}) ══\n`);

  const client = new McpTestClient(MCP_URL, TOKEN);
  try {
    await client.initialize();
  } catch (e) {
    console.error(
      `Could not reach the MCP server at ${MCP_URL}: ${
        e instanceof Error ? e.message : String(e)
      }\nIs \`docker compose up -d\` running and the token correct?`
    );
    return 2;
  }

  const tools = await client.listTools();
  check(
    tools.includes("execute_command"),
    "tools/list reachable",
    tools.length
  );

  // Keep the target chunk writable even with no player standing there.
  await client.callTool("execute_command", {
    command: `tickingarea add ${X} ${Y} ${Z} ${X} ${Y} ${Z} ${AREA}`,
  });

  try {
    // 1. Clear, then write a distinctive block via a command.
    await client.callTool("execute_command", {
      command: `setblock ${X} ${Y} ${Z} minecraft:air`,
    });
    const set = await client.callTool("execute_command", {
      command: `setblock ${X} ${Y} ${Z} minecraft:gold_block`,
    });
    check(!set.isError, "setblock command accepted", set.text.slice(0, 120));

    // 2. Read it back through the scripting block-query path.
    const got = await client.callTool("block_query", {
      op: "get",
      x: X,
      y: Y,
      z: Z,
    });
    check(
      !got.isError && got.text.includes("minecraft:gold_block"),
      "block_query reads back the gold_block we placed",
      got.text.slice(0, 160)
    );

    // 3. find should locate it within a small box.
    const find = await client.callTool("block_query", {
      op: "find",
      from: { x: X - 1, y: Y - 1, z: Z - 1 },
      to: { x: X + 1, y: Y + 1, z: Z + 1 },
      blockType: "minecraft:gold_block",
    });
    check(
      !find.isError && /[1-9]/.test(find.text),
      "block_query find locates the placed block",
      find.text.slice(0, 160)
    );

    // 4. Tidy up.
    await client.callTool("execute_command", {
      command: `setblock ${X} ${Y} ${Z} minecraft:air`,
    });
  } finally {
    await client.callTool("execute_command", {
      command: `tickingarea remove ${AREA}`,
    });
    await client.close();
  }

  console.log(
    `\n══ ${passed + failed} checks: ${passed} passed, ${failed} failed ══\n`
  );
  return failed > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("verify fatal:", err);
    process.exit(1);
  });
