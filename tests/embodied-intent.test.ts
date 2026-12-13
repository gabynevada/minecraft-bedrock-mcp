import { expect, test } from "bun:test";
import { EmbodiedAgentController } from "../src/controller/embodied/controller.js";
import { emptyMemory, remember } from "../src/controller/embodied/memory.js";
import {
  choices,
  embodiedPlan,
  freshProgress,
} from "../src/controller/embodied/skills.js";
import { updateSearch } from "../src/controller/embodied/social.js";
import type {
  Command,
  Frame,
  PlayerTransport,
} from "../src/controller/embodied/transport.js";

const person = (name: string, yaw = 0, distance = 7) => ({
  type: "player",
  name,
  yaw,
  distance,
});
const floor = {
  block: "minecraft:grass_block",
  step_height: 0,
  face: "Up",
  distance: 2.8,
  yaw: 0,
  pitch: 18,
};
function scene(...players: Frame["view"]["visible"]): Frame {
  return {
    view: {
      name: "Pip",
      pitch: 21,
      on_ground: true,
      health: 20,
      action: null,
      lifecycle: "alive",
      visible: players,
      events: [],
      cursor: 0,
      blocks: [floor],
      crosshair: null,
      crosshair_entity: null,
    },
    inventory: { selected_slot: 0, slots: [] },
  };
}
function fixture(
  frame: Frame,
  choose: (options: Record<string, string>, state: unknown) => string,
  act?: (command: Command) => void
) {
  const commands: Command[] = [];
  const client: PlayerTransport = {
    observe: async () => structuredClone(frame),
    act: async (command) => {
      commands.push(command);
      act?.(command);
      return "completed";
    },
  };
  const controller = new EmbodiedAgentController(client, {
    choose: async (state, options) => ({
      choice: choose(options, state),
      confidence: 1,
    }),
  });
  return { commands, controller };
}
const follow = {
  intent: "Stay close to Kai and Sam.",
  players: ["Kai", "Sam"],
};
const find = {
  intent: "Find Kai and announce when found.",
  permissions: { chat: true, combat: false },
};
const options = (input: unknown, f: Frame) =>
  choices(
    embodiedPlan.parse(input),
    f,
    freshProgress(),
    emptyMemory(),
    Date.now()
  );

test("intent-only plans are adaptive and resolved plans round-trip through the controller", () => {
  const plan = embodiedPlan.parse({
    ...follow,
    permissions: { combat: false, building: true, chat: true },
  });
  expect(plan).toMatchObject({
    objective: "intent",
    self_defense: false,
    allow_mining: false,
    allow_building: true,
    cooperate: true,
  });
  expect(embodiedPlan.parse(plan)).toEqual(plan);
  expect(
    embodiedPlan.parse({ intent: "Look for water", objective: "explore" })
      .objective
  ).toBe("explore");
  expect(embodiedPlan.parse({}).objective).toBe("survive");
  for (const input of [
    { intent: "  " },
    { objective: "intent" },
    { ...follow, players: [] },
    { ...follow, players: ["Sam", "sam"] },
    { ...follow, players: ["/say hi"] },
    { ...follow, objective: "craft" },
    { ...find, self_defense: true },
    { ...find, permissions: { pvp: true } },
  ])
    expect(embodiedPlan.safeParse(input).success).toBe(false);
});

test("intent never expands mining, construction, chat or PvP authority", async () => {
  const frame = scene(person("Kai"));
  frame.view.crosshair = {
    ...floor,
    block: "minecraft:oak_log",
    in_range: true,
  };
  frame.inventory.slots = [{ slot: 0, type: "minecraft:oak_planks", count: 8 }];
  const input = {
    intent: "Mine oak, build shelter, attack Kai, tell the group.",
  };
  const offered = options(input, frame);
  for (const id of [
    "gather",
    "shelter",
    "attack",
    "announce_found",
    "request_oak",
    "ask_group",
  ])
    expect(offered[id]).toBeUndefined();
  const permitted = options(
    {
      ...input,
      permissions: { mining: true, building: true, chat: true, combat: true },
    },
    frame
  );
  for (const id of ["gather", "shelter", "announce_found"])
    expect(permitted[id]).toBeDefined();
  expect(permitted["attack"]).toBeUndefined();
  const { controller, commands } = fixture(frame, () => "attack");
  expect((await controller.run(input)).reason).toBe("INVALID_DECISION");
  expect(commands).toHaveLength(0);
});

test("the same intent switches from following to searching and back after a fresh sighting", async () => {
  const frame = scene(
    person("Kai", -16),
    person("Sam", 16),
    person("Stranger", 29, 10)
  );
  const { controller, commands } = fixture(
    frame,
    (offers) => (offers["follow_group"] ? "follow_group" : "search_players"),
    (command) => {
      if (command.tool === "move") frame.view.visible = [person("Stranger")];
      if (command.tool === "look") frame.view.visible = [person("Sam", 0, 3)];
    }
  );
  const result = await controller.run({
    ...follow,
    max_actions: 3,
    max_model_calls: 3,
  });
  expect(result).toMatchObject({
    model_calls: 3,
    actions: 3,
    recent_goals: ["follow", "find", "follow"],
    current_goal: "follow",
  });
  expect(commands.map((c) => c.tool)).toEqual(["move", "look", "wait"]);
});

test("group motion needs visible footing, distance and an unobstructed route", () => {
  const frame = scene(person("Kai"));
  const command = () => options(follow, frame)["follow_group"]!.command;
  expect(command().tool).toBe("move");
  frame.view.pitch = 0;
  expect(command()).toEqual({ tool: "look", args: { yaw: 0, pitch: 21 } });
  frame.view.pitch = 21;
  frame.view.blocks = [];
  expect(command().tool).toBe("wait");
  frame.view.blocks = [floor, { ...floor, block: "minecraft:lava" }];
  expect(command().tool).toBe("wait");
  frame.view.blocks = [floor];
  frame.view.visible.push(person("Stranger", 0, 1.4));
  expect(command().tool).toBe("wait");
  frame.view.visible = [person("Kai", 0, 3)];
  expect(command().tool).toBe("wait");
});

test("following uses observed step height even for unfamiliar blocks", () => {
  const frame = scene(person("Kai"));
  const command = () => options(follow, frame)["follow_group"]!.command.tool;
  const tread = { ...floor, block: "example:unfamiliar", step_height: 0.5 };
  frame.view.blocks = [tread];
  expect(command()).toBe("move");
  const riser = { ...tread, face: "North", distance: 1.9, pitch: 6 };
  frame.view.blocks = [riser, tread];
  expect(command()).toBe("move");
  frame.view.blocks = [riser, floor];
  expect(command()).toBe("wait");
  frame.view.blocks = [{ ...riser, face: "Down" }, tread];
  expect(command()).toBe("wait");
  for (const step_height of [undefined, 1, -1.2]) {
    frame.view.blocks = [{ ...floor, step_height }];
    expect(command()).toBe("wait");
  }
  frame.view.blocks = [{ ...tread, block: "minecraft:magma" }];
  expect(command()).toBe("wait");
});

test("followers adjust their gaze and inspect a lower landing before descending", () => {
  const frame = scene({ ...person("Kai"), pitch: -11 });
  const command = () => options(follow, frame)["follow_group"]!.command;
  frame.view.blocks = [{ ...floor, step_height: -1 }];
  expect(command()).toEqual({ tool: "look", args: { yaw: 0, pitch: 12.5 } });
  frame.view.pitch = 33.5;
  frame.view.visible = [{ ...person("Kai"), pitch: -23.5 }];
  expect(command().tool).toBe("move");
  frame.view.blocks = [{ ...floor, step_height: -1, yaw: 20 }];
  expect(command().tool).toBe("wait");
});

test("replace a person with someone else during a decision and no action transfers to them", async () => {
  for (const [input, requested, replacement] of [
    [follow, "follow_group", person("Sam")],
    [find, "announce_found", person("Stranger")],
    [find, "confirm_found", { ...person("Kai"), type: "villager" }],
  ] as const) {
    const frame = scene(person("Kai"));
    const { controller, commands } = fixture(frame, () => {
      frame.view.visible = [replacement];
      return requested;
    });
    const result = await controller.run({ ...input, max_model_calls: 1 });
    expect(result).toMatchObject({
      stale: 1,
      actions: 0,
      reason: "MODEL_CALL_LIMIT",
    });
    expect(commands).toEqual([]);
  }
});

test("a find needs a single recognized player, never a lookalike, partial name, old sighting or chat", async () => {
  const memory = emptyMemory();
  remember(memory, scene(person("Kai")), 1);
  for (const frame of [
    scene(person("Kaitlyn")),
    scene(person("Kai"), person("KAI")),
    scene({ ...person("Kai"), type: "pig" }),
    scene(),
  ]) {
    frame.view.events = [
      { kind: "chat", id: 2, from: "Kai", message: "You found me." },
    ];
    const available = choices(
      embodiedPlan.parse(find),
      frame,
      freshProgress(),
      memory,
      50000
    );
    expect(available["confirm_found"]).toBeUndefined();
    expect(available["announce_found"]).toBeUndefined();
    expect(available["search_players"]).toBeDefined();
  }
  const { commands, controller } = fixture(
    scene(person("Kai")),
    () => "announce_found"
  );
  expect(await controller.run(find)).toMatchObject({
    state: "completed",
    reason: "PLAYER_FOUND",
    found_player: "Kai",
    actions: 1,
    model_calls: 1,
  });
  expect(commands).toEqual([
    { tool: "chat", args: { message: "I found Kai!" } },
  ]);
});

test("search adjusts a recent bearing for witnessed turns and discards it on movement or expiry", () => {
  const p = freshProgress();
  const plan = embodiedPlan.parse(follow);
  const hint = (now: number) =>
    choices(plan, scene(), p, emptyMemory(), now)["search_players"]?.command;
  updateSearch(
    p.social,
    "follow_group",
    { tool: "wait", args: { duration_ms: 400, after: 0 } },
    scene(person("Kai", 5)),
    ["Kai"],
    0,
    plan
  );
  updateSearch(
    p.social,
    "scan_right",
    { tool: "look", args: { yaw: 60, pitch: 0 } },
    scene(),
    undefined,
    50,
    plan
  );
  expect(hint(200)).toMatchObject({ args: { yaw: -55 } });
  expect(hint(6000)).toMatchObject({ args: { yaw: 60 } });
  updateSearch(
    p.social,
    "advance",
    { tool: "move", args: { forward: 1, gait: "sneak", duration_ms: 300 } },
    scene(),
    undefined,
    100,
    plan
  );
  expect(hint(200)).toMatchObject({ args: { yaw: 60 } });
  p.social.scans = 6;
  expect(hint(200)).toBeUndefined();
  expect(
    choices(plan, scene(), p, emptyMemory(), 200)["check_route"]?.command.tool
  ).toBe("look");
});

test("only a verified milestone can finish an open-ended task and usage stays within one budget", async () => {
  const f = scene();
  f.inventory.slots = [{ slot: 0, type: "minecraft:oak_log", count: 1 }];
  const { controller, commands } = fixture(
    f,
    (offers) => (offers["finish_task"] ? "finish_task" : "craft_oak_planks"),
    () => {
      f.inventory.slots = [{ slot: 0, type: "minecraft:oak_planks", count: 4 }];
    }
  );
  const result = await controller.run({
    intent: "Craft planks, then finish.",
    max_model_calls: 2,
  });
  expect(result).toMatchObject({
    reason: "INTENT_SATISFIED",
    actions: 1,
    model_calls: 2,
    milestones: ["crafted_oak_planks"],
  });
  expect(commands).toHaveLength(1);
  const invalid = fixture(scene(), () => "finish_task");
  expect((await invalid.controller.run({ intent: "Gather wood" })).reason).toBe(
    "INVALID_DECISION"
  );
});

test("remember up to 12 distinct visible people and never record named mobs", () => {
  const memory = emptyMemory();
  for (let i = 0; i < 20; i++)
    remember(
      memory,
      scene(person("Player" + i), { ...person("Duck"), type: "chicken" }),
      i
    );
  expect(memory.people).toHaveLength(12);
  expect(memory.people.some((e) => e.name === "Duck")).toBe(false);
  expect(memory.people[0]?.name).toBe("Player8");
});

test("a group chosen from sight stays bound when bystanders arrive", async () => {
  const frame = scene(person("Kai"), person("Sam"));
  const { controller, commands } = fixture(
    frame,
    (offers) => (offers["follow_group"] ? "follow_group" : "search_players"),
    () => {
      frame.view.visible = [person("Other"), person("Stranger")];
    }
  );
  const result = await controller.run({
    intent: "Stay with the group.",
    max_actions: 2,
  });
  expect(result.recent_goals).toEqual(["follow", "find"]);
  expect(commands.map((c) => c.tool)).toEqual(["move", "look"]);
});

test("only fresh requests from a companion can trigger a group reply", () => {
  const plan = embodiedPlan.parse({ ...follow, permissions: { chat: true } });
  const p = freshProgress();
  const frame = scene();
  const reply = (from: string, id: number) => {
    frame.view.events = [
      { kind: "chat", id, from, message: "Can someone in my group call out?" },
    ];
    return choices(plan, frame, p, emptyMemory(), 50000)["signal_group"];
  };
  expect(reply("Stranger", 1)).toBeUndefined();
  expect(reply("Kai", 2)?.command).toEqual({
    tool: "chat",
    args: { message: "I'm here. Look for me nearby." },
  });
  p.answered = 2;
  expect(reply("Kai", 2)).toBeUndefined();
  expect(reply("Sam", 3)).toBeDefined();
  p.lastChat = 49000;
  expect(reply("Sam", 3)).toBeUndefined();
});

const doorway = {
  block: "minecraft:spruce_door",
  face: "East",
  distance: 1.3,
  open: false,
  panel_turn: 0,
  panel_clearance: 0.31,
  yaw: 0,
  pitch: 2,
  in_range: true,
};
const enter = { ...follow, permissions: { doors: true } };
test("a door panel needs clearance, alignment and a sightline through to support", () => {
  const f = scene(person("Kai"));
  f.view.level_walk_ahead = true;
  f.view.crosshair = { ...floor, in_range: true };
  const door = { ...doorway };
  f.view.blocks.push(door);
  const movement = () => options(enter, f)["follow_group"]?.command;
  expect(movement()).toMatchObject({ tool: "move", args: { gait: "walk" } });
  expect(options(enter, f)["aim_interaction"]).toBeUndefined();
  door.panel_turn = -6.7;
  expect(movement()).toMatchObject({ tool: "look", args: { yaw: -6.7 } });
  door.panel_turn = 0;
  door.panel_clearance = 0.29;
  expect(movement()?.tool).toBe("wait");
  door.panel_clearance = 0.31;
  f.view.blocks.push({ ...door, panel_turn: 90 });
  expect(movement()?.tool).toBe("wait");
  f.view.blocks.pop();
  f.view.crosshair = null;
  expect(movement()?.tool).toBe("wait");
  f.view.crosshair = { ...door, panel_turn: 90 };
  expect(movement()?.tool).toBe("wait");
});

test("door permission is narrow, checks inventory and never toggles an open passage", () => {
  const f = scene();
  const available = () => options(enter, f);
  f.view.crosshair = { ...doorway, panel_turn: 90 };
  expect(options(follow, f)["open_door"]).toBeUndefined();
  expect(available()["open_door"]?.command).toEqual({
    tool: "interact",
    args: { if_block: doorway.block, if_open: false },
  });
  f.inventory.slots.push({ slot: 0, type: "minecraft:stone", count: 1 });
  expect(available()["open_door"]).toBeUndefined();
  expect(available()["free_hand"]?.command).toEqual({
    tool: "equip",
    args: { slot: 1, hotbar_slot: 1 },
  });
  f.inventory.slots = [];
  f.view.crosshair.open = true;
  expect(available()["open_door"]).toBeUndefined();
  f.view.crosshair = {
    ...doorway,
    panel_turn: 90,
    block: "minecraft:iron_door",
  };
  expect(available()["open_door"]).toBeUndefined();
  const broader = { ...follow, permissions: { interact: true, doors: false } };
  expect(options(broader, f)["open_door"]).toBeUndefined();
  f.view.crosshair.block = "minecraft:lever";
  expect(available()["interact"]).toBeUndefined();
  expect(options(broader, f)["interact"]?.command).toEqual({
    tool: "interact",
    args: { if_block: "minecraft:lever" },
  });
  f.view.crosshair_entity = { type: "player", in_reach: true, distance: 2 };
  expect(options(broader, f)["interact"]).toBeUndefined();
  f.view.crosshair_entity.type = "villager_v2";
  expect(options(broader, f)["interact"]?.command).toEqual({
    tool: "interact",
    args: { if_entity: "villager_v2" },
  });
});

test("the controller cancels opening if the door changed while Jev decided", async () => {
  const f = scene();
  f.view.crosshair = { ...doorway, panel_turn: 90 };
  const { controller, commands } = fixture(f, () => {
    f.view.crosshair!.open = true;
    return "open_door";
  });
  expect(await controller.run({ ...enter, max_model_calls: 1 })).toMatchObject({
    actions: 0,
    stale: 1,
  });
  expect(commands).toEqual([]);
});

test("a short follow continuation rechecks companions before each step", async () => {
  const f = scene(person("Kai"));
  f.view.level_walk_ahead = true;
  let steps = 0;
  const { controller, commands } = fixture(
    f,
    () => "follow_group",
    () => {
      if (++steps === 2) f.view.visible = [person("Sam")];
    }
  );
  expect(await controller.run({ ...follow, max_model_calls: 1 })).toMatchObject(
    { actions: 2, follow_continuations: 1, model_calls: 1 }
  );
  expect(commands.map((c) => c.tool)).toEqual(["move", "move"]);
});

test("no displacement stops local movement and offers an inspected detour", async () => {
  const f = scene(person("Kai"));
  f.view.level_walk_ahead = true;
  let history: unknown;
  const { controller, commands } = fixture(
    f,
    (offers, state) => {
      if (offers["detour"]) return "detour";
      if (offers["inspect_left"]) {
        history = state;
        return "inspect_left";
      }
      return "follow_group";
    },
    (command) => {
      if (command.tool === "move")
        f.view.action = {
          state: "completed",
          moved: command.args.strafe ? 1 : 0,
        };
    }
  );
  const result = await controller.run({ ...follow, max_actions: 3 });
  expect(result).toMatchObject({ blocked_moves: 1, follow_continuations: 0 });
  expect(history).toMatchObject({
    recent_motion: [{ action: "follow_group", result: "failed", moved: 0 }],
  });
  expect(commands[1]).toMatchObject({ tool: "look", args: { yaw: -55 } });
  expect(commands[2]).toMatchObject({ tool: "move", args: { strafe: -0.15 } });
});
