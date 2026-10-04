#!/usr/bin/env bun
/**
 * `--auto-test` sweep — the fast iterate-loop check.
 *
 * Boots the full stack in-process (real server + FakePack + MCP client) and
 * calls every tool with representative arguments, asserting each round-trips
 * correctly. Prints a machine-readable PASS/FAIL table and exits non-zero on
 * any UNEXPECTED failure, so it drops straight into a watch loop or CI.
 *
 * Tools with a known pre-existing production defect are marked KNOWN so the
 * sweep stays green for regression-watching while still printing the defect.
 * Run via:  bun run test:auto
 */

import { startHarness } from "./helpers/harness.js";
import { makePlayer } from "./helpers/fake-world.js";
import type { McpTestClient } from "./helpers/mcp-client.js";
import type { FakeWorld } from "./helpers/fake-world.js";
import type { FakePack } from "./helpers/fake-pack.js";

interface Case {
  tool: string;
  label: string;
  args: Record<string, unknown>;
  /** Optional extra assertion against the response text / world state. */
  check?: (text: string, world: FakeWorld) => boolean;
  /** Pre-seed the world (e.g. place a block to read back). */
  setup?: (client: McpTestClient, pack: FakePack) => Promise<void>;
  /** Known pre-existing defect: failure is reported but does not fail run. */
  known?: string;
}

const cases: Case[] = [
  {
    tool: "world",
    label: "chat to player",
    args: { action: "send_message", message: "auto-test ping" },
    check: (_t, w) => w.commandLog.some((c) => c.includes("auto-test ping")),
  },
  {
    tool: "execute_command",
    label: "setblock",
    args: { command: "setblock 1 64 1 minecraft:stone" },
    check: (_t, w) => w.getBlockDirect(1, 64, 1).block === "minecraft:stone",
  },
  {
    tool: "block_query",
    label: "get (round-trip)",
    args: { op: "get", x: 1, y: 64, z: 1 },
    setup: async (c) => {
      await c.callTool("execute_command", {
        command: "setblock 1 64 1 minecraft:stone",
      });
    },
    check: (t) => t.includes("minecraft:stone"),
  },
  {
    tool: "block_query",
    label: "find",
    args: {
      op: "find",
      from: { x: 0, y: 63, z: 0 },
      to: { x: 4, y: 66, z: 4 },
      blockType: "minecraft:emerald_block",
    },
    setup: async (c) => {
      await c.callTool("execute_command", {
        command: "setblock 2 64 2 minecraft:emerald_block",
      });
    },
    check: (t) => /1 .*emerald_block/.test(t),
  },
  {
    tool: "block_query",
    label: "read box",
    args: {
      op: "read",
      bounds: { min: { x: 10, y: 64, z: 10 }, max: { x: 12, y: 65, z: 12 } },
    },
    setup: async (c) => {
      await c.callTool("execute_command", {
        command: "fill 10 64 10 12 65 12 minecraft:sandstone",
      });
    },
    check: (t) => t.toLowerCase().includes("sandstone"),
  },
  {
    tool: "scan",
    label: "survey",
    args: {
      action: "survey",
      bounds: { min: { x: 20, z: 20 }, max: { x: 20, z: 20 } },
    },
  },
  {
    tool: "player",
    label: "get_location",
    args: { action: "get_location", player_name: "Kai" },
    check: (t) => t.includes('"x": 10'),
  },
  {
    tool: "player",
    label: "get_tags round-trip",
    args: { action: "get_tags", player_name: "Gaby" },
    setup: async (c) => {
      await c.callTool("execute_command", { command: "tag Gaby add vip" });
    },
    check: (t) => t.includes("vip"),
  },
  {
    tool: "persistent_data",
    label: "set/get round-trip",
    args: { op: "get", scope: "world", key: "auto_k" },
    setup: async (c) => {
      await c.callTool("persistent_data", {
        op: "set",
        scope: "world",
        key: "auto_k",
        value: "auto_v",
      });
    },
    check: (t) => t.includes("auto_v"),
  },
  {
    tool: "effects",
    label: "add then list",
    args: { op: "list", player: "Gaby" },
    setup: async (c) => {
      await c.callTool("effects", {
        op: "add",
        player: "Gaby",
        effect: "speed",
        duration: 30,
        amplifier: 0,
      });
    },
    check: (t) => t.toLowerCase().includes("speed"),
  },
  {
    tool: "entities",
    label: "count summoned",
    args: { op: "count", entityType: "minecraft:cow" },
    setup: async (c, p) => {
      await c.callTool("execute_command", {
        command: "summon minecraft:cow 0 64 0",
      });
      await p.drain();
    },
  },
  {
    tool: "sounds",
    label: "play to player",
    args: { op: "play_player", player: "Gaby", sound: "random.levelup" },
  },
  {
    tool: "build_shape",
    label: "3x3x3 stone",
    args: {
      shape: "cube",
      params: {
        x1: 200,
        y1: 64,
        z1: 200,
        x2: 202,
        y2: 66,
        z2: 202,
        material: "minecraft:stone",
      },
    },
    check: (_t, w) =>
      w.getBlockDirect(201, 65, 201).block === "minecraft:stone",
  },
  {
    tool: "system",
    label: "scoreboard create/set/get",
    args: {
      category: "scoreboard",
      action: "get_score",
      objective_id: "auto_obj",
      player_name: "Gaby",
    },
    setup: async (c, p) => {
      await c.callTool("system", {
        category: "scoreboard",
        action: "create_objective",
        objective_id: "auto_obj",
        display_name: "Auto",
      });
      await c.callTool("system", {
        category: "scoreboard",
        action: "set_score",
        objective_id: "auto_obj",
        player_name: "Gaby",
        score: 42,
      });
      await p.drain();
    },
    check: (t) => t.includes("42"),
  },
];

interface Result {
  tool: string;
  label: string;
  ok: boolean;
  known?: string;
  detail: string;
}

async function run(): Promise<number> {
  const started = Date.now();
  const h = await startHarness({
    world: {
      worldName: "auto-test",
      players: [
        makePlayer("Gaby", { location: { x: 0, y: 64, z: 0 } }),
        makePlayer("Kai", { location: { x: 10, y: 64, z: -5 } }),
      ],
    },
  });

  const results: Result[] = [];
  try {
    for (const c of cases) {
      try {
        if (c.setup) await c.setup(h.client, h.pack);
        const out = await h.client.callTool(c.tool, c.args);
        await h.pack.drain();
        let ok = !out.isError;
        let detail = out.isError
          ? (out.text.split("\n")[0]?.slice(0, 120) ?? "error")
          : "ok";
        if (ok && c.check && !c.check(out.text, h.world)) {
          ok = false;
          detail = "response did not satisfy round-trip check";
        }
        results.push({
          tool: c.tool,
          label: c.label,
          ok,
          ...(c.known ? { known: c.known } : {}),
          detail,
        });
      } catch (e) {
        results.push({
          tool: c.tool,
          label: c.label,
          ok: false,
          ...(c.known ? { known: c.known } : {}),
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } finally {
    await h.stop();
  }

  let unexpected = 0;
  let knownFail = 0;
  process.stdout.write("\n── auto-test sweep ──────────────────────────\n");
  for (const r of results) {
    const tag = r.ok ? "PASS" : r.known ? "KNOWN" : "FAIL";
    if (!r.ok && r.known) knownFail++;
    if (!r.ok && !r.known) unexpected++;
    process.stdout.write(
      `  ${tag.padEnd(5)} ${`${r.tool}/${r.label}`.padEnd(34)} ${r.ok ? "" : r.detail}\n`
    );
    if (!r.ok && r.known) {
      process.stdout.write(`        ↳ known: ${r.known}\n`);
    }
  }
  const pass = results.filter((r) => r.ok).length;
  process.stdout.write(
    `\n${results.length} cases — ${pass} pass, ${unexpected} unexpected fail, ` +
      `${knownFail} known-fail  (${Date.now() - started}ms)\n`
  );
  return unexpected > 0 ? 1 : 0;
}

run()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("auto-test fatal:", err);
    process.exit(1);
  });
