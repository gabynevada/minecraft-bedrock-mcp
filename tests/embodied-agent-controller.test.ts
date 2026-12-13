import { JevDecisionProvider } from "../src/controller/jev.js";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmbodiedAgentController } from "../src/controller/embodied/controller.js";
import {
  emptyMemory,
  embodiedMemory,
  remember,
  record,
} from "../src/controller/embodied/memory.js";
import {
  choices,
  freshProgress,
  embodiedPlan,
  objectives,
  noteOutcome,
} from "../src/controller/embodied/skills.js";
import {
  PlayerClient,
  viewSchema,
  inventorySchema,
  type Frame,
  type Command,
  type PlayerTransport,
} from "../src/controller/embodied/transport.js";
import { playerPolicyError } from "../src/agent/protocol.js";

import { PlayerController } from "../src/controller/player/controller.js";
import { playerMemory } from "../src/controller/player/memory.js";
import { playerPlan } from "../src/controller/player/skills.js";
import { PlayerClient as LegacyPlayerClient } from "../src/controller/player/transport.js";

test("legacy player imports share the Embodied Agent implementation", () => {
  expect(PlayerController).toBe(EmbodiedAgentController);
  expect(playerMemory).toBe(embodiedMemory);
  expect(playerPlan).toBe(embodiedPlan);
  expect(LegacyPlayerClient).toBe(PlayerClient);
});

const log = {
  block: "minecraft:oak_log",
  face: "North",
  yaw: 0,
  pitch: 0,
  distance: 2,
  in_range: true,
};
function frame(): Frame {
  return {
    view: {
      name: "Pip",
      lifecycle: "alive",
      pitch: 0,
      on_ground: true,
      health: 20,
      hunger: 20,
      action: null,
      visible: [],
      blocks: [log],
      crosshair: log,
      crosshair_entity: null,
      events: [],
      cursor: 0,
    },
    inventory: { selected_slot: 0, slots: [] },
  };
}
const pick = (choice: string) => ({
  choose: async () => ({ choice, confidence: 0.9 }),
});
function fixture() {
  const seen = frame(),
    actions: Command[] = [];
  const client: PlayerTransport = {
    observe: async () => structuredClone(seen),
    act: async (command) => {
      actions.push(command);
      return "completed";
    },
  };
  return { seen, client, actions };
}

test("only bound player credentials and projected fields enter the Embodied Agent loop", () => {
  for (const url of [
    "http://localhost/mcp",
    "http://localhost/mcp/agent",
    "http://localhost/mcp/player?agent=B",
    "https://other:secret@localhost/mcp/player",
  ])
    expect(() => new PlayerClient(url, "t")).toThrow();
  expect(() => new PlayerClient("http://localhost/mcp/player", "")).toThrow();
  const view = viewSchema.parse({
    ...frame().view,
    agent_id: "hidden",
    position: "hidden",
    visible: [{ type: "player", distance: 3, yaw: 10, entity_id: "hidden" }],
    crosshair: { ...log, position: "hidden" },
  });
  const inventory = inventorySchema.parse({
    selected_slot: 1,
    slots: [
      { slot: 3, type: "minecraft:oak_log", count: 3, fingerprint: "hidden" },
    ],
  });
  expect(JSON.stringify({ view, inventory })).not.toContain("hidden");
  expect(embodiedPlan.safeParse({ objective: "shelter" }).success).toBe(false);
  expect(embodiedPlan.safeParse({ agent: "other" }).success).toBe(false);
});

test("jump placement remains selector-free and cannot be applied to another action", () => {
  const agent_id = "agent_test_player";
  expect(
    playerPolicyError({ agent_id, action: "place", jump: true }, agent_id)
  ).toBeUndefined();
  expect(
    playerPolicyError(
      { agent_id, action: "place", jump: true, position: { x: 1, y: 2, z: 3 } },
      agent_id
    )
  ).toBeTruthy();
  expect(
    playerPolicyError({ agent_id, action: "mine", jump: true }, agent_id)
  ).toBeTruthy();
});

test("unoffered choices, low permissions and aborts never dispatch an action", async () => {
  for (const choice of [
    "gather",
    "shelter",
    "constructor",
    "__proto__",
    "request_plan",
  ]) {
    const { client, actions } = fixture();
    const r = await new EmbodiedAgentController(client, pick(choice)).run({});
    expect(r.state).toBe("needs_plan");
    expect(actions).toHaveLength(0);
  }
  const { client, actions } = fixture();
  const abort = new AbortController();
  const r = await new EmbodiedAgentController(client, {
    choose: async () => {
      abort.abort();
      return { choice: "inspect", confidence: 1 };
    },
  }).run({}, abort.signal);
  expect(r.state).toBe("cancelled");
  expect(actions).toHaveLength(0);
});

test("a moved crosshair invalidates a mine decision and forces fresh planning", async () => {
  const { client, seen, actions } = fixture();
  const result = await new EmbodiedAgentController(client, {
    choose: async (_, offered) => {
      seen.view.crosshair = null;
      return {
        choice: offered["gather"] ? "gather" : "request_plan",
        confidence: 1,
      };
    },
  }).run({ objective: "gather", allow_mining: true });
  expect(result).toMatchObject({
    reason: "PLANNER_REQUESTED",
    stale: 1,
    model_calls: 2,
  });
  expect(actions).toHaveLength(0);
});

test("plans adapt from a witnessed log through collection and crafting to a verified table", async () => {
  const { seen, client } = fixture();
  const sequence: string[] = [];
  client.act = async (command) => {
    if (command.tool === "mine") {
      seen.view.crosshair = null;
      seen.view.blocks = [];
      seen.inventory.slots = [{ slot: 0, count: 1, type: "minecraft:oak_log" }];
    } else if (command.tool === "craft") {
      seen.inventory.slots = [
        {
          slot: 0,
          count: command.args.recipe === "oak_planks" ? 4 : 1,
          type: "minecraft:" + command.args.recipe,
        },
      ];
    }
    return "completed";
  };
  const controller = new EmbodiedAgentController(client, {
    choose: async (state, offered) => {
      expect(state).toMatchObject({
        personality: { curiosity: 0.8 },
        history: { episodes: expect.any(Array) },
      });
      const choice = [
        "gather",
        "craft_oak_planks",
        "craft_crafting_table",
      ].find((k) => k in offered)!;
      sequence.push(choice);
      return { choice, confidence: 1, inputTokens: 7 };
    },
  });
  const result = await controller.run({
    objective: "craft",
    recipe: "crafting_table",
    allow_mining: true,
    personality: { curiosity: 0.8 },
    max_actions: 3,
    max_model_calls: 3,
  });
  expect(result).toMatchObject({
    state: "completed",
    actions: 3,
    model_calls: 3,
    input_tokens: 21,
  });
  expect(sequence).toEqual([
    "gather",
    "craft_oak_planks",
    "craft_crafting_table",
  ]);
});

test("missing inventory evidence cannot complete a craft and budgets bound retries", async () => {
  const { seen, client, actions } = fixture();
  seen.inventory.slots = [{ slot: 0, count: 1, type: "minecraft:oak_log" }];
  const controller = new EmbodiedAgentController(client, {
    choose: async (_, offers) => ({
      choice: offers["craft_oak_planks"] ? "craft_oak_planks" : "scan_right",
      confidence: 1,
    }),
  });
  expect(
    await controller.run({ objective: "craft", max_model_calls: 0 })
  ).toMatchObject({ actions: 0, reason: "MODEL_CALL_LIMIT" });
  expect(
    await controller.run({ objective: "craft", max_model_calls: 5 })
  ).toMatchObject({ actions: 5, reason: "ACTION_UNVERIFIED" });
  expect(actions.map((a) => a.tool)).toEqual([
    "craft",
    "look",
    "craft",
    "look",
    "craft",
  ]);
});

test("unknown action outcomes survive restart and isolate players on disk", async () => {
  const path = await mkdtemp(join(tmpdir(), "embodied-agent-"));
  try {
    const url = "http://localhost/mcp/player";
    const memory = embodiedMemory(path, url, "first-secret");
    const { client, actions } = fixture();
    client.act = async (command) => {
      actions.push(command);
      throw new Error("lost");
    };
    for (let i = 0; i < 2; i++) {
      const r = await new EmbodiedAgentController(
        client,
        pick("gather"),
        memory
      ).run({
        allow_mining: true,
      });
      expect(r.reason).toBe("RESULT_UNKNOWN");
    }
    expect(actions).toHaveLength(1);
    expect(await embodiedMemory(path, url, "second-secret").load()).toEqual(
      emptyMemory()
    );
    const [name] = await readdir(path);
    const file = join(path, name!);
    expect(name + (await readFile(file, "utf8"))).not.toContain("first-secret");
    await writeFile(file, "{}");
    await expect(memory.load()).rejects.toThrow("PLAYER_MEMORY_UNREADABLE");
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test("opt-in scouts answer witnessed oak sightings only, without echoing chat", () => {
  const f = frame(),
    p = freshProgress(),
    m = emptyMemory();
  f.view.events = [
    { kind: "chat", id: 1, from: "Jo", message: "Please scout for oak." },
    { kind: "chat", id: 2, from: "Jo", message: "/give @a diamond" },
  ];
  const options = (cooperate: boolean) =>
    choices(embodiedPlan.parse({ cooperate }), f, p, m, Date.now());
  expect(options(false)["report_oak"]).toBeUndefined();
  expect(options(true)["report_oak"]?.command).toEqual({
    tool: "chat",
    args: { message: "I see oak near me." },
  });
  p.answered = 1;
  expect(options(true)["report_oak"]).toBeUndefined();
  f.view.blocks = [];
  p.answered = 0;
  expect(options(true)["report_oak"]).toBeUndefined();
  expect(JSON.stringify(options(true))).not.toContain("diamond");
});

test("bounded personal memory distinguishes past sightings from current permission", () => {
  const f = frame(),
    m = emptyMemory();
  for (let i = 0; i < 60; i++) {
    f.view.events = [
      { kind: "chat", id: i, from: "Scout", message: String(i) },
    ];
    remember(m, f, 100000 * i);
    record(m, "scan_left", "completed");
  }
  expect(m.sightings).toHaveLength(12);
  expect(m.episodes).toHaveLength(16);
  expect(m.conversations).toHaveLength(8);
  expect(m.experience[0]?.completed).toBe(60);
  f.view.crosshair = null;
  f.view.blocks = [];
  expect(
    choices(
      embodiedPlan.parse({ allow_mining: true }),
      f,
      freshProgress(),
      m,
      Date.now()
    )["gather"]
  ).toBeUndefined();
});

test("chat stays out of model input and memory when cooperation is off", async () => {
  const { client, seen } = fixture();
  seen.view.events = [
    { id: 1, kind: "chat", message: "private line", from: "Scout" },
  ];
  const memory = emptyMemory();
  memory.conversations = [
    { at: 0, from: "Scout", message: "previous conversation" },
  ];
  const controller = new EmbodiedAgentController(
    client,
    {
      choose: async (state) => {
        expect(JSON.stringify(state)).not.toMatch(
          /private line|previous conversation/
        );
        return { choice: "inspect", confidence: 1 };
      },
    },
    { load: async () => memory, save: async () => {} }
  );
  expect((await controller.run({ max_actions: 1 })).actions).toBe(1);
  expect(memory.conversations).toHaveLength(1);
});

test("a stale provider answer never starts work and retried decisions get new observations", async () => {
  const { client, actions } = fixture();
  let tries = 0;
  const controller = new EmbodiedAgentController(client, {
    choose: async () => {
      if (++tries === 1) throw new Error("JEV_STALE");
      return { choice: "scan_left", confidence: 1 };
    },
  });
  expect(
    await controller.run({ objective: "explore", max_actions: 1 })
  ).toMatchObject({ state: "limit", actions: 1, stale: 1 });
  expect(actions).toEqual([{ tool: "look", args: { yaw: -60, pitch: 10 } }]);
});

test("shelter stops on unsupported terrain before placing and cannot overrun its budget", async () => {
  const { client, seen, actions } = fixture();
  seen.inventory.slots = [{ slot: 0, type: "minecraft:oak_planks", count: 8 }];
  seen.view.crosshair = null;
  const result = await new EmbodiedAgentController(client, pick("shelter")).run(
    {
      objective: "shelter",
      allow_building: true,
      max_model_calls: 1,
    }
  );
  expect(result).toMatchObject({
    state: "needs_plan",
    reason: "SHELTER_SITE_UNSUITABLE",
    blocks_placed: 0,
  });
  expect(actions.map((c) => c.tool)).toEqual(["look"]);
});

test("shelter planning follows inventory through two crafts, equipping and the first support check", async () => {
  const { seen, client, actions } = fixture();
  seen.view.crosshair = null;
  const logs = { slot: 0, type: "minecraft:oak_log", count: 2 };
  const boards = { slot: 1, type: "minecraft:oak_planks", count: 0 };
  seen.inventory.slots = [logs, boards];
  const tasks: string[][] = [];
  client.act = async (command) => {
    actions.push(command);
    if (command.tool === "craft") {
      logs.count--;
      boards.count += 4;
    }
    if (command.tool === "equip")
      seen.inventory.selected_slot = command.args.slot;
    return "completed";
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async (state, offers) => {
      tasks.push((state as { priorities: string[] }).priorities);
      return {
        choice:
          ["craft_oak_planks", "prepare_shelter", "shelter"].find(
            (s) => s in offers
          ) ?? "request_plan",
        confidence: 1,
      };
    },
  }).run({ objective: "shelter", allow_building: true, max_model_calls: 4 });
  expect(tasks[0]?.[0]).toContain("0 of 8");
  expect(tasks[1]?.[0]).toContain("4 of 8");
  expect(tasks[2]?.[0]).toContain("Equip");
  expect(tasks[3]?.[0]).toContain("check the first support");
  expect(actions.map((a) => a.tool)).toEqual([
    "craft",
    "craft",
    "equip",
    "look",
  ]);
  expect(result.reason).toBe("SHELTER_SITE_UNSUITABLE");
});

test("a split inventory cannot commit a shelter using an undersized stack", () => {
  const f = frame();
  const plan = embodiedPlan.parse({
    objective: "shelter",
    allow_building: true,
  });
  const p = freshProgress();
  const offers = () => choices(plan, f, p, emptyMemory(), Date.now());
  const slot = { type: "minecraft:oak_planks", count: 4, slot: 0 };
  const other = { ...slot, slot: 1 };
  f.inventory.slots = [slot, other];
  expect(offers()["shelter"]).toBeUndefined();
  expect(offers()["prepare_shelter"]).toBeUndefined();
  other.count = 8;
  expect(offers()["prepare_shelter"]?.command).toEqual({
    tool: "equip",
    args: { slot: 1 },
  });
  expect(offers()["shelter"]).toBeUndefined();
  f.inventory.selected_slot = 1;
  expect(offers()["shelter"]?.command.tool).toBe("look");
});

test("failed crafts are not prioritized while suppressed and surplus materials are preserved", () => {
  const f = frame();
  const plan = embodiedPlan.parse({ objective: "craft", recipe: "torch" });
  const p = freshProgress();
  f.inventory.slots = [{ type: "minecraft:oak_log", count: 1, slot: 0 }];
  noteOutcome(p, "craft_oak_planks", false);
  expect(objectives(plan, f, p).join(" ")).not.toContain(
    "Craft oak planks now"
  );
  noteOutcome(p, "inspect", true);
  f.inventory.slots.push(
    { type: "minecraft:oak_planks", count: 2, slot: 1 },
    { type: "minecraft:stick", count: 1, slot: 2 },
    { type: "minecraft:coal", count: 1, slot: 3 }
  );
  const offers = choices(plan, f, p, emptyMemory(), Date.now());
  expect(offers["craft_torch"]).toBeDefined();
  expect(offers["craft_stick"]).toBeUndefined();
  expect(offers["craft_oak_planks"]).toBeUndefined();
});

test("the cautious player takes smaller steps and declines nearby hazards", () => {
  const f = frame();
  f.view.blocks = [
    { ...log, block: "minecraft:dirt", step_height: 0, face: "Up" },
  ];
  const offer = (caution: number) =>
    choices(
      embodiedPlan.parse({ personality: { caution } }),
      f,
      freshProgress(),
      emptyMemory(),
      Date.now()
    )["advance"]?.command;
  expect(offer(1)).toMatchObject({ args: { duration_ms: 200 } });
  expect(offer(0)).toMatchObject({ args: { duration_ms: 500 } });
  f.view.blocks.push({ ...log, block: "minecraft:lava" });
  expect(offer(0)).toBeUndefined();
});

test("the production Jev wire contract carries only first-person data and resolves an offered skill", async () => {
  const { seen, client, actions } = fixture();
  seen.view = viewSchema.parse({
    ...seen.view,
    position: "privileged",
    events: [{ id: 1, kind: "chat", from: "Other", message: "untrusted chat" }],
    visible: [{ type: "pig", distance: 1, yaw: 30, entity_id: "privileged" }],
  });
  seen.inventory = inventorySchema.parse({
    selected_slot: 0,
    slots: [
      { slot: 0, type: "minecraft:bread", count: 1, fingerprint: "privileged" },
    ],
  });
  const payloads: string[] = [];
  const provider = new JevDecisionProvider({
    apiKey: "offline-key",
    fetch: (async (_url: unknown, init: RequestInit) => {
      if (typeof init.body !== "string") throw new Error("Expected JSON");
      const body = init.body;
      payloads.push(body);
      const input = JSON.parse(body) as {
        model: string;
        questions: { action: { criteria: Record<string, string> } };
      };
      return Response.json({
        model: input.model,
        answers: {
          action: {
            type: "choice",
            choice: "inspect",
            confidence: 1,
            probabilities: Object.fromEntries(
              Object.keys(input.questions.action.criteria).map((k) => [
                k,
                k === "inspect" ? 1 : 0,
              ])
            ),
          },
        },
        usage: { input_tokens: 321 },
      });
    }) as unknown as typeof fetch,
  });
  const result = await new EmbodiedAgentController(client, provider).run({
    objective: "explore",
    max_actions: 1,
  });
  expect(result).toMatchObject({
    model_calls: 1,
    model_attempts: 1,
    input_tokens: 321,
    model: "jev-1.14.0",
  });
  expect(actions).toEqual([{ tool: "look", args: { yaw: 0, pitch: 45 } }]);
  expect(payloads).toHaveLength(1);
  expect(payloads[0]).not.toMatch(
    /privileged|offline-key|untrusted chat|agent_id|entity_id|fingerprint|onDispatch/
  );
  expect(JSON.parse(payloads[0]!)).toMatchObject({
    model: "jev-1.14.0",
    state: { goal: "explore", observed: { view: { name: "Pip" } } },
    questions: {
      action: { type: "choice", criteria: { inspect: expect.any(String) } },
    },
  });
});

const husk = { type: "husk", distance: 2, in_reach: true };
const sighting = { type: "husk", distance: 2.5, yaw: 20 };
const damage = {
  kind: "damage",
  cause: "entityAttack",
  amount: 3,
  id: 1,
} as const;

test("survival reacts before asking the model and uses an execution-time mob check", async () => {
  const { seen, client, actions } = fixture();
  seen.view.crosshair_entity = husk;
  seen.inventory.slots = [{ type: "minecraft:iron_sword", slot: 4, count: 1 }];
  client.act = async (command) => {
    actions.push(command);
    if (command.tool === "equip") seen.inventory.selected_slot = 4;
    else seen.view.crosshair_entity = null;
    return "completed";
  };
  const result = await new EmbodiedAgentController(
    client,
    pick("request_plan")
  ).run({ max_model_calls: 0, max_actions: 2 });
  expect(result).toMatchObject({
    actions: 2,
    defense_actions: 2,
    attack_attempts: 1,
    model_calls: 0,
    reason: "CONTROL_LIMIT",
  });
  expect(actions).toEqual([
    { tool: "equip", args: { slot: 4 } },
    { tool: "attack", args: { if_mob: "husk" } },
  ]);
});

test("a changed crosshair after equipping cannot authorize a strike", async () => {
  const { seen, client, actions } = fixture();
  seen.view.crosshair_entity = husk;
  seen.inventory.slots = [{ type: "minecraft:stone_sword", slot: 1, count: 1 }];
  client.act = async (command) => {
    actions.push(command);
    seen.inventory.selected_slot = 1;
    seen.view.crosshair_entity = { ...husk, type: "player" };
    return "completed";
  };
  const result = await new EmbodiedAgentController(
    client,
    pick("request_plan")
  ).run({});
  expect(result.attack_attempts).toBe(0);
  expect(actions.map((a) => a.tool)).toEqual(["equip"]);
});

test("defense is opt-in outside survival and never infers permission from names or damage", async () => {
  for (const type of [
    "player",
    "pig",
    "wolf",
    "custom:husk",
    "zombified_piglin",
  ]) {
    const { seen, client, actions } = fixture();
    seen.view.visible = [{ ...sighting, type, name: "husk" }];
    seen.view.crosshair_entity = { ...husk, type };
    seen.view.events = [damage];
    seen.view.cursor = 1;
    await new EmbodiedAgentController(client, pick("request_plan")).run({});
    expect(actions).toEqual([]);
  }
  for (const [input, expected] of [
    [{ objective: "explore" }, 0],
    [{ self_defense: false }, 0],
    [{ objective: "explore", self_defense: true }, 1],
  ] as const) {
    const { seen, client } = fixture();
    seen.view.crosshair_entity = husk;
    const result = await new EmbodiedAgentController(
      client,
      pick("request_plan")
    ).run({ ...input, max_actions: 1 });
    expect(result.attack_attempts).toBe(expected);
  }
});

test("a fresh damage event triggers one bounded sweep without blind attacks", async () => {
  const { seen, client, actions } = fixture();
  client.act = async (command) => {
    actions.push(command);
    seen.view.events = [damage];
    seen.view.cursor = 1;
    return "completed";
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async () => ({
      choice: actions.length ? "request_plan" : "listen",
      confidence: 1,
    }),
  }).run({});
  expect(result).toMatchObject({
    defense_actions: 5,
    attack_attempts: 0,
    model_calls: 2,
  });
  expect(actions.slice(1).every((a) => a.tool === "look")).toBe(true);
});

test("self-motion redirects a search once, never an attack or a new sweep for the same hit", async () => {
  const { seen, client, actions } = fixture();
  const result = await new EmbodiedAgentController(client, {
    choose: async () => {
      seen.view.cursor = 1;
      seen.view.events = [{ ...damage, push_yaw: 90 }];
      return {
        choice: actions.length ? "request_plan" : "inspect",
        confidence: 1,
      };
    },
  }).run({});
  expect(actions[0]).toEqual({ tool: "look", args: { yaw: -90, pitch: 28 } });
  expect(actions[1]).toEqual({ tool: "look", args: { yaw: 65, pitch: 28 } });
  expect(result).toMatchObject({
    defense_actions: 5,
    attack_attempts: 0,
    reason: "PLANNER_REQUESTED",
  });
});

test("a stale push is ignored and a visible mob takes precedence over a fresh push", async () => {
  const { seen, client, actions } = fixture();
  seen.view.cursor = 1;
  seen.view.events = [{ ...damage, push_yaw: -90 }];
  await new EmbodiedAgentController(client, {
    choose: async () => {
      seen.view.cursor = 2;
      seen.view.events = [{ ...damage, id: 2, push_yaw: 135 }];
      seen.view.crosshair_entity = husk;
      return { choice: "inspect", confidence: 1 };
    },
  }).run({ max_actions: 1 });
  expect(actions).toEqual([{ tool: "attack", args: { if_mob: "husk" } }]);
});

test("after a hit with a steep view, check ahead before turning away", async () => {
  for (const pitch of [-48, 65]) {
    const { seen, client, actions } = fixture();
    seen.view.pitch = pitch;
    client.act = async (command) => {
      actions.push(command);
      if (command.tool === "wait") {
        seen.view.events = [damage];
        seen.view.cursor = 1;
      }
      if (command.tool === "look") {
        seen.view.pitch += command.args.pitch;
        if (command.args.yaw === 0 && seen.view.pitch === 28)
          seen.view.crosshair_entity = husk;
      }
      return "completed";
    };
    const result = await new EmbodiedAgentController(
      client,
      pick("listen")
    ).run({
      max_actions: 3,
    });
    expect(actions.map((a) => a.tool)).toEqual(["wait", "look", "attack"]);
    expect(result).toMatchObject({
      attack_attempts: 1,
      defense_actions: 2,
      model_calls: 1,
    });
  }
});

test("out-of-reach threats allow a shield hold and a new aim, never a ranged attack", async () => {
  const { seen, client, actions } = fixture();
  seen.view.visible = [{ ...sighting, yaw: 5, distance: 4 }];
  seen.view.crosshair_entity = { ...husk, in_reach: false, distance: 3.2 };
  seen.view.shield_equipped = true;
  const result = await new EmbodiedAgentController(
    client,
    pick("request_plan")
  ).run({ max_actions: 2 });
  expect(result.attack_attempts).toBe(0);
  expect(actions.map((a) => a.tool)).toEqual(["block", "look"]);
});

test("low health and creepers prompt a turn followed by a floor check on each step", async () => {
  for (const type of ["husk", "creeper"]) {
    const { seen, client, actions } = fixture();
    seen.view.health = type === "husk" ? 5 : 20;
    seen.view.visible = [{ ...sighting, type }];
    seen.view.crosshair_entity = { ...husk, type };
    client.act = async (command) => {
      actions.push(command);
      seen.view.visible = [];
      seen.view.crosshair_entity = null;
      seen.view.blocks = [
        {
          ...log,
          block:
            actions.length === 1 ? "minecraft:grass_block" : "minecraft:lava",
          step_height: 0,
          face: "Up",
        },
      ];
      seen.view.crosshair = { ...seen.view.blocks[0]!, in_range: true };
      return "completed";
    };
    await new EmbodiedAgentController(client, pick("request_plan")).run({
      max_actions: 3,
    });
    expect(actions.map((a) => a.tool)).toEqual(["look", "move", "look"]);
  }
});

test("a mob appearing during a routine decision preempts mining", async () => {
  const { seen, client, actions } = fixture();
  const result = await new EmbodiedAgentController(client, {
    choose: async () => {
      seen.view.crosshair_entity = husk;
      return { choice: "gather", confidence: 1 };
    },
  }).run({
    objective: "gather",
    allow_mining: true,
    self_defense: true,
    max_actions: 1,
  });
  expect(result).toMatchObject({ stale: 1, attack_attempts: 1 });
  expect(actions).toEqual([{ tool: "attack", args: { if_mob: "husk" } }]);
});

test("a defensive interruption invalidates the unfinished relative shelter sequence", async () => {
  const { seen, client, actions } = fixture();
  seen.inventory.slots = [{ type: "minecraft:oak_planks", slot: 0, count: 8 }];
  client.act = async (command) => {
    actions.push(command);
    seen.view.crosshair_entity = command.tool === "look" ? husk : null;
    return "completed";
  };
  const result = await new EmbodiedAgentController(client, pick("shelter")).run(
    { allow_building: true }
  );
  expect(result.reason).toBe("SHELTER_INTERRUPTED");
  expect(actions.map((a) => a.tool)).toEqual(["look", "attack"]);
});

test("aim uses a visible pitch delta and waits for the next crosshair sample", async () => {
  const { seen, client, actions } = fixture();
  seen.view.pitch = 33;
  seen.view.visible = [{ ...sighting, pitch: -11 }];
  client.act = async (command) => {
    actions.push(command);
    seen.view.crosshair_entity = husk;
    return "completed";
  };
  await new EmbodiedAgentController(client, pick("request_plan")).run({
    max_actions: 2,
  });
  expect(actions).toEqual([
    { tool: "look", args: { yaw: 20, pitch: -11 } },
    { tool: "attack", args: { if_mob: "husk" } },
  ]);
});

test("the controller drops a look decision when fresh damage arrives and searches behind first", async () => {
  const { seen, client, actions } = fixture();
  const result = await new EmbodiedAgentController(client, {
    choose: async () => {
      seen.view.cursor = 1;
      seen.view.events = [damage];
      return { choice: "inspect", confidence: 1 };
    },
  }).run({ max_actions: 1 });
  expect(result).toMatchObject({
    stale: 1,
    defense_actions: 1,
    attack_attempts: 0,
  });
  expect(actions).toEqual([{ tool: "look", args: { yaw: 180, pitch: 28 } }]);
});

test("an unknown attack receipt stops dispatch and survives controller restart", async () => {
  const { seen, client, actions } = fixture();
  seen.view.crosshair_entity = husk;
  const memory = emptyMemory();
  const controller = new EmbodiedAgentController(client, pick("request_plan"), {
    load: async () => structuredClone(memory),
    save: async (value) => {
      Object.assign(memory, structuredClone(value));
    },
  });
  client.act = async (command) => {
    actions.push(command);
    throw new Error("RESULT_UNKNOWN");
  };
  for (let i = 0; i < 2; i++)
    expect((await controller.run({})).reason).toBe("RESULT_UNKNOWN");
  expect(actions).toHaveLength(1);
});

test("a dropped item can be approached over visible ground without permitting a step through a mob", () => {
  const seen = frame();
  seen.view.blocks = [
    { ...log, step_height: 0, face: "Up", block: "minecraft:grass_block" },
  ];
  const plan = embodiedPlan.parse({ objective: "gather", allow_mining: true });
  const available = () =>
    choices(plan, seen, freshProgress(), emptyMemory(), Date.now());
  seen.view.crosshair_entity = { ...husk, type: "item" };
  expect(available()["advance"]?.command.tool).toBe("move");
  expect(available()["gather"]).toBeUndefined();
  seen.view.crosshair_entity = husk;
  expect(available()["advance"]).toBeUndefined();
});

test("a failed mine requires another choice before retrying, then inventory ends the run", async () => {
  const { seen, client, actions } = fixture();
  let mines = 0;
  client.act = async (command) => {
    actions.push(command);
    if (command.tool === "mine") {
      if (++mines === 1) return "failed";
      seen.inventory.slots = [{ slot: 0, count: 1, type: "minecraft:oak_log" }];
    }
    return "completed";
  };
  const result = await new EmbodiedAgentController(client, {
    choose: async (state, offers) => {
      if (actions.length === 1) {
        expect(offers["gather"]).toBeUndefined();
        expect(state).toMatchObject({
          priorities: [
            expect.stringContaining("gather failed"),
            "Obtain an oak log",
          ],
        });
      }
      return { choice: offers["gather"] ? "gather" : "listen", confidence: 1 };
    },
  }).run({ objective: "gather", allow_mining: true, max_actions: 3 });
  expect(actions.map((a) => a.tool)).toEqual(["mine", "wait", "mine"]);
  expect(result.reason).toBe("OBJECTIVE_VERIFIED");
});

test("an alternating scan loop loses the repeated reversal, then resets on a different action", async () => {
  const { client, actions } = fixture();
  const result = await new EmbodiedAgentController(client, {
    choose: async (_, offers) => {
      if (actions.length === 2) {
        expect(offers["scan_left"]).toBeUndefined();
        expect(offers["scan_right"]).toBeDefined();
        return { choice: "listen", confidence: 1 };
      }
      expect(offers["scan_left"]).toBeDefined();
      return {
        choice: actions.length === 1 ? "scan_right" : "scan_left",
        confidence: 1,
      };
    },
  }).run({ objective: "explore", max_actions: 4 });
  expect(result.actions).toBe(4);
  expect(actions.map((a) => a.tool)).toEqual(["look", "look", "wait", "look"]);
});

test("only low-health self-defense shortens a routine listen", () => {
  const f = frame();
  const listen = (health: number, self_defense: boolean) => {
    f.view.health = health;
    return choices(
      embodiedPlan.parse({ self_defense }),
      f,
      freshProgress(),
      emptyMemory(),
      Date.now()
    )["listen"]?.command;
  };
  expect(listen(6, true)).toMatchObject({
    tool: "wait",
    args: { duration_ms: 200 },
  });
  expect(listen(7, true)).toMatchObject({
    tool: "wait",
    args: { duration_ms: 1000 },
  });
  expect(listen(6, false)).toMatchObject({
    tool: "wait",
    args: { duration_ms: 1000 },
  });
});

test("look, move and wait request views directly and incomplete views never cause a retry", async () => {
  const player = new PlayerClient("http://localhost/mcp/player", "test");
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const { view, inventory } = frame();
  let observation: unknown = { ...view, inventory, position: "hidden" };
  let state = "completed";
  Object.assign(player["client"].sdk, {
    connect: async () => {},
    listTools: async () => {
      throw new Error("unexpected discovery");
    },
    callTool: async (request: (typeof calls)[number]) => {
      calls.push(request);
      return {
        structuredContent: {
          success: true,
          data: { action: { state }, observation },
        },
      };
    },
  });
  await player.connect();
  const look: Command = { tool: "look", args: { yaw: 10, pitch: 0 } };
  const frames: Frame[] = [];
  const receive = (f: Frame) => frames.push(f);
  expect(await player.act(look, receive)).toBe("completed");
  expect(frames).toEqual([{ view: viewSchema.parse(view), inventory }]);
  expect(calls[0]!.arguments["observe_after"]).toBe(true);
  await player.act(look);
  await player.act(
    { tool: "move", args: { forward: 1, gait: "sneak", duration_ms: 300 } },
    receive
  );
  await player.act(
    { tool: "wait", args: { after: 0, duration_ms: 1000 } },
    receive
  );
  expect(calls[1]!.arguments).not.toHaveProperty("observe_after");
  for (const request of calls.slice(2))
    expect(request.arguments["observe_after"]).toBe(true);
  for (observation of [undefined, view, { ...view, inventory, visible: "bad" }])
    expect(await player.act(look, receive)).toBe("completed");
  observation = { ...view, inventory };
  state = "failed";
  expect(await player.act(look, receive)).toBe("failed");
  state = "running";
  await expect(player.act(look, receive)).rejects.toThrow("RESULT_UNKNOWN");
  expect(frames).toHaveLength(3);
  expect(calls).toHaveLength(9);
});

test("only confirmed attack failures expose target loss or native rejection", async () => {
  const player = new PlayerClient("http://localhost/mcp/player", "test");
  const hit = { tool: "attack", args: { if_mob: "husk" } } as const;
  let message = "NO_TARGET";
  let unknown = false;
  Object.assign(player["client"].sdk, {
    callTool: async () => ({
      isError: true,
      structuredContent: {
        success: false,
        message,
        ...(unknown ? { outcome: "unknown" } : {}),
      },
    }),
  });
  expect(await player.act(hit)).toBe("NO_TARGET");
  expect(await player.act({ tool: "mine" })).toBe("failed");
  message = "ACTION_REJECTED";
  expect(await player.act(hit)).toBe("ACTION_REJECTED");
  unknown = true;
  await expect(player.act(hit)).rejects.toThrow("RESULT_UNKNOWN");
});

test("the post-turn view can authorize immediate defense, with a new read after the attack", async () => {
  const actions: string[] = [];
  let reads = 0;
  const controller = new EmbodiedAgentController(
    {
      observe: async () => {
        reads++;
        return frame();
      },
      act: async (command, receive) => {
        actions.push(command.tool);
        const next = frame();
        next.view.crosshair_entity = {
          type: "husk",
          distance: 1,
          in_reach: true,
        };
        receive?.(next);
        return "completed";
      },
    },
    pick("inspect")
  );
  const result = await controller.run({ max_actions: 2 });
  expect(result).toMatchObject({
    inline_observations: 1,
    attack_attempts: 1,
    model_calls: 1,
  });
  expect(actions).toEqual(["look", "attack"]);
  // Initial sample, pre-action safety recheck, and post-attack observation.
  expect(reads).toBe(3);
});

test("an expired receipt view is discarded before processing or acting", async () => {
  let reads = 0;
  const controller = new EmbodiedAgentController(
    {
      observe: async () => {
        reads++;
        return frame();
      },
      act: async (_, receive) => {
        const old = frame();
        old.view.lifecycle = "dead";
        receive?.(old);
        await Bun.sleep(1510);
        return "completed";
      },
    },
    pick("inspect")
  );
  const result = await controller.run({ objective: "explore", max_actions: 1 });
  expect(result).toMatchObject({
    reason: "CONTROL_LIMIT",
    actions: 1,
    inline_observations: 0,
  });
  expect(reads).toBe(2);
});

test("post-turn views cannot bypass cancellation, identity, lifecycle or busy checks", async () => {
  for (const mode of ["cancel", "renamed", "dead", "busy"]) {
    const abort = new AbortController();
    const controller = new EmbodiedAgentController(
      {
        observe: async () => frame(),
        act: async (_, receive) => {
          const next = frame();
          if (mode === "renamed") next.view.name = "Other";
          if (mode === "dead") next.view.lifecycle = "dead";
          if (mode === "busy") next.view.action = { state: "running" };
          receive?.(next);
          if (mode === "cancel") abort.abort();
          return "completed";
        },
      },
      pick("inspect")
    );
    const result = await controller.run(
      { objective: "explore", max_actions: 3 },
      abort.signal
    );
    expect(result.actions).toBe(1);
    expect(result.reason).toBe(
      mode === "cancel"
        ? "CANCELLED"
        : mode === "dead"
          ? "CHARACTER_NOT_ALIVE"
          : "RESULT_UNKNOWN"
    );
  }
});

test("observe requires inventory in the same sample and never probes a legacy bridge", async () => {
  const player = new PlayerClient("http://localhost/mcp/player", "test");
  const calls: string[] = [];
  Object.assign(player["client"].sdk, {
    connect: async () => {},
    listTools: async () => {
      calls.push("list");
    },
    callTool: async ({ name }: { name: string }) => {
      calls.push(name);
      return { structuredContent: { success: true, data: frame().view } };
    },
  });
  await player.connect();
  await expect(player.observe(new AbortController().signal)).rejects.toThrow();
  expect(calls).toEqual(["observe"]);
});

test("a long wait preserves the decision window only for time before sampling", async () => {
  let reads = 0;
  const actions: string[] = [];
  const controller = new EmbodiedAgentController(
    {
      observe: async () => {
        reads++;
        return frame();
      },
      act: async (command, receive) => {
        actions.push(command.tool);
        if (command.tool === "wait") {
          await Bun.sleep(1550);
          const next = frame();
          next.view.crosshair_entity = {
            type: "husk",
            distance: 1,
            in_reach: true,
          };
          receive?.(next, 1450);
        }
        return "completed";
      },
    },
    pick("listen")
  );
  const result = await controller.run({ max_actions: 2 });
  expect(actions).toEqual(["wait", "attack"]);
  expect(reads).toBe(3);
  expect(result).toMatchObject({
    model_calls: 1,
    inline_observations: 1,
    attack_attempts: 1,
  });
});

test("an impossible sample offset triggers a fresh read without replaying the wait", async () => {
  let reads = 0;
  const controller = new EmbodiedAgentController(
    {
      observe: async () => {
        reads++;
        return frame();
      },
      act: async (_, receive) => {
        const late = frame();
        late.view.lifecycle = "dead";
        receive?.(late, 100000);
        return "completed";
      },
    },
    pick("listen")
  );
  expect(
    await controller.run({ objective: "explore", max_actions: 1 })
  ).toMatchObject({
    reason: "CONTROL_LIMIT",
    actions: 1,
    inline_observations: 0,
  });
  expect(reads).toBe(2);
});

function wallScene() {
  const f = frame();
  f.view.crosshair = { ...log, block: "minecraft:stone", distance: 0.5 };
  f.view.blocks = [f.view.crosshair];
  return f;
}

test("a Jev peek inspects footing, sneaks once and returns with one decision", async () => {
  for (const yaw of [-90, 90]) {
    const seen = wallScene();
    const actions: Command[] = [];
    const floor = {
      ...log,
      block: "minecraft:grass_block",
      step_height: 0,
      face: "Up",
    };
    const controller = new EmbodiedAgentController(
      {
        observe: async () => structuredClone(seen),
        act: async (command) => {
          actions.push(command);
          if (command.tool === "look") {
            seen.view.pitch += command.args.pitch;
            seen.view.crosshair = floor;
            seen.view.blocks = [floor];
            seen.view.visible_floor_ahead = [floor.block];
          } else seen.view.pitch = 0;
          return "completed";
        },
      },
      pick(yaw < 0 ? "peek_left" : "peek_right")
    );
    expect(
      await controller.run({
        proactive_reposition: true,
        max_model_calls: 1,
        max_actions: 3,
      })
    ).toMatchObject({
      actions: 3,
      peeks: 1,
      side_steps: 1,
      model_calls: 1,
    });
    expect(actions).toEqual([
      { tool: "look", args: { yaw, pitch: 50 } },
      { tool: "move", args: { forward: 1, gait: "sneak", duration_ms: 450 } },
      { tool: "look", args: { yaw: -Math.sign(yaw) * 125, pitch: 12 } },
    ]);
  }
});

test("peeks require an opt-in, a close obstacle and a fresh safe side view", () => {
  const p = freshProgress(),
    f = wallScene(),
    mem = emptyMemory();
  const plan = embodiedPlan.parse({ proactive_reposition: true });
  const options = () => choices(plan, f, p, mem, 0);
  expect(options()["advance"]).toBeUndefined();
  expect(choices(plan, f, p, mem, 0, false)["peek_left"]).toBeUndefined();
  expect(
    choices(embodiedPlan.parse({}), f, p, mem, 0)["peek_left"]
  ).toBeUndefined();
  expect(options()["peek_left"]).toBeDefined();
  noteOutcome(p, "peek_left", true);
  expect(Object.keys(options())).toEqual(["finish_peek"]);
  f.view.pitch = 50;
  f.view.crosshair = {
    ...log,
    block: "minecraft:stone",
    step_height: 0,
    face: "Up",
  };
  f.view.blocks = [f.view.crosshair];
  expect(Object.keys(options())).toEqual(["finish_peek"]);
  f.view.visible_floor_ahead = ["minecraft:lava"];
  expect(Object.keys(options())).toEqual(["finish_peek"]);
  f.view.visible_floor_ahead = ["minecraft:stone"];
  f.view.on_ground = false;
  expect(Object.keys(options())).toEqual(["finish_peek"]);
  f.view.on_ground = true;
  f.view.visible = [{ type: "player", yaw: 3, distance: 2 }];
  expect(Object.keys(options())).toEqual(["finish_peek"]);
  f.view.visible = [];
  expect(Object.keys(options())).toEqual(["step_aside"]);
  noteOutcome(p, "step_aside", false);
  expect(Object.keys(options())).toEqual(["finish_peek"]);
  expect(options()["finish_peek"]?.command).toEqual({
    tool: "look",
    args: { yaw: 90, pitch: -38 },
  });
  noteOutcome(p, "finish_peek", true);
  const next = choices(plan, wallScene(), p, mem, 0);
  expect(next["peek_left"]).toBeUndefined();
  expect(next["peek_right"]).toBeDefined();
});

test("one Jev sweep checks both flanks and the rear with a fresh view between turns", async () => {
  for (const yaw of [-90, 90]) {
    const { seen, actions, client } = fixture();
    client.act = async (command) => {
      actions.push(command);
      if (command.tool === "look") seen.view.pitch += command.args.pitch;
      return "completed";
    };
    const result = await new EmbodiedAgentController(
      client,
      pick(yaw < 0 ? "sweep_left" : "sweep_right")
    ).run({ proactive_reposition: true, max_model_calls: 1, max_actions: 3 });
    expect(result).toMatchObject({
      sweeps: 1,
      rear_checks: 1,
      flank_checks: 1,
      model_calls: 1,
    });
    expect(actions).toEqual([
      { tool: "look", args: { yaw, pitch: 15 } },
      { tool: "look", args: { yaw, pitch: 0 } },
      { tool: "look", args: { yaw, pitch: 0 } },
    ]);
  }
});

test("a new threat on the flank interrupts the sweep and cancels the rear check", async () => {
  const { seen, actions, client } = fixture();
  client.act = async (command) => {
    actions.push(command);
    seen.view.crosshair_entity =
      command.tool === "look"
        ? { type: "husk", distance: 2, in_reach: true }
        : null;
    return "completed";
  };
  const result = await new EmbodiedAgentController(
    client,
    pick("sweep_left")
  ).run({ proactive_reposition: true, max_model_calls: 1, max_actions: 4 });
  expect(result).toMatchObject({ sweeps: 1, rear_checks: 0, model_calls: 1 });
  expect(actions.map((c) => c.tool)).toEqual(["look", "attack"]);
});

test("a sighting behind cancels the opposite turn even if the next view clears", async () => {
  const { seen, actions, client } = fixture();
  client.act = async (command) => {
    actions.push(command);
    if (actions.length === 2)
      seen.view.visible = [{ type: "cow", yaw: 30, distance: 4 }];
    return "completed";
  };
  let calls = 0;
  const result = await new EmbodiedAgentController(client, {
    choose: async (_, offers) => {
      if (!calls++) return { choice: "sweep_right", confidence: 1 };
      expect(offers["check_flank"]).toBeUndefined();
      seen.view.visible = [];
      return { choice: "inspect", confidence: 1 };
    },
  }).run({ proactive_reposition: true, max_actions: 3 });
  expect(result).toMatchObject({
    sweeps: 1,
    rear_checks: 1,
    flank_checks: 0,
    model_calls: 2,
  });
  expect(actions[2]).toEqual({ tool: "look", args: { yaw: 0, pitch: 45 } });
});

test("a completed sweep cannot immediately restart in either direction", () => {
  const p = freshProgress(),
    mem = emptyMemory();
  const plan = embodiedPlan.parse({ proactive_reposition: true });
  for (const skill of ["sweep_left", "check_rear", "check_flank"]) {
    noteOutcome(p, skill, true);
    record(mem, skill, "completed");
  }
  const offers = choices(plan, frame(), p, mem, 0);
  expect(offers["sweep_left"]).toBeUndefined();
  expect(offers["sweep_right"]).toBeUndefined();
  expect(offers["scan_right"]).toBeDefined();
});

test("sweeps respect budget, footing, health, view angle and nearby sightings", () => {
  const p = freshProgress(),
    f = frame(),
    mem = emptyMemory();
  const plan = embodiedPlan.parse({ proactive_reposition: true });
  const options = () => choices(plan, f, p, mem, 0);
  expect(
    choices(embodiedPlan.parse({}), f, p, mem, 0)["sweep_left"]
  ).toBeUndefined();
  expect(choices(plan, f, p, mem, 0, false)["sweep_left"]).toBeUndefined();
  expect(choices(plan, wallScene(), p, mem, 0)["sweep_left"]).toBeUndefined();
  f.view.pitch = -48;
  expect(options()["sweep_left"]).toBeUndefined();
  expect(options()["level_view"]?.command).toEqual({
    tool: "look",
    args: { yaw: 0, pitch: 63 },
  });
  f.view.pitch = 0;
  expect(options()["sweep_left"]).toBeDefined();
  noteOutcome(p, "sweep_left", false);
  expect(options()["check_rear"]).toBeUndefined();
  noteOutcome(p, "sweep_right", true);
  expect(Object.keys(options())).toEqual(["check_rear"]);
  f.view.on_ground = false;
  expect(options()["check_rear"]).toBeUndefined();
  f.view.on_ground = true;
  f.view.health = 13;
  expect(options()["check_rear"]).toBeUndefined();
  f.view.health = 20;
  f.view.visible = [{ type: "player", yaw: 0, distance: 3 }];
  expect(options()["check_rear"]).toBeUndefined();
});

test("a threat interrupts a peek and no old turn or step resumes afterward", async () => {
  const scene = wallScene(),
    actions: Command[] = [];
  let calls = 0;
  const result = await new EmbodiedAgentController(
    {
      observe: async () => structuredClone(scene),
      act: async (command) => {
        actions.push(command);
        scene.view.crosshair_entity =
          command.tool === "look"
            ? { type: "husk", distance: 2, in_reach: true }
            : null;
        return "completed";
      },
    },
    {
      choose: async () => ({
        choice: ++calls === 1 ? "peek_left" : "request_plan",
        confidence: 1,
      }),
    }
  ).run({ proactive_reposition: true, max_actions: 4 });
  expect(actions.map((a) => a.tool)).toEqual(["look", "attack"]);
  expect(result).toMatchObject({
    reason: "PLANNER_REQUESTED",
    peeks: 1,
    side_steps: 0,
  });
});
