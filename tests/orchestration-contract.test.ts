import {
  SequenceBudget,
  RECEIPT_BYTES,
} from "../src/resources/sequence-budget.js";
import { PackTaskError } from "../src/transport/pack-errors.js";
import { PersistentDataTool } from "../src/tools/core/persistent-data.js";
import { SoundsTool } from "../src/tools/core/sounds.js";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { nativeObjectSchema } from "../src/tools/base/tool.js";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { jobSchema } from "../src/jobs/schema.js";
import { BaseTool } from "../src/tools/base/tool.js";
import { BatchTool } from "../src/tools/core/batch.js";
import { CameraTool } from "../src/tools/core/camera.js";
import { SequenceTool } from "../src/tools/core/sequence.js";
import type { InputSchema, ToolCallResult } from "../src/types.js";
import type { World } from "../src/types/minecraft.js";
import { abortableDelay, runSequence } from "../src/utils/sequence-runner.js";

const context = (signal: AbortSignal): AgentContext => ({
  controllerKey: "test",
  agentId: "test",
  initialized: true,
  closed: false,
  signal,
});
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
class RecordingTool extends BaseTool {
  readonly description = "Test";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  readonly calls: unknown[] = [];
  override readonly nativeInputSchema;
  constructor(
    readonly name: string,
    schema = z.object({ value: z.number() }).strict()
  ) {
    super();
    this.nativeInputSchema = schema;
  }
  async execute(args: unknown): Promise<ToolCallResult> {
    this.calls.push(args);
    return { success: true, data: args };
  }
}
const cameras: CameraTool[] = [];
afterEach(() => {
  for (const tool of cameras.splice(0)) tool.dispose();
});
function cameraFixture() {
  const tool = new CameraTool();
  cameras.push(tool);
  const commands: string[] = [];
  const players = ["Alice", "Bob"];
  tool.setWorld({
    getPlayers: async () => players.map((name) => ({ name })),
  } as unknown as World);
  tool.setCommandExecutor(async (command) => {
    commands.push(command);
    return { success: true };
  });
  return { tool, commands, players };
}

describe("sequence contracts", () => {
  test("active sequences share admission across controllers and release on cancellation", async () => {
    const budget = new SequenceBudget(2 * RECEIPT_BYTES, RECEIPT_BYTES);
    let writes = 0;
    const call = (
      owner: string,
      controllerKey: string,
      hold?: AbortController
    ) =>
      budget.run(owner, async (reserveSequenceBytes) => {
        const signal = hold?.signal ?? new AbortController().signal;
        return agentContext.run(
          { ...context(signal), controllerKey, reserveSequenceBytes },
          () =>
            runSequence(
              hold ? [{ type: "wait", wait_time: 60 }] : [{ type: "write" }],
              async () => {
                writes++;
                return { success: true };
              },
              (seconds) => abortableDelay(seconds, signal),
              signal
            )
        );
      });
    const a = new AbortController(),
      b = new AbortController();
    const first = call("alice", "a1", a);
    const rejected = {
      code: "SEQUENCE_CAPACITY",
      outcome: "not_started",
      retryable: true,
    };
    expect(await call("alice", "a2")).toMatchObject(rejected);
    const second = call("bob", "b1", b);
    expect(await call("charlie", "c1")).toMatchObject(rejected);
    expect(writes).toBe(0);
    a.abort();
    expect(await first).toMatchObject({ outcome: "cancelled" });
    expect((await call("charlie", "c1")).success).toBe(true);
    b.abort();
    await second;
    expect(writes).toBe(1);
  });

  test("pressure preserves mutation receipts and releases bytes after formatting exceptions", async () => {
    const limit = RECEIPT_BYTES + 1024;
    const budget = new SequenceBudget(limit, limit);
    let attempts = 0;
    await expect(
      budget.run("alice", async (reserveSequenceBytes) => {
        const result = await agentContext.run(
          { ...context(new AbortController().signal), reserveSequenceBytes },
          () =>
            runSequence(
              [{ type: "write" }, { type: "write", on_error: "retry" }],
              async (_, i) => {
                attempts++;
                return i === 0
                  ? { success: true, data: "x".repeat(512) }
                  : {
                      success: false,
                      outcome: "unknown",
                      retryable: false,
                      message: "minecraft://operations/id",
                      images: [
                        { data: "a".repeat(640), mimeType: "image/png" },
                      ],
                    };
              },
              async () => {}
            )
        );
        expect(result).toMatchObject({
          outcome: "unknown",
          retryable: false,
          data: {
            omittedSteps: 1,
            omittedImages: 1,
            results: [
              { success: true, data: "x".repeat(512) },
              {
                outcome: "unknown",
                message: "minecraft://operations/id",
                omissionReason: "sequence_capacity",
                detailsOmitted: true,
              },
            ],
          },
        });
        expect(attempts).toBe(2);
        expect(reserveSequenceBytes(512)).toBe(false);
        throw new Error("formatter failed");
      })
    ).rejects.toThrow("formatter failed");
    expect(await budget.run("alice", async (reserve) => reserve(limit))).toBe(
      true
    );
  });

  test("preflight applies defaults and transformations once and reuses the parsed input on retry", async () => {
    let validations = 0;
    const values: number[] = [];
    class ParsedTool extends BaseTool {
      readonly name = "parsed";
      readonly description = "test";
      readonly inputSchema: InputSchema = { type: "object", properties: {} };
      readonly nativeInputSchema = z.strictObject({
        value: z
          .number()
          .default(4)
          .transform((n) => {
            validations++;
            return n + 1;
          }),
      });
      async execute(): Promise<ToolCallResult> {
        throw new Error("unexpected raw dispatch");
      }
      protected override async executeParsed({ value }: { value: number }) {
        values.push(value);
        return { success: values.length > 1, retryable: true };
      }
    }
    const sequence = new SequenceTool();
    sequence.setToolRegistry(new Map([["parsed", new ParsedTool()]]));
    const result = await sequence.execute({
      steps: [
        { tool: "parsed", arguments: {}, on_error: "retry", retry_count: 1 },
      ],
    });
    expect(result.success).toBe(true);
    expect(validations).toBe(1);
    expect(values).toEqual([5, 5]);
  });
  test.each([
    { commands: [] },
    { commands: Array.from({ length: 1001 }, () => "say too-many") },
  ])(
    "out-of-bounds batches cannot follow an earlier mutation (case %#)",
    async ({ commands }) => {
      const child = new RecordingTool("sample");
      const batch = new BatchTool();
      const sequence = new SequenceTool();
      sequence.setToolRegistry(
        new Map<string, BaseTool>([
          [child.name, child],
          [batch.name, batch],
        ])
      );
      const result = await sequence.execute({
        steps: [
          { tool: "sample", arguments: { value: 1 } },
          { tool: "batch", arguments: { commands } },
        ],
      });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Invalid batch step");
      expect(child.calls).toHaveLength(0);
      const validate = new AjvJsonSchemaValidator().getValidator(
        nativeObjectSchema(batch.nativeInputSchema)[
          "~standard"
        ].jsonSchema.input({ target: "draft-2020-12" })
      );
      expect(validate({ commands }).valid).toBe(false);
      expect(validate({ commands: ["say valid"] }).valid).toBe(true);
      expect(
        validate({ commands: Array.from({ length: 1000 }, () => "say valid") })
          .valid
      ).toBe(true);
    }
  );
  test("conventional arguments and legacy calls share canonical validation", async () => {
    const child = new RecordingTool("sample");
    const sequence = new SequenceTool();
    sequence.setToolRegistry(new Map([[child.name, child]]));
    const result = await sequence.execute({
      steps: [
        { tool: "sample", arguments: { value: 2 } },
        { tool: "sample", type: "execute", value: 3 },
      ],
    });
    expect(result.success).toBe(true);
    expect(child.calls).toEqual([{ value: 2 }, { value: 3 }]);
  });
  test("malformed job and invalid late controls cannot follow an earlier mutation", async () => {
    const child = new RecordingTool("sample");
    class TestJobs extends BaseTool {
      readonly name = "jobs";
      readonly description = "Test jobs";
      readonly inputSchema: InputSchema = { type: "object", properties: {} };
      override readonly nativeInputSchema = jobSchema;
      async execute(): Promise<ToolCallResult> {
        throw new Error("Must not execute");
      }
    }
    const sequence = new SequenceTool();
    sequence.setToolRegistry(
      new Map<string, BaseTool>([
        [child.name, child],
        ["jobs", new TestJobs()],
      ])
    );
    for (const last of [
      { tool: "jobs", arguments: { action: "create" } },
      { tool: "sample", arguments: { value: 2 }, retry_count: 1.5 },
    ]) {
      const result = await sequence.execute({
        steps: [{ tool: "sample", arguments: { value: 1 } }, last],
      });
      expect(result.success).toBe(false);
      expect(child.calls).toHaveLength(0);
    }
  });
  test("legacy native-only action dispatch remains supported", async () => {
    class TestAction extends BaseTool {
      readonly name = "sample";
      readonly description = "Test";
      readonly inputSchema: InputSchema = { type: "object", properties: {} };
      override readonly nativeInputSchema = z
        .object({ action: z.literal("status") })
        .strict();
      async execute(args: unknown): Promise<ToolCallResult> {
        return { success: true, data: args };
      }
    }
    const sequence = new SequenceTool();
    sequence.setToolRegistry(new Map([["sample", new TestAction()]]));
    expect(
      (await sequence.execute({ steps: [{ tool: "sample", type: "status" }] }))
        .success
    ).toBe(true);
  });
  test("wait-only cancellation is prompt and explicit", async () => {
    const controller = new AbortController();
    const sequence = new SequenceTool();
    const pending = agentContext.run(context(controller.signal), () =>
      sequence.execute({ steps: [{ type: "wait", wait_time: 60 }] })
    );
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({
      success: false,
      code: "CANCELLED",
      outcome: "cancelled",
    });
  });
  for (const policy of ["continue", "retry"] as const)
    test(`cancellation overrides on_error:${policy}`, async () => {
      const controller = new AbortController();
      let calls = 0;
      const result = await runSequence(
        [{ type: "first", on_error: policy }, { type: "second" }],
        async () => {
          calls++;
          controller.abort();
          return { success: false };
        },
        (seconds) => abortableDelay(seconds, controller.signal),
        controller.signal
      );
      expect(calls).toBe(1);
      expect(result).toMatchObject({
        outcome: "cancelled",
        data: { skipped: 1, cancelled: true },
      });
    });
  test("cancel during retry backoff does not execute again", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = runSequence(
      [{ type: "first", on_error: "retry" }],
      async () => {
        calls++;
        return { success: false, retryable: true };
      },
      (seconds) => abortableDelay(seconds, controller.signal),
      controller.signal
    );
    await sleep(10);
    controller.abort();
    expect((await pending).outcome).toBe("cancelled");
    expect(calls).toBe(1);
  });
  test("unknown and explicitly non-retryable results are not repeated", async () => {
    for (const failure of [
      { success: false, outcome: "unknown" as const },
      { success: false, retryable: false },
    ]) {
      let calls = 0;
      const result = await runSequence(
        [{ type: "write", on_error: "retry" }],
        async () => {
          calls++;
          return failure;
        },
        async () => {}
      );
      expect(calls).toBe(1);
      expect(result.success).toBe(false);
    }
  });
});

describe("camera discovery parity", () => {
  const schema = new CameraTool().nativeInputSchema;
  const json = nativeObjectSchema(schema)["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
  const validate = new AjvJsonSchemaValidator().getValidator(json);
  const valid: Record<string, unknown>[] = [
    { action: "reset", player_name: "Alice" },
    { action: "reset", players: ["Alice", "Bob"] },
    { action: "reset", all_players: true },
    { action: "move_to", player_name: "Alice", x: 1, y: 64, z: 2 },
    {
      action: "smooth_move",
      player_name: "Alice",
      x: 1,
      y: 64,
      z: 2,
      pitch: 0,
      yaw: 90,
    },
    { action: "track_entity", player_name: "Alice", entity: "@e[c=1]" },
    {
      action: "sequence",
      player_name: "Alice",
      shots: [
        {
          type: "move_to",
          x: 1,
          y: 64,
          z: 2,
          look_at_x: 0,
          look_at_y: 64,
          look_at_z: 0,
        },
        { type: "wait", wait_time: 0 },
      ],
    },
  ];
  const invalid: Record<string, unknown>[] = [
    { action: "reset" },
    { action: "reset", all_players: false },
    { action: "reset", player_name: "Alice", players: ["Bob"] },
    { action: "reset", player_name: "Alice", all_players: true },
    { action: "reset", player_name: "@a" },
    { action: "move_to", player_name: "Alice", x: 1, y: 64 },
    { action: "move_to", player_name: "Alice", x: 1, y: 64, z: 2, pitch: 5 },
    {
      action: "move_to",
      player_name: "Alice",
      x: 1,
      y: 64,
      z: 2,
      look_at_x: 5,
    },
    {
      action: "move_to",
      player_name: "Alice",
      x: 1,
      y: 64,
      z: 2,
      pitch: 5,
      yaw: 10,
      entity: "@p",
    },
    { action: "track_entity", player_name: "Alice", entity: "@p", x: 1 },
    {
      action: "sequence",
      player_name: "Alice",
      shots: [
        { type: "move_to", x: 1, y: 64, z: 2 },
        { type: "smooth_move", x: 1 },
      ],
    },
  ];
  test.each(valid)("advertised and runtime schemas accept case %#", (input) => {
    expect(schema.safeParse(input).success).toBe(true);
    expect(validate(input).valid).toBe(true);
  });
  test.each(invalid)(
    "advertised and runtime schemas reject case %#",
    (input) => {
      expect(schema.safeParse(input).success).toBe(false);
      expect(validate(input).valid).toBe(false);
    }
  );
});

describe("camera ownership", () => {
  test("requires explicit exact targets and preflights every shot", async () => {
    const { tool, commands } = cameraFixture();
    for (const input of [
      { action: "reset" },
      { action: "reset", player_name: "@a" },
      { action: "reset", player_name: "Alice", all_players: true },
      { action: "reset", players: ["Alice", "Missing"] },
      {
        action: "sequence",
        player_name: "Alice",
        shots: [
          { type: "move_to", x: 1, y: 64, z: 1 },
          { type: "smooth_move", x: 2 },
        ],
      },
    ]) {
      expect((await tool.execute(input)).success).toBe(false);
      expect(commands).toHaveLength(0);
    }
  });
  test("one player's reset never clears another's camera", async () => {
    const { tool, commands } = cameraFixture();
    await tool.execute({
      action: "move_to",
      player_name: "Alice",
      x: 1,
      y: 64,
      z: 1,
    });
    await tool.execute({ action: "reset", player_name: "Bob" });
    expect(commands).toEqual([
      'camera "Alice" set minecraft:free pos 1 64 1',
      'camera "Bob" clear',
    ]);
  });
  test("newer calls invalidate stale auto-clears per player; all snapshots exclude newcomers", async () => {
    const { tool, commands, players } = cameraFixture();
    await tool.execute({
      action: "smooth_move",
      all_players: true,
      x: 1,
      y: 64,
      z: 1,
      duration: 0.1,
    });
    players.push("Charlie");
    await tool.execute({
      action: "move_to",
      player_name: "Alice",
      x: 2,
      y: 64,
      z: 2,
    });
    await sleep(700);
    expect(commands.filter((command) => command.endsWith(" clear"))).toEqual([
      'camera "Bob" clear',
    ]);
    expect(
      commands.some(
        (command) => command.includes("Charlie") || command.includes("@a")
      )
    ).toBe(false);
  });
  test("sequence cancellation clears only its current owners and stops later shots", async () => {
    const { tool, commands } = cameraFixture();
    const controller = new AbortController();
    const pending = agentContext.run(context(controller.signal), () =>
      tool.execute({
        action: "sequence",
        players: ["Alice", "Bob"],
        shots: [
          { type: "move_to", x: 1, y: 64, z: 1 },
          { type: "wait", wait_time: 60 },
          { type: "move_to", x: 3, y: 64, z: 3 },
        ],
      })
    );
    await sleep(10);
    await tool.execute({
      action: "move_to",
      player_name: "Alice",
      x: 2,
      y: 64,
      z: 2,
    });
    controller.abort();
    expect((await pending).outcome).toBe("cancelled");
    expect(commands.filter((command) => command.endsWith(" clear"))).toEqual([
      'camera "Bob" clear',
    ]);
    expect(commands.some((command) => command.includes("pos 3"))).toBe(false);
  });
  test("hanging up during a command with an unknown outcome clears every camera", async () => {
    const { tool, commands } = cameraFixture();
    const controller = new AbortController();
    tool.setCommandExecutor(async (command) => {
      commands.push(command);
      await sleep(5);
      if (command.endsWith(" clear")) return { success: true };
      controller.abort();
      await sleep(1);
      return { success: false, outcome: "unknown", retryable: false };
    });
    const result = await agentContext.run(context(controller.signal), () =>
      tool.execute({
        action: "smooth_move",
        players: ["Alice", "Bob"],
        x: 1,
        y: 64,
        z: 1,
      })
    );
    expect(result.outcome).toBe("unknown");
    expect(commands.filter((command) => command.endsWith(" clear"))).toEqual([
      'camera "Alice" clear',
      'camera "Bob" clear',
    ]);
  });
  test("zero camera waits and fades stay zero and are not waited twice", async () => {
    class FastCamera extends CameraTool {
      delays: number[] = [];
      protected override async delay(seconds: number) {
        this.delays.push(seconds);
      }
    }
    const tool = new FastCamera();
    cameras.push(tool);
    tool.setWorld({
      getPlayers: async () => [{ name: "Alice" }],
    } as unknown as World);
    tool.setCommandExecutor(async () => ({ success: true }));
    expect(
      (
        await tool.execute({
          action: "sequence",
          player_name: "Alice",
          shots: [
            { type: "wait", wait_time: 0 },
            { type: "fade", fade_in: 0, fade_hold: 0, fade_out: 0 },
          ],
        })
      ).success
    ).toBe(true);
    expect(tool.delays).toEqual([0, 0]);
  });
});

test("a sequence interrupted between calls cannot follow the adapter across reconnects", async () => {
  const child = new RecordingTool("sample");
  const sequence = new SequenceTool();
  const world = {} as World;
  sequence.setWorld(world);
  sequence.setToolRegistry(new Map([[child.name, child]]));
  const result = sequence.execute({
    steps: [
      {
        tool: "sample",
        arguments: { value: 1 },
        wait_time: 1,
        on_error: "continue",
      },
      { tool: "sample", arguments: { value: 2 }, on_error: "retry" },
    ],
  });
  await sleep(10);
  sequence.setWorld(null);
  sequence.setWorld(world);
  expect(await result).toMatchObject({
    success: false,
    outcome: "cancelled",
    retryable: false,
    data: { skipped: 1 },
  });
  expect(child.calls).toEqual([{ value: 1 }]);
});

test.each([
  {
    child: new PersistentDataTool(),
    args: { op: "set", scope: "world", key: "example", value: "sample" },
  },
  {
    child: new SoundsTool(),
    args: { op: "play_world", sound: "random.click", x: 0, y: 1, z: 0 },
  },
])(
  "lost native receipt never replays a mutation (case %#)",
  async ({ child, args }) => {
    let calls = 0;
    const lost = async () => {
      calls++;
      throw new PackTaskError(
        "lost receipt",
        "unknown",
        "PACK_TASK_TIMEOUT",
        "original"
      );
    };
    child.setWorld({ soundOp: lost, persistOp: lost } as unknown as World);
    const sequence = new SequenceTool();
    sequence.setToolRegistry(new Map([[child.name, child]]));
    const result = await sequence.execute({
      steps: [
        {
          tool: child.name,
          arguments: args,
          on_error: "retry",
          retry_count: 1,
        },
      ],
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({
      success: false,
      outcome: "unknown",
      retryable: false,
      data: { results: [{ code: "PACK_TASK_TIMEOUT", attempts: 1 }] },
    });
    expect(result.message).toContain("minecraft://operations/original");
  }
);

test("retry requires proof of safety and uncertainty survives cancellation", async () => {
  for (const failure of [
    { success: false },
    { success: false, outcome: "partial" as const, retryable: true },
    { success: false, data: { outcome: "unknown" }, retryable: true },
    new Error("ambiguous"),
  ]) {
    let calls = 0;
    await runSequence(
      [{ type: "write", on_error: "retry" }],
      async () => {
        calls++;
        if (failure instanceof Error) throw failure;
        return failure;
      },
      async () => {}
    );
    expect(calls).toBe(1);
  }
  const abort = new AbortController();
  const result = await runSequence(
    [{ type: "write", on_error: "retry" }],
    async () => {
      abort.abort();
      throw new PackTaskError("lost", "unknown", "PACK_DISCONNECTED", "id");
    },
    async () => {},
    abort.signal
  );
  expect(result).toMatchObject({
    outcome: "unknown",
    retryable: false,
    data: { cancelled: true, results: [{ code: "PACK_DISCONNECTED" }] },
  });
  let calls = 0;
  const recovered = await runSequence(
    [{ type: "write", on_error: "retry" }],
    async () => {
      if (++calls === 1) throw new PackTaskError("busy", "not_started", "BUSY");
      return { success: true };
    },
    async () => {}
  );
  expect(recovered.success).toBe(true);
  expect(calls).toBe(2);
});
