import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { World, Player } from "../src/types/minecraft.js";
import { BaseTool } from "../src/tools/base/tool.js";
import { WorldTool } from "../src/tools/core/world.js";
import { PlayerTool } from "../src/tools/core/player.js";
import { SystemTool } from "../src/tools/core/system.js";
import { EffectsTool } from "../src/tools/core/effects.js";
import { EntitiesTool } from "../src/tools/core/entities.js";
import { SoundsTool } from "../src/tools/core/sounds.js";
import { BiomeTool } from "../src/tools/core/biome.js";
import { MinecraftWikiTool } from "../src/tools/core/minecraft-wiki.js";
import { LookTool } from "../src/tools/core/look.js";
import { BlockQueryTool } from "../src/tools/core/block-query.js";
import { ExecuteCommandTool } from "../src/tools/core/execute-command.js";
import { SequenceTool } from "../src/tools/core/sequence.js";
import { compileToolInputSchema } from "../src/utils/tool-schema-cache.js";

const tools: BaseTool[] = [
  new WorldTool(),
  new PlayerTool(),
  new SystemTool(),
  new EffectsTool(),
  new EntitiesTool(),
  new SoundsTool(),
  new BiomeTool(),
  new MinecraftWikiTool(),
  new LookTool(),
  new BlockQueryTool(),
];
const registry = new Map(tools.map((tool) => [tool.name, tool]));
const invalid: Array<[string, Record<string, unknown>]> = [
  ["world", { action: "set_time" }],
  ["world", { action: "set_weather" }],
  ["world", { action: "send_message" }],
  ["player", { action: "teleport", x: 1, y: 2 }],
  ["player", { action: "face", x_rot: 0 }],
  ["player", { action: "give_item" }],
  ["player", { action: "send_message", message: "" }],
  ["player", { action: "set_ability", ability: "mayfly" }],
  ["player", { action: "add_levels" }],
  ["player", { action: "check_tag" }],
  ["player", { action: "get_info", agent: "Builder", agent_id: "id" }],
  ["system", { category: "scoreboard", action: "set_score", score: 2 }],
  ["system", { category: "scoreboard", action: "create_objective" }],
  ["system", { category: "scoreboard", action: "set_display" }],
  ["system", { category: "screen", action: "show_title" }],
  ["system", { category: "screen", action: "set_title_duration", fade_in: 1 }],
  [
    "system",
    { category: "screen", action: "set_score", objective_id: "test", score: 2 },
  ],
  ["effects", { op: "add", player: "Kai" }],
  ["effects", { op: "remove", player: "Kai" }],
  ["entities", { op: "spawn", entityType: "pig", count: 2 }],
  ["entities", { op: "query" }],
  ["entities", { op: "count", tags: [] }],
  ["entities", { op: "tag_add", entityType: "pig" }],
  ["entities", { op: "query", entityType: "pig", x: 1 }],
  ["sounds", { op: "play_player", sound: "note.bell" }],
  ["sounds", { op: "play_world", sound: "note.bell", x: 1, y: 2 }],
  [
    "sounds",
    { op: "play_world", sound: "note.bell", player: "Kai", x: 1, y: 2, z: 3 },
  ],
  ["biome", { op: "locate", x: 1, z: 2 }],
  ["biome", { op: "get", x: 1 }],
  ["biome", { op: "get", player: "Kai", x: 1, z: 2 }],
  ["minecraft_wiki", { action: "search" }],
  ["minecraft_wiki", { action: "get_page" }],
  ["minecraft_wiki", { action: "get_section", title: "Stone" }],
  ["look", { x: 1, z: 2 }],
  ["look", { look_at_x: 1, look_at_y: 2 }],
  ["look", { agent: "Builder", yaw: 90 }],
  ["block_query", { op: "get", x: 1, y: 2 }],
  ["block_query", { op: "get", x: 1.5, y: 2, z: 3 }],
  [
    "block_query",
    {
      op: "find",
      from: { x: 0, y: 0, z: 0 },
      to: { x: 32, y: 32, z: 32 },
      blockType: "stone",
    },
  ],
];

describe("canonical legacy administrator contracts", () => {
  test.each(invalid)(
    "%s rejects incomplete or conflicting operation %j",
    async (name, args) => {
      const schema = compileToolInputSchema(registry.get(name)!)["~standard"];
      expect((await schema.validate(args)).issues).toBeDefined();
    }
  );
  test("discovery makes world and system operation requirements explicit", () => {
    // Zod may extract shared literals or whole branches into local $defs.
    const resolve = (
      root: Record<string, unknown>,
      value: Record<string, unknown>
    ): Record<string, unknown> => {
      if (typeof value["$ref"] !== "string") return value;
      const path = value["$ref"].split("/").slice(1);
      let found: unknown = root;
      for (const key of path)
        found = (found as Record<string, unknown>)[
          key.replace(/~1/g, "/").replace(/~0/g, "~")
        ];
      return resolve(root, found as Record<string, unknown>);
    };
    const branchesOf = (root: Record<string, unknown>) =>
      (root["anyOf"] as Array<Record<string, unknown>>).map((branch) => {
        const resolved = resolve(root, branch);
        return {
          ...resolved,
          properties: Object.fromEntries(
            Object.entries(
              (resolved["properties"] ?? {}) as Record<
                string,
                Record<string, unknown>
              >
            ).map(([key, value]) => [key, resolve(root, value)])
          ),
        };
      });
    const world = compileToolInputSchema(registry.get("world")!)[
      "~standard"
    ].jsonSchema.input({ target: "draft-2020-12" });
    const branches = branchesOf(world) as Array<{
      properties: { action: { const: string } };
      required: string[];
    }>;
    expect(
      branches.find((branch) => branch.properties.action.const === "set_time")
        ?.required
    ).toContain("time");
    expect(
      branches.find(
        (branch) => branch.properties.action.const === "set_weather"
      )?.required
    ).toContain("weather");
    const system = compileToolInputSchema(registry.get("system")!)[
      "~standard"
    ].jsonSchema.input({ target: "draft-2020-12" });
    const sys = branchesOf(system) as Array<{
      properties: { action?: { const: string }; category: { const: string } };
      required: string[];
    }>;
    expect(
      sys.find((branch) => branch.properties.action?.const === "set_score")
        ?.required
    ).toContain("objective_id");
    expect(
      sys.find((branch) => branch.properties.action?.const === "set_score")
        ?.required
    ).toContain("score");
  });
  test("preserves default target behavior, resets, aliases, zero values and documented overrides", async () => {
    const valid: Array<[string, Record<string, unknown>]> = [
      ["world", { action: "set_time", time: 0 }],
      ["player", { action: "set_gamemode" }],
      [
        "player",
        { action: "set_ability", ability: "mayfly", ability_value: false },
      ],
      ["player", { action: "face", y_rot: 0, face_direction: "north" }],
      ["system", { category: "scoreboard", action: "reset_score" }],
      [
        "system",
        {
          category: "scoreboard",
          action: "set_display",
          display_slot: "sidebar",
        },
      ],
      [
        "system",
        {
          category: "scoreboard",
          action: "set_score",
          objective_id: "test",
          score: 0,
        },
      ],
      [
        "system",
        {
          category: "screen",
          action: "set_title_duration",
          fade_in: 0,
          stay: 0,
          fade_out: 0,
        },
      ],
      [
        "effects",
        {
          op: "add",
          player: "Kai",
          effect: "speed",
          duration: 0,
          amplifier: 0,
        },
      ],
      ["entities", { op: "query", maxDistance: 0 }],
      ["entities", { op: "count", entityType: "pig", tags: [] }],
      [
        "sounds",
        { op: "play_player", player: "Kai", sound: "note.bell", volume: 0 },
      ],
      ["biome", { op: "get" }],
      ["biome", { op: "locate", biome: "plains", x: 0, z: 0 }],
      ["minecraft_wiki", { action: "get_page", title: "Stone" }],
      ["minecraft_wiki", { action: "get_page", page_title: "Stone" }],
      [
        "minecraft_wiki",
        {
          action: "get_section",
          title: "Stone",
          page_title: "Dirt",
          section: "Usage",
        },
      ],
      [
        "look",
        {
          player_name: "Kai",
          x: 1,
          y: 2,
          z: 3,
          yaw: 0,
          look_at_x: 2,
          look_at_y: 2,
          look_at_z: 3,
        },
      ],
    ];
    for (const [name, args] of valid)
      expect(
        (
          await compileToolInputSchema(registry.get(name)!)[
            "~standard"
          ].validate(args)
        ).issues
      ).toBeUndefined();
  });
  test("embedded sequences validate every step, including legacy system categories", async () => {
    for (const [name, args] of [
      [
        "world",
        {
          action: "sequence",
          steps: [{ type: "set_time", time: 0 }, { type: "set_weather" }],
        },
      ],
      [
        "player",
        {
          action: "sequence",
          steps: [{ type: "get_info" }, { type: "give_item" }],
        },
      ],
      [
        "system",
        {
          category: "sequence",
          action: "run",
          steps: [
            {
              type: "scoreboard",
              action: "create_objective",
              objective_id: "test",
            },
            { type: "screen", action: "show_title" },
          ],
        },
      ],
      [
        "minecraft_wiki",
        {
          action: "sequence",
          steps: [
            { type: "search", query: "stone" },
            { type: "get_section", title: "Stone" },
          ],
        },
      ],
    ] as Array<[string, Record<string, unknown>]>)
      expect(
        (
          await compileToolInputSchema(registry.get(name)!)[
            "~standard"
          ].validate(args)
        ).issues
      ).toBeDefined();
    expect(
      (
        await compileToolInputSchema(registry.get("system")!)[
          "~standard"
        ].validate({
          category: "sequence",
          action: "run",
          steps: [
            {
              type: "scoreboard",
              action: "set_score",
              objective_id: "test",
              score: 0,
            },
            { type: "wait", wait_time: 0 },
          ],
        })
      ).issues
    ).toBeUndefined();
  });
  test("every invalid later legacy operation is rejected before the first sequence mutation", async () => {
    let mutations = 0;
    class Sentinel extends BaseTool {
      readonly nativeInputSchema = z.object({});
      readonly name = "sentinel";
      readonly description = "test";
      readonly inputSchema = { type: "object", properties: {} };
      async execute() {
        mutations++;
        return { success: true };
      }
    }
    const sequence = new SequenceTool();
    sequence.setToolRegistry(
      new Map([...registry, ["sentinel", new Sentinel()]])
    );
    for (const [name, args] of invalid) {
      const result = await sequence.execute({
        steps: [
          { tool: "sentinel", arguments: {} },
          { tool: name, arguments: args },
        ],
      });
      expect(result.success).toBe(false);
      expect(mutations).toBe(0);
    }
  });
  test("native priority and raw command runtime validation remain intact", async () => {
    const native = compileToolInputSchema({
      name: "world",
      inputSchema: new WorldTool().inputSchema,
      nativeInputSchema: z.object({ custom: z.literal(true) }).strict(),
    })["~standard"];
    expect((await native.validate({ custom: true })).issues).toBeUndefined();
    expect(
      (await native.validate({ action: "get_time" })).issues
    ).toBeDefined();
    expect(
      (
        await compileToolInputSchema(new ExecuteCommandTool())[
          "~standard"
        ].validate({ command: "" })
      ).issues
    ).toBeUndefined();
  });
  test("same-name tools use their own schema and explicit system categories remain valid", async () => {
    const synthetic = compileToolInputSchema({
      name: "world",
      nativeInputSchema: z.object({ action: z.literal("set_time") }),
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", description: "Custom", enum: ["set_time"] },
        },
        required: ["action"],
      },
    });
    expect(
      await synthetic["~standard"].validate({ action: "set_time", ignored: 1 })
    ).toEqual({ value: { action: "set_time" } });
    const system = compileToolInputSchema(registry.get("system")!)["~standard"];
    expect(
      (
        await system.validate({
          category: "sequence",
          action: "run",
          steps: [
            {
              type: "execute",
              category: "scoreboard",
              action: "set_score",
              objective_id: "test",
              score: 0,
            },
          ],
        })
      ).issues
    ).toBeUndefined();
  });
});

// Passthrough constraint unions are intentionally intersected with strict
// operation unions. Keep the generated discovery schema equal to its validator.
describe("legacy discovery/runtime parity", () => {
  const compiled = new Map(
    [...registry]
      .filter(([name]) => name !== "block_query")
      .map(([name, tool]) => {
        const standard = compileToolInputSchema(tool)["~standard"];
        const json = new AjvJsonSchemaValidator().getValidator(
          standard.jsonSchema.input({ target: "draft-2020-12" })
        );
        return [name, { standard, json }] as const;
      })
  );
  async function parity(
    name: string,
    args: Record<string, unknown>,
    valid: boolean
  ) {
    const { standard, json } = compiled.get(name)!;
    const execution = await standard.validate(args);
    expect(!execution.issues, `${name} runtime ${JSON.stringify(args)}`).toBe(
      valid
    );
    expect(json(args).valid, `${name} discovery ${JSON.stringify(args)}`).toBe(
      valid
    );
    if (valid) {
      const extra = { ...args, hidden: true };
      expect(
        !(await standard.validate(extra)).issues,
        `${name} runtime must reject hidden key`
      ).toBe(false);
      expect(
        json(extra).valid,
        `${name} discovery must reject hidden key`
      ).toBe(false);
    }
  }
  test("every malformed legacy regression is rejected by discovery too", async () => {
    for (const [name, args] of invalid)
      if (compiled.has(name)) await parity(name, args, false);
  });
  test("player selectors stay exclusive in ordinary and embedded steps", async () => {
    const options = {
      player_name: "Kai",
      agent: "Builder",
      agent_id: "managed-id",
    };
    for (let mask = 0; mask < 8; mask++) {
      const selector = Object.fromEntries(
        Object.entries(options).filter((_, i) => mask & (1 << i))
      );
      const valid = Object.keys(selector).length <= 1;
      await parity("player", { action: "get_location", ...selector }, valid);
      await parity(
        "player",
        { action: "teleport", ...selector, x: 0, y: 64, z: 0 },
        valid
      );
      await parity(
        "player",
        { action: "sequence", ...selector, steps: [{ type: "get_location" }] },
        valid
      );
      await parity(
        "player",
        {
          action: "sequence",
          player_name: "Parent",
          steps: [{ type: "get_location", ...selector }],
        },
        valid
      );
    }
    await parity(
      "player",
      {
        action: "sequence",
        agent: "Parent",
        steps: [
          { type: "teleport", agent_id: "child-id", x: 0, y: 64, z: 0 },
          { type: "wait", wait_time: 0 },
        ],
      },
      true
    );
    for (const step of [
      { type: "wait", agent: "Builder" },
      { type: "teleport", x: 0, y: 64 },
      { type: "get_info", retry_count: 1.5 },
      { type: "get_info", wait_time: -1 },
      { type: "get_info", on_error: "ignore" },
      { type: "get_info", typo: true },
    ])
      await parity(
        "player",
        { action: "sequence", steps: [{ type: "get_info" }, step] },
        false
      );
  });
  test("look coordinates, aim combinations and managed targets match discovery", async () => {
    const eye = { x: 1, y: 64, z: 2 };
    const aim = { look_at_x: 2, look_at_y: 64, look_at_z: 3 };
    for (let eyeMask = 0; eyeMask < 8; eyeMask++)
      for (let aimMask = 0; aimMask < 8; aimMask++) {
        const args = {
          ...Object.fromEntries(
            Object.entries(eye).filter((_, i) => eyeMask & (1 << i))
          ),
          ...Object.fromEntries(
            Object.entries(aim).filter((_, i) => aimMask & (1 << i))
          ),
        };
        const valid = [0, 7].includes(eyeMask) && [0, 7].includes(aimMask);
        await parity("look", args, valid);
        await parity(
          "look",
          { player_name: "Kai", yaw: 20, pitch: 5, ...args },
          valid
        );
        await parity(
          "look",
          { agent: "Builder", ...args },
          eyeMask === 0 && aimMask === 0
        );
      }
    for (const selector of [{ agent: "Builder" }, { agent_id: "id" }]) {
      await parity("look", selector, true);
      for (const overrides of [
        { player_name: "Kai" },
        { yaw: 0 },
        { pitch: 0 },
        { agent: "Builder", agent_id: "id" },
      ])
        await parity("look", { ...selector, ...overrides }, false);
    }
    for (const args of [
      { quality: "ultra" },
      { fov: 0 },
      { x: null, y: 64, z: 0 },
      { player_name: "Kai", typo: true },
    ])
      await parity("look", args, false);
  });
  test("biome origin variants, omitted heights and malformed coordinates match discovery", async () => {
    const coordinates = { x: 1, y: 64, z: 2 };
    for (const op of ["get", "locate"])
      for (let mask = 0; mask < 8; mask++) {
        const args = {
          op,
          ...(op === "locate" ? { biome: "plains" } : {}),
          ...Object.fromEntries(
            Object.entries(coordinates).filter((_, i) => mask & (1 << i))
          ),
        };
        await parity("biome", args, [0, 5, 7].includes(mask));
        await parity("biome", { ...args, player: "Kai" }, mask === 0);
      }
    for (const args of [
      { op: "list", x: 1 },
      { op: "get", player: "" },
      { op: "get", x: 0, z: "2" },
      { op: "locate", biome: "plains", max_radius: 63 },
    ])
      await parity("biome", args, false);
  });
  test("system explicit category never disguises a wait step", async () => {
    const root = { category: "sequence", action: "run" };
    const call = {
      category: "scoreboard",
      action: "set_score",
      objective_id: "test",
      score: 0,
    };
    await parity(
      "system",
      { ...root, steps: [{ type: "execute", ...call }] },
      true
    );
    await parity(
      "system",
      { ...root, steps: [{ type: "wait", ...call }] },
      false
    );
    await parity(
      "system",
      { ...root, steps: [{ type: "wait", wait_time: 0 }] },
      true
    );
  });
});

test("player sequence forwards per-step managed selectors and preserves parent defaults", async () => {
  const messages: Array<{ name: string; message: string }> = [];
  const players = ["Parent", "Child", "Other"].map(
    (name) =>
      ({
        name,
        sendMessage: async (message: string) => {
          messages.push({ name, message });
        },
      }) as unknown as Player
  );
  const tool = new PlayerTool();
  tool.setWorld({
    localPlayer: players[0],
    getPlayers: async () => players,
  } as unknown as World);
  tool.setCommandExecutor(async (command) => {
    const [, target, ...text] = command.split(" ");
    messages.push({ name: JSON.parse(target!), message: text.join(" ") });
    return { success: true };
  });
  const resolved: unknown[] = [];
  tool.setSelfResolver(async (selector) => {
    resolved.push(selector);
    return selector?.agent_id === "child-id"
      ? "Child"
      : (selector?.agent ?? "Parent");
  });
  const result = await tool.execute({
    action: "sequence",
    agent: "Parent",
    steps: [
      { type: "send_message", agent: "Child", message: "named" },
      { type: "send_message", agent_id: "child-id", message: "id" },
      { type: "send_message", message: "inherited" },
      { type: "send_message", player_name: "Other", message: "explicit" },
    ],
  });
  expect(result.success).toBe(true);
  expect(messages).toEqual([
    { name: "Child", message: "named" },
    { name: "Child", message: "id" },
    { name: "Parent", message: "inherited" },
    { name: "Other", message: "explicit" },
  ]);
  expect(resolved).toEqual([
    { agent: "Parent" },
    { agent: "Child" },
    { agent_id: "child-id" },
  ]);
  for (const selector of [
    { agent: "Child", agent_id: "child-id" },
    { agent: "Child", player_name: "" },
  ]) {
    const bad = await tool.execute({
      action: "send_message",
      message: "must not run",
      ...selector,
    });
    expect(bad.success).toBe(false);
  }
  expect(messages).toHaveLength(4);
  expect(resolved).toHaveLength(3);
});
