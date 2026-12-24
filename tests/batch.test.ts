import { z } from "zod";
import { expect, test, describe } from "bun:test";
import type { World } from "../src/types/minecraft.js";
import { BatchTool } from "../src/tools/core/batch.js";
import { BaseTool } from "../src/tools/base/tool.js";
import type { ToolCallResult, InputSchema } from "../src/types.js";
import type { RegionBounds } from "../src/utils/integration/ensure-loaded.js";

/** Typed view onto BatchTool's private static helpers for unit testing. */
interface BatchStatics {
  parseAbsoluteCoord(token: string | undefined): number | null;
  boundsOf(commands: string[]): RegionBounds | null;
  isConnectionLost(message: string | undefined): boolean;
}
const Statics = BatchTool as unknown as BatchStatics;

/**
 * Minimal fake socket-be World. Records every runCommand (used by both the
 * tool and the ticking-area guard) and returns a non-negative statusCode.
 */
function makeFakeWorld(tickingArea: "ok" | "refused" | "throws" = "ok"): {
  world: World;
  calls: string[];
} {
  const calls: string[] = [];
  const world = {
    runCommand: async (command: string) => {
      calls.push(command);
      if (command.startsWith("tickingarea add") && tickingArea !== "ok") {
        if (tickingArea === "throws")
          throw new Error("Ticking area limit reached");
        return { statusCode: -1, statusMessage: "Ticking area limit reached" };
      }
      return { statusCode: 0, statusMessage: "ok" };
    },
  } as unknown as World;
  return { world, calls };
}

/** Build a BatchTool wired to a fake world and a scripted command executor. */
function makeTool(
  executor: (command: string) => Promise<ToolCallResult>,
  tickingArea: "ok" | "refused" | "throws" = "ok"
): {
  tool: BatchTool;
  calls: string[];
} {
  const tool = new BatchTool();
  const { world, calls } = makeFakeWorld(tickingArea);
  tool.setWorld(world);
  tool.setCommandExecutor(executor);
  return { tool, calls };
}

function asData(result: ToolCallResult): Record<string, unknown> {
  return (result.data ?? {}) as Record<string, unknown>;
}

describe("BatchTool.parseAbsoluteCoord", () => {
  test("accepts absolute integers and decimals", () => {
    expect(Statics.parseAbsoluteCoord("5")).toBe(5);
    expect(Statics.parseAbsoluteCoord("-3")).toBe(-3);
    expect(Statics.parseAbsoluteCoord("6.5")).toBe(6.5);
  });

  test("rejects relative, selector, and non-numeric tokens", () => {
    for (const t of ["~", "~2", "^1", "@p", "abc", "", undefined]) {
      expect(Statics.parseAbsoluteCoord(t)).toBeNull();
    }
  });
});

describe("BatchTool.boundsOf", () => {
  test("computes the bounding box across fill and summon", () => {
    const b = Statics.boundsOf([
      "fill 0 64 0 9 64 9 stone",
      "summon zombie 5 70 5",
    ]);
    expect(b).toEqual({
      minX: 0,
      minY: 64,
      minZ: 0,
      maxX: 9,
      maxY: 70,
      maxZ: 9,
    });
  });

  test("handles clone's three coordinate triples", () => {
    const b = Statics.boundsOf(["clone 0 0 0 1 1 1 10 10 10"]);
    expect(b).toEqual({
      minX: 0,
      minY: 0,
      minZ: 0,
      maxX: 10,
      maxY: 10,
      maxZ: 10,
    });
  });

  test("skips relative coords but still uses absolute ones", () => {
    const b = Statics.boundsOf([
      "setblock ~ 64 ~ stone",
      "setblock 3 65 4 stone",
    ]);
    expect(b).toEqual({
      minX: 3,
      minY: 65,
      minZ: 4,
      maxX: 3,
      maxY: 65,
      maxZ: 4,
    });
  });

  test("returns null when nothing parseable is present", () => {
    expect(Statics.boundsOf(["say hi", "time set day"])).toBeNull();
    expect(Statics.boundsOf(["setblock ~ ~ ~ stone"])).toBeNull();
  });
});

describe("BatchTool.isConnectionLost", () => {
  test("matches the disconnect/timeout/not-connected messages", () => {
    expect(
      Statics.isConnectionLost("Minecraft disconnected mid-command. blah")
    ).toBe(true);
    expect(
      Statics.isConnectionLost(
        "Minecraft did not respond within the timeout. blah"
      )
    ).toBe(true);
    expect(
      Statics.isConnectionLost("Minecraft is not connected. run /connect")
    ).toBe(true);
  });

  test("does not match ordinary command failures", () => {
    expect(
      Statics.isConnectionLost("Command failed (status -1): bad block")
    ).toBe(false);
    expect(Statics.isConnectionLost(undefined)).toBe(false);
  });
});

describe("BatchTool.execute", () => {
  test("reports a clean tally and skips the guard for non-block commands", async () => {
    const { tool, calls } = makeTool(async () => ({
      success: true,
      message: "ok",
    }));
    const res = await tool.execute({ commands: ["say a", "say b"] });
    const data = asData(res);

    expect(res.success).toBe(true);
    expect(data.succeeded).toBe(2);
    expect(data.failed).toBe(0);
    expect(data.chunkLoaded).toBe(false);
    // No ticking-area commands were issued (no parseable coords).
    expect(calls.some((c) => c.startsWith("tickingarea"))).toBe(false);
  });

  test("wraps block commands in a ticking area", async () => {
    const { tool, calls } = makeTool(async () => ({
      success: true,
      message: "ok",
    }));
    const res = await tool.execute({
      commands: ["setblock 10 64 10 stone", "fill 0 70 0 5 72 5 dirt"],
    });

    expect(asData(res).chunkLoaded).toBe(true);
    const add = calls.find((c) => c.startsWith("tickingarea add"));
    const remove = calls.find((c) => c.startsWith("tickingarea remove"));
    expect(add).toBeDefined();
    expect(remove).toBeDefined();
    // Bounding box of both commands: (0,64,0) -> (10,72,10).
    expect(add).toContain("tickingarea add 0 64 0 10 72 10");
  });

  test.each(["refused", "throws"] as const)(
    "reports chunkLoaded false when acquiring the ticking area %s",
    async (tickingArea) => {
      const executed: string[] = [];
      const { tool, calls } = makeTool(async (command) => {
        executed.push(command);
        return { success: true, message: "ok" };
      }, tickingArea);
      const commands = ["setblock 10 64 10 stone", "fill 0 70 0 5 72 5 dirt"];
      const result = await tool.execute({ commands });

      expect(result.success).toBe(true);
      expect(asData(result).chunkLoaded).toBe(false);
      expect(asData(result).succeeded).toBe(2);
      expect(executed).toEqual(commands);
      const additions = calls.filter((c) => c.startsWith("tickingarea add"));
      expect(additions).toHaveLength(1);
      const name = additions[0]!.split(" ").pop()!;
      // A thrown add has an unknown outcome, so clean up its owned name.
      // An explicit refusal confirms that no lease was acquired.
      expect(calls.filter((c) => c.startsWith("tickingarea remove"))).toEqual(
        tickingArea === "throws" ? [`tickingarea remove ${name}`] : []
      );
    }
  );

  test("aborts immediately when the connection drops mid-batch", async () => {
    const { tool } = makeTool(async (command) =>
      command.includes("BAD")
        ? {
            success: false,
            message: "Minecraft disconnected mid-command. run /connect",
          }
        : { success: true, message: "ok" }
    );
    const res = await tool.execute({
      commands: ["say a", "say BAD", "say b", "say c"],
    });
    const data = asData(res);

    expect(res.success).toBe(false);
    expect(data.connectionLost).toBe(true);
    expect(data.succeeded).toBe(1);
    expect(data.skipped).toBe(2);
    expect(data.stoppedEarly).toBe(true);
  });

  test("stop_on_error halts at the first ordinary failure", async () => {
    const { tool } = makeTool(async (command) =>
      command.includes("BAD")
        ? { success: false, message: "Command failed (status -1): nope" }
        : { success: true, message: "ok" }
    );
    const res = await tool.execute({
      commands: ["say a", "say BAD", "say c"],
      stop_on_error: true,
    });
    const data = asData(res);

    expect(res.success).toBe(false);
    expect(data.connectionLost).toBe(false);
    expect(data.stoppedEarly).toBe(true);
    expect(data.succeeded).toBe(1);
    expect(data.skipped).toBe(1);
  });

  test("bounds output: large batches omit per-command results", async () => {
    const { tool } = makeTool(async () => ({ success: true, message: "ok" }));
    const commands = Array.from({ length: 30 }, (_, i) => `say ${i}`);
    const res = await tool.execute({ commands });
    const data = asData(res);

    expect(data.succeeded).toBe(30);
    expect("results" in data).toBe(false);
    expect(data.failures).toEqual([]);
  });
});

/** Concrete BaseTool subclass exposing the protected executeBatch helper. */
class HarnessTool extends BaseTool {
  readonly nativeInputSchema = z.object({});
  readonly name = "harness";
  readonly description = "test";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  async execute(): Promise<ToolCallResult> {
    return this.createSuccessResponse("noop");
  }
  run(commands: string[], stopOnError?: boolean): Promise<ToolCallResult> {
    return this.executeBatch(commands, stopOnError);
  }
}

function makeHarness(
  executor: (command: string) => Promise<ToolCallResult>
): HarnessTool {
  const tool = new HarnessTool();
  tool.setCommandExecutor(executor);
  return tool;
}

describe("BaseTool.executeBatch", () => {
  test("defaults to continue-on-error and reports a tally", async () => {
    const tool = makeHarness(async (command) =>
      command.includes("BAD")
        ? { success: false, message: "boom" }
        : { success: true, message: "ok" }
    );
    const res = await tool.run(["a", "BAD", "c", "d"]);
    const data = asData(res);

    expect(res.success).toBe(false); // hasError
    expect(data.successful).toBe(3);
    expect(data.failed).toBe(1);
    expect(data.totalCommands).toBe(4);
    expect(Array.isArray(data.results)).toBe(true);
    expect((data.failures as unknown[]).length).toBe(1);
  });

  test("stopOnError=true halts at the first failure", async () => {
    let executed = 0;
    const tool = makeHarness(async (command) => {
      executed++;
      return command.includes("BAD")
        ? { success: false, message: "boom" }
        : { success: true, message: "ok" };
    });
    const res = await tool.run(["a", "BAD", "c"], true);

    expect(res.success).toBe(false);
    expect(res.message).toContain("failed at command 2");
    expect(executed).toBe(2); // never ran "c"
  });

  test("large batches omit per-command results and cap the failures list", async () => {
    const tool = makeHarness(async () => ({
      success: false,
      message: "boom",
    }));
    const commands = Array.from({ length: 60 }, (_, i) => `cmd ${i}`);
    const res = await tool.run(commands);
    const data = asData(res);

    expect(data.totalCommands).toBe(60);
    expect(data.failed).toBe(60);
    expect("results" in data).toBe(false);
    expect((data.failures as unknown[]).length).toBe(50); // capped
    expect(res.message).toContain("failure list truncated");
  });
});

test("a connection lost during a batch does not hide that its effect is unknown", async () => {
  const { world } = makeFakeWorld();
  const connection = new AbortController();
  const tool = new BatchTool();
  tool.setWorld(Object.assign(world, { connectionSignal: connection.signal }));
  tool.setBatchExecutor(async () => {
    connection.abort(new Error("World connection changed"));
    return {
      success: false,
      outcome: "unknown",
      retryable: false,
      data: { job_id: "job" },
    };
  });
  const result = await tool.execute({ commands: ["setblock 1 2 3 stone"] });
  expect(result).toMatchObject({
    success: false,
    outcome: "unknown",
    data: { job_id: "job", chunkLoaded: true },
  });
});

test("a connection lost before the first command means that nothing started", async () => {
  const connection = new AbortController();
  const tool = new BatchTool();
  let batches = 0;
  tool.setWorld({
    connectionSignal: connection.signal,
    runCommand: async () => {
      connection.abort(new Error("World connection changed"));
      return { statusCode: 0, statusMessage: "" };
    },
  } as unknown as World);
  tool.setBatchExecutor(async () => {
    batches++;
    return { success: true };
  });
  const result = await tool.execute({ commands: ["setblock 1 2 3 stone"] });
  expect(result).toMatchObject({ success: false, outcome: "not_started" });
  expect(batches).toBe(0);
});
