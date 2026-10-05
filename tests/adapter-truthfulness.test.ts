import { describe, expect, test } from "bun:test";
import { PlayerTool } from "../src/tools/core/player.js";
import { WorldTool } from "../src/tools/core/world.js";
import { BlocksTool } from "../src/tools/core/blocks.js";
import { PackTaskError } from "../src/transport/pack-errors.js";
import {
  PackBridge,
  type PackPlayer,
  type Task,
  type TaskResult,
} from "../src/transport/pack-bridge.js";

const player: PackPlayer = {
  name: 'Test Player "One"',
  rawName: 'Test Player "One"',
  isLocalPlayer: true,
  isValid: true,
  isLoaded: true,
  xuid: null,
  uniqueId: null,
  uuid: null,
  deviceId: null,
};

class NativeStub extends PackBridge {
  readonly tasks: Task[] = [];
  result: Omit<TaskResult, "id"> = {
    statusCode: -1,
    statusMessage: "Native operation rejected",
  };
  constructor() {
    super(0);
  }
  override get playersData(): PackPlayer[] {
    return [player];
  }
  override get localPlayerData(): PackPlayer {
    return player;
  }
  override enqueueTask(task: Task): Promise<TaskResult> {
    this.tasks.push(task);
    return Promise.resolve({ id: task.id, ...this.result });
  }
}

describe("native failures survive the adapter and tool layers", () => {
  const actions: Parameters<PlayerTool["execute"]>[0][] = [
    { action: "give_item", item_id: "minecraft:invalid_item" },
    { action: "set_gamemode", gamemode: "creative" },
    { action: "add_levels", levels: 2 },
    { action: "set_ability", ability: "mayfly", ability_value: true },
    { action: "get_location" },
    { action: "get_inventory" },
    { action: "get_abilities" },
    { action: "get_tags" },
    { action: "check_tag", tag: "missing" },
    { action: "get_ping" },
  ];
  for (const args of actions)
    test(`player.${args.action} reports the native failure`, async () => {
      const bridge = new NativeStub();
      const tool = new PlayerTool();
      tool.setWorld(bridge.world);
      expect(
        await tool.execute({ ...args, player_name: player.name })
      ).toMatchObject({
        success: false,
        message: expect.stringContaining("Native operation rejected"),
      });
    });

  for (const args of [
    { action: "set_time", time: 1000 },
    { action: "set_weather", weather: "rain" },
    { action: "get_time" },
    { action: "get_day" },
  ])
    test(`world.${args.action} reports the native failure`, async () => {
      const bridge = new NativeStub();
      const tool = new WorldTool();
      tool.setWorld(bridge.world);
      expect(await tool.execute(args)).toMatchObject({
        success: false,
        message: expect.stringContaining("Native operation rejected"),
      });
    });

  test("a failed write stops a dependent sequence", async () => {
    const bridge = new NativeStub();
    const tool = new PlayerTool();
    tool.setWorld(bridge.world);
    const result = await tool.execute({
      action: "sequence",
      player_name: player.name,
      steps: [
        { type: "give_item", item_id: "minecraft:invalid_item" },
        { type: "give_item", item_id: "minecraft:diamond" },
      ],
    });
    expect(result.success).toBe(false);
    expect(bridge.tasks).toHaveLength(1);
  });

  test("screen and scoreboard writes cannot discard native errors", async () => {
    const bridge = new NativeStub();
    const p = bridge.world.localPlayer!;
    for (const operation of [
      () => p.teleport(1, 64, 2),
      () => p.setRotation(90),
      () => p.onScreenDisplay.setTitle("Hello"),
      () => p.onScreenDisplay.clearTitle(),
      () => bridge.world.scoreboard.addObjective("test"),
      () => bridge.world.scoreboard.setScore("Test Player", "test", 2),
      () => bridge.world.scoreboard.getScore("Test Player", "test"),
      () => bridge.world.scoreboard.getObjectives(),
    ])
      await expect(operation()).rejects.toThrow("Native operation rejected");
  });
});

test("missing successful read data cannot invent location, time, inventory or ground", async () => {
  const bridge = new NativeStub();
  bridge.result = { statusCode: 0, statusMessage: "" };
  const tools = [new PlayerTool(), new WorldTool(), new BlocksTool()];
  for (const tool of tools) tool.setWorld(bridge.world);
  for (const [tool, args] of [
    [tools[0]!, { action: "get_location", player_name: player.name }],
    [tools[0]!, { action: "get_inventory", player_name: player.name }],
    [tools[1]!, { action: "get_time" }],
    [tools[2]!, { action: "get_top_solid_block", x: 0, z: 0 }],
  ] as const) {
    const result = await tool.execute(args);
    expect(result.success).toBe(false);
    expect(result.message).toContain("PACK_DATA_UNAVAILABLE");
  }
});

test("known empty and zero reads remain valid, unavailable ping remains null", async () => {
  const bridge = new NativeStub();
  const p = bridge.world.localPlayer!;
  bridge.result = { statusCode: 0, statusMessage: "", data: [] };
  expect(await p.getInventory()).toEqual([]);
  expect(await p.getTags()).toEqual([]);
  bridge.result.data = { x: 0, y: 0, z: 0 };
  expect(await p.getLocation()).toEqual({ x: 0, y: 0, z: 0 });
  bridge.result.data = { absoluteTime: 0, timeOfDay: 0, day: 0 };
  expect(await bridge.world.getDay()).toBe(0);
  bridge.result.data = null;
  expect(await p.getPing()).toBeNull();
});

test("player command adapters quote the exact name", async () => {
  const bridge = new NativeStub();
  bridge.result = { statusCode: 0, statusMessage: "ok" };
  const p = bridge.world.localPlayer!;
  await p.giveItem("minecraft:stone", 2);
  await p.setGameMode("creative");
  await p.updateAbility("mayfly", true);
  await p.addLevel(3);
  await p.teleport(1, 64, 2);
  await p.setRotation(90);
  const target = JSON.stringify(player.name);
  expect(
    bridge.tasks.map((task) => (task.type === "cmd" ? task.cmd : ""))
  ).toEqual([
    `give ${target} minecraft:stone 2`,
    `gamemode creative ${target}`,
    `ability ${target} mayfly true`,
    `xp 3L ${target}`,
    `tp ${target} 1 64 2`,
    `tp ${target} ~ ~ ~ 90 0`,
  ]);
});

test("an uncertain give cannot be replayed by a retry-enabled player sequence", async () => {
  const bridge = new NativeStub();
  let calls = 0;
  bridge.enqueueTask = () => {
    calls++;
    return Promise.reject(
      new PackTaskError(
        "Acknowledgement lost",
        "unknown",
        "PACK_TASK_TIMEOUT",
        "receipt-id"
      )
    );
  };
  const tool = new PlayerTool();
  tool.setWorld(bridge.world);
  const result = await tool.execute({
    action: "sequence",
    player_name: player.name,
    steps: [
      {
        type: "give_item",
        item_id: "minecraft:diamond",
        on_error: "retry",
        retry_count: 3,
      },
    ],
  });
  expect(result.success).toBe(false);
  expect(calls).toBe(1);
  expect(JSON.stringify(result)).toContain("minecraft://operations/receipt-id");
});
