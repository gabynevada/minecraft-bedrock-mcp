/**
 * Full-stack per-tool integration tests.
 *
 * Boots the real server (ephemeral ports) + FakePack + MCP client and drives
 * tools end-to-end, asserting BOTH the MCP response and the wire effect the
 * FakePack observed (commands / rich ops), including build-then-read-back
 * round-trips. No Minecraft, no Docker.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startHarness, type Harness } from "./helpers/harness.js";
import { makePlayer } from "./helpers/fake-world.js";

let h: Harness;

beforeAll(async () => {
  h = await startHarness({
    world: {
      worldName: "E2E World",
      players: [
        makePlayer("Gaby", { location: { x: 0, y: 64, z: 0 } }),
        makePlayer("Kai", { location: { x: 10, y: 64, z: -5 } }),
      ],
    },
  });
});

afterAll(async () => {
  await h?.stop();
});

describe("MCP transport surface", () => {
  test("tools/list exposes the full tool set", async () => {
    const names = await h.client.listTools();
    expect(names).not.toContain("send_message");
    expect(names).not.toContain("spawn");
    expect(names).toContain("build_shape");
    expect(names.filter((name) => name.startsWith("build_"))).toEqual([
      "build_shape",
    ]);
    expect(names).toContain("execute_command");
    expect(names).toContain("block_query");
    expect(names).toContain("scan");
    expect(names.length).toBe(23);
    expect(names).toContain("look");
    expect(names).toContain("agent");
    // Removed transformations did not preserve the source structure.
    for (const gone of ["build_rotate", "build_transform"])
      expect(names).not.toContain(gone);
  });
});

describe("basic tools", () => {
  test("send_message reaches the world as a command", async () => {
    h.pack.clearLog();
    const out = await h.client.callTool("world", {
      action: "send_message",
      message: "hello world",
    });
    expect(out.isError).toBe(false);
    await h.pack.drain();
    expect(h.pack.commands.some((c) => c.includes("hello world"))).toBe(true);
  });

  test("execute_command → block_query round-trips through the world", async () => {
    h.pack.clearLog();
    const set = await h.client.callTool("execute_command", {
      command: "setblock 5 64 5 minecraft:stone",
    });
    expect(set.isError).toBe(false);
    await h.pack.drain();
    expect(h.world.getBlockDirect(5, 64, 5).block).toBe("minecraft:stone");

    const got = await h.client.callTool("block_query", {
      op: "get",
      x: 5,
      y: 64,
      z: 5,
    });
    expect(got.isError).toBe(false);
    expect(got.text).toContain("minecraft:stone");
  });
});

describe("query tools", () => {
  test("block_query get_many uses a single sparse task and restores the input order", async () => {
    const a = { x: 81, y: 72, z: 82 };
    const b = { x: -4, y: 77, z: 13 };
    h.world.setBlockDirect(a.x, a.y, a.z, "minecraft:gold_block");
    h.pack.clearLog();
    const out = await h.client.callTool("block_query", {
      op: "get_many",
      locations: [a, b, a],
    });
    expect(out.isError).toBe(false);
    expect(out.raw.result?.["structuredContent"]).toMatchObject({
      data: {
        coverage: { requested: 3, observed: 3, unknown: 0, complete: true },
        blocks: [
          { ...a, block: "minecraft:gold_block" },
          { ...b, block: "minecraft:air" },
          { ...a, block: "minecraft:gold_block" },
        ],
      },
    });
    expect(h.pack.tasksOfType("blockQueryOp")).toMatchObject([
      { op: "scan", locations: [a, b] },
    ]);
  });

  test("block_query get reads back a filled block", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "fill 0 70 0 2 70 2 minecraft:glass",
    });
    await h.pack.drain();
    expect(h.world.getBlockDirect(1, 70, 1).block).toBe("minecraft:glass");

    const got = await h.client.callTool("block_query", {
      op: "get",
      x: 1,
      y: 70,
      z: 1,
    });
    expect(got.isError).toBe(false);
    expect(got.text.toLowerCase()).toContain("glass");
  });

  test("block_query read reads back a non-air box", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "fill 50 64 50 52 66 52 minecraft:bricks",
    });
    await h.pack.drain();
    const probe = await h.client.callTool("block_query", {
      op: "read",
      bounds: { min: { x: 50, y: 64, z: 50 }, max: { x: 52, y: 66, z: 52 } },
    });
    expect(probe.isError).toBe(false);
    expect(probe.text.toLowerCase()).toContain("brick");
  });

  test("scan survey finds the surface placed via command", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "setblock 300 72 300 minecraft:gold_block",
    });
    await h.pack.drain();
    const hm = await h.client.callTool("scan", {
      action: "survey",
      bounds: { min: { x: 300, z: 300 }, max: { x: 300, z: 300 } },
    });
    expect(hm.isError).toBe(false);
    expect(hm.text).toContain("gold_block");
  });

  test("scan survey sees water as an obstruction", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "fill 500 60 500 501 60 501 minecraft:sand",
    });
    await h.client.callTool("execute_command", {
      command: "fill 500 61 500 501 63 501 minecraft:water",
    });
    await h.pack.drain();
    const hm = await h.client.callTool("scan", {
      action: "survey",
      bounds: { min: { x: 500, z: 500 }, max: { x: 501, z: 501 } },
    });
    expect(hm.isError).toBe(false);
    expect(hm.text).toContain("water");
    expect(hm.images).toHaveLength(1);
  });

  test("scan inspect returns PNG image content blocks over MCP", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "fill 400 64 400 404 67 404 minecraft:stone_bricks hollow",
    });
    await h.pack.drain();
    const out = await h.client.callTool("scan", {
      action: "inspect",
      bounds: {
        min: { x: 398, y: 63, z: 398 },
        max: { x: 406, y: 69, z: 406 },
      },
      render: { views: ["iso", "north"] },
    });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(2);
    for (const img of out.images) {
      expect(img.mimeType).toBe("image/png");
      const bytes = Buffer.from(img.data, "base64");
      expect(bytes.subarray(1, 4).toString()).toBe("PNG");
    }
    expect(out.text.toLowerCase()).toContain("coverage");
    expect(out.text).not.toContain("CROSS-SECTION");
    expect(out.text).not.toContain("windows:");
    expect(out.text).not.toContain('"section"');
  });

  test("block_query find locates placed blocks", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "setblock 100 64 100 minecraft:diamond_block",
    });
    await h.pack.drain();
    const find = await h.client.callTool("block_query", {
      op: "find",
      from: { x: 98, y: 63, z: 98 },
      to: { x: 102, y: 66, z: 102 },
      blockType: "minecraft:diamond_block",
    });
    expect(find.isError).toBe(false);
    expect(find.text).toMatch(/1 .*diamond_block/);
  });
});

describe("look (first-person view)", () => {
  test("looks through a player's eyes by default", async () => {
    // Gaby stands at (0,64,0) facing south (yaw 0); eyes at y≈65.6.
    await h.client.callTool("execute_command", {
      command: "fill -1 64 6 1 66 6 minecraft:diamond_block",
    });
    await h.pack.drain();
    const out = await h.client.callTool("look", { player_name: "Gaby" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Gaby's eyes");
    expect(out.text).toMatch(/Crosshair: diamond_block at \(-?[01], 65, 6\)/);
    expect(out.images).toHaveLength(1);
    expect(
      Buffer.from(out.images[0]!.data, "base64").subarray(1, 4).toString()
    ).toBe("PNG");
  });

  test("sees through glass and flags what's behind a wall", async () => {
    await h.client.callTool("execute_command", {
      command: "fill 600 64 605 604 68 605 minecraft:stone_bricks",
    });
    await h.client.callTool("execute_command", {
      command: "setblock 602 66 605 minecraft:glass",
    });
    await h.client.callTool("execute_command", {
      command: "setblock 602 66 609 minecraft:gold_block",
    });
    await h.client.callTool("execute_command", {
      command: "summon minecraft:cow 600.5 65 608.5",
    });
    await h.pack.drain();
    const out = await h.client.callTool("look", {
      x: 602.5,
      y: 66.5,
      z: 601.5,
      look_at_x: 602.5,
      look_at_y: 66.5,
      look_at_z: 609.5,
      quality: "low",
    });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Crosshair: gold_block at (602, 66, 609)");
    expect(out.text).toContain("(seen through glass)");
    expect(out.text).toMatch(/Behind blocks \(not drawn\): cow/);
  });
});

describe("player tools", () => {
  test("player get_location returns the targeted player's position", async () => {
    const out = await h.client.callTool("player", {
      action: "get_location",
      player_name: "Kai",
    });
    expect(out.isError).toBe(false);
    expect(out.raw.result?.["structuredContent"]).toMatchObject({
      data: { result: { x: 10 } },
    });
    // The pack reports feet position; y is that block, not 1.63 below it.
    expect(out.raw.result?.["structuredContent"]).toMatchObject({
      data: { result: { y: 64 } },
    });
  });

  test("player get_location converts yaw to compass bearing", async () => {
    const kai = h.world.findPlayer("Kai")!;
    const original = kai.rotation.y;
    const cases: [number, number][] = [
      [0, 180], // south
      [-90, 90], // east
      [90, 270], // west
      [180, 0], // north
      [-31.72, 148.28], // south-southeast
    ];
    try {
      for (const [yaw, bearing] of cases) {
        kai.rotation.y = yaw;
        const out = await h.client.callTool("player", {
          action: "get_location",
          player_name: "Kai",
        });
        expect(out.isError).toBe(false);
        expect(out.raw.result?.["structuredContent"]).toMatchObject({
          data: { result: { rotation: { compass_bearing: bearing } } },
        });
      }
    } finally {
      kai.rotation.y = original;
    }
  });

  test("player get_tags round-trips a tag set via command", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "tag Gaby add vip",
    });
    await h.pack.drain();
    const tags = await h.client.callTool("player", {
      action: "get_tags",
      player_name: "Gaby",
    });
    expect(tags.isError).toBe(false);
    expect(tags.text).toContain("vip");
  });
});

describe("rich-op tools", () => {
  test("persistent_data set/get round-trips (world scope)", async () => {
    const set = await h.client.callTool("persistent_data", {
      op: "set",
      scope: "world",
      key: "e2e_key",
      value: "e2e_value",
    });
    expect(set.isError).toBe(false);
    const get = await h.client.callTool("persistent_data", {
      op: "get",
      scope: "world",
      key: "e2e_key",
    });
    expect(get.isError).toBe(false);
    expect(get.text).toContain("e2e_value");
  });

  test("effects add then list reflects the applied effect", async () => {
    const add = await h.client.callTool("effects", {
      op: "add",
      player: "Gaby",
      effect: "speed",
      duration: 30,
      amplifier: 1,
    });
    expect(add.isError).toBe(false);
    const list = await h.client.callTool("effects", {
      op: "list",
      player: "Gaby",
    });
    expect(list.isError).toBe(false);
    expect(list.text.toLowerCase()).toContain("speed");
  });

  test("entities count reflects a summoned entity", async () => {
    h.pack.clearLog();
    await h.client.callTool("execute_command", {
      command: "summon minecraft:cow 0 64 0",
    });
    await h.pack.drain();
    const count = await h.client.callTool("entities", {
      op: "count",
      entityType: "minecraft:cow",
    });
    expect(count.isError).toBe(false);
    expect(count.text).toMatch(/1|count/);
  });
});

describe("build tools", () => {
  test("a fragmented schematic negotiates one guarded group with exact states", async () => {
    h.pack.clearLog();
    const out = await h.client.callTool("schematic", {
      action: "place",
      origin: { x: 700, y: 100, z: 0 },
      size: [256, 1, 1],
      palette: ["oak_log", "oak_log"],
      paletteStates: [{ pillar_axis: "x" }, { pillar_axis: "z" }],
      voxels: Array.from({ length: 256 }, (_, i) => [1, i % 2]),
    });
    expect(out.isError).toBe(false);
    const tasks = h.pack.tasksOfType("blockWriteBatchOp");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ smallWrites: true, requireLoaded: true });
    expect(tasks[0]?.operations).toHaveLength(256);
    expect(h.pack.commands).toEqual([]);
    for (let i = 0; i < 256; i++)
      expect(h.world.getBlockDirect(700 + i, 100, 0)).toEqual({
        block: "minecraft:oak_log",
        states: { pillar_axis: i % 2 ? "z" : "x" },
      });
  });

  test("build_cube places blocks via an ordered bulk write (round-trip)", async () => {
    h.pack.clearLog();
    const out = await h.client.callTool("build_shape", {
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
    });
    expect(out.isError).toBe(false);
    await h.pack.drain();
    // 3x3x3 solid cube → corner and center are stone in the world model.
    expect(h.world.getBlockDirect(200, 64, 200).block).toBe("minecraft:stone");
    expect(h.world.getBlockDirect(201, 65, 201).block).toBe("minecraft:stone");
    expect(h.world.getBlockDirect(202, 66, 202).block).toBe("minecraft:stone");
    expect(h.pack.tasksOfType("blockWriteBatchOp")).toHaveLength(1);
    expect(h.pack.tasksOfType("blockWriteOp")).toHaveLength(0);

    const find = await h.client.callTool("block_query", {
      op: "find",
      from: { x: 200, y: 64, z: 200 },
      to: { x: 202, y: 66, z: 202 },
      blockType: "minecraft:stone",
    });
    expect(find.isError).toBe(false);
    expect(find.text).toMatch(/27 .*stone/);
  });
});

describe("scoreboard (system tool)", () => {
  test("quotes names that need it and reports the new score", async () => {
    const score = async (action: string, more: Record<string, unknown>) => {
      h.pack.clearLog();
      const out = await h.client.callTool("system", {
        category: "scoreboard",
        action,
        ...more,
      });
      expect(out.isError).toBe(false);
      const { structuredContent } = out.raw.result as {
        structuredContent: { data: { result?: unknown } };
      };
      return structuredContent.data.result;
    };
    const ann = { objective_id: "coins", player_name: "Ann Lee" };
    await score("create_objective", {
      objective_id: "coins",
      display_name: 'Ann\'s "coins"',
    });
    expect(h.pack.commands).toEqual([
      'scoreboard objectives add coins dummy "Ann\'s \\"coins\\""',
    ]);
    await score("set_score", { ...ann, score: 10 });
    expect(h.pack.commands).toEqual([
      'scoreboard players set "Ann Lee" coins 10',
    ]);
    expect(await score("add_score", { ...ann, score: 5 })).toBe(15);
    expect(await score("remove_score", { ...ann, score: 3 })).toBe(12);
    // Selectors stay as they are, and have no single score.
    for (const player_name of ["@a", "*"]) {
      const result = await score("add_score", {
        ...ann,
        player_name,
        score: 1,
      });
      expect(result).toBeUndefined();
      expect(h.pack.commands).toEqual([
        `scoreboard players add ${player_name} coins 1`,
      ]);
    }
  });

  test("create_objective → set_score → get_score round-trips", async () => {
    const create = await h.client.callTool("system", {
      category: "scoreboard",
      action: "create_objective",
      objective_id: "kills",
      display_name: "Kills",
    });
    expect(create.isError).toBe(false);

    const set = await h.client.callTool("system", {
      category: "scoreboard",
      action: "set_score",
      objective_id: "kills",
      player_name: "Gaby",
      score: 7,
    });
    expect(set.isError).toBe(false);
    await h.pack.drain();

    const get = await h.client.callTool("system", {
      category: "scoreboard",
      action: "get_score",
      objective_id: "kills",
      player_name: "Gaby",
    });
    expect(get.isError).toBe(false);
    expect(get.text).toContain("7");

    const list = await h.client.callTool("system", {
      category: "scoreboard",
      action: "list_objectives",
    });
    expect(list.isError).toBe(false);
    expect(list.text.toLowerCase()).toContain("kills");
  });
});

test("a title may start, stay and end without delay", async () => {
  h.pack.clearLog();
  const out = await h.client.callTool("system", {
    category: "screen",
    action: "show_title",
    player_name: "Gaby",
    title: "Now",
    fade_in: 0,
    stay: 0,
    fade_out: 0,
  });
  expect(out.isError).toBe(false);
  expect(h.pack.commands[0]).toEndWith("times 0 0 0");
});

test("an animated camera is cleared after its animation, not with the request", async () => {
  h.pack.clearLog();
  const out = await h.client.callTool("camera", {
    action: "smooth_move",
    player_name: "Gaby",
    x: 0,
    y: 80,
    z: 0,
    duration: 0.1,
  });
  expect(out.isError).toBe(false);
  await Bun.sleep(300);
  expect(h.pack.commands).toHaveLength(1);
  await Bun.sleep(600);
  expect(h.pack.commands).toHaveLength(2);
  expect(h.pack.commands[1]).toBe('camera "Gaby" clear');
});

test("batch takes any first word, and no more than the pack accepts", async () => {
  const word = await h.client.callTool("batch", { commands: ["constructor"] });
  expect(word.isError).toBe(false);
  h.pack.clearLog();
  // An emoji is two of the characters that the pack counts.
  const long = await h.client.callTool("sequence", {
    steps: [
      { tool: "execute_command", arguments: { command: "say first" } },
      { tool: "batch", arguments: { commands: ["\u{1f600}".repeat(4097)] } },
    ],
  });
  expect(long.isError).toBe(true);
  expect(h.pack.commands).toEqual([]);
});
