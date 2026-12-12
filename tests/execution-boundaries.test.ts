import { expect, test } from "bun:test";
import { PackBridge } from "../src/transport/pack-bridge.js";
import { SequenceTool } from "../src/tools/core/sequence.js";
import { BatchTool } from "../src/tools/core/batch.js";
import { EntitiesTool } from "../src/tools/core/entities.js";
import { SystemTool } from "../src/tools/core/system.js";
import { JobsClient } from "../src/client/jobs.js";
import { ToolResults } from "../src/resources/tool-results.js";

const scoreboard = (action: string) => ({
  tool: "system",
  arguments: { category: "scoreboard", action, objective_id: "demo" },
});
function fixture() {
  const bridge = new PackBridge(0),
    sent: string[] = [];
  bridge.enqueueTask = async (task) => {
    if (task.type !== "cmd") throw new Error("unexpected");
    sent.push(task.cmd);
    return {
      id: task.id,
      statusCode: task.cmd.includes("remove") ? -1 : 0,
      statusMessage: "native rejection",
    };
  };
  const seq = new SequenceTool(),
    system = new SystemTool(),
    batch = new BatchTool();
  for (const tool of [seq, system, batch]) tool.setWorld(bridge.world);
  seq.setToolRegistry(
    new Map<string, SystemTool | BatchTool>([
      ["system", system],
      ["batch", batch],
    ])
  );
  return { seq, sent, batch };
}
test("failed native scoreboard writes stop dependent steps unless continued", async () => {
  for (const on_error of ["stop", "continue"]) {
    const { seq, sent } = fixture();
    const r = await seq.execute({
      steps: [
        { ...scoreboard("remove_objective"), on_error },
        scoreboard("create_objective"),
      ],
    });
    expect(r.success).toBe(false);
    expect(sent).toHaveLength(on_error === "continue" ? 2 : 1);
  }
});
test("preflight rejects an invalid suffix before the first mutation", async () => {
  const { batch, seq, sent } = fixture();
  expect(
    batch.nativeInputSchema.safeParse({ commands: ["x".repeat(8192)] }).success
  ).toBe(true);
  for (const suffix of [
    { tool: "batch", arguments: { commands: ["a".repeat(8193)] } },
    { type: "wait", tool: "batch", wait_time: 0 },
    { type: "wait", tool: "system", category: "invalid", wait_time: 0 },
  ]) {
    expect(
      (await seq.execute({ steps: [scoreboard("create_objective"), suffix] }))
        .success
    ).toBe(false);
    expect(sent).toEqual([]);
  }
});
test("public spawning uses the scheduler and preserves uncertain outcomes", async () => {
  const tool = new EntitiesTool();
  const bridge = new PackBridge(0);
  bridge.enqueueTask = async (t) => ({
    id: t.id,
    statusCode: 0,
    statusMessage: "ok",
  });
  tool.setWorld(bridge.world);
  let batches = 0,
    calls = 0;
  tool.setCommandExecutor(async () => {
    calls++;
    return { success: true };
  });
  tool.setBatchExecutor(async (commands) => {
    batches++;
    expect(commands).toHaveLength(3);
    return {
      success: false,
      outcome: "unknown",
      data: { job_id: "job", succeeded: 1 },
    };
  });
  expect(
    await tool.execute({
      op: "spawn",
      entityType: "cow",
      count: 3,
      x: 0,
      y: 64,
      z: 0,
    })
  ).toMatchObject({
    success: false,
    outcome: "unknown",
    retryable: false,
    data: { spawned: 1, job_id: "job" },
  });
  expect([batches, calls]).toEqual([1, 0]);
});
test("jobs retrieves deferred results once and never replays for a lost page", async () => {
  const store = new ToolResults(),
    key = { job_id: "a", generation: "g" };
  const data = {
    ...key,
    state: "completed",
    truncated: false,
    results: Array.from({ length: 128 }, (_, index) => ({
      index,
      success: true,
      message: "🧱".repeat(100),
    })),
  };
  const response = store.format("a", { success: true, data });
  let calls = 0;
  const client = new JobsClient({
    callTool: async () => {
      calls++;
      return response;
    },
    readResource: async ({ uri }) => {
      const [, id, part] = /^minecraft:\/\/results\/([^/]+)\/(.+)$/.exec(uri)!;
      return { contents: [store.read("a", id!, part!)] };
    },
  });
  expect(await client.call({ ...key, action: "results" })).toEqual(data);
  const abort = new AbortController();
  const cancelled = new JobsClient({
    callTool: async () => {
      calls++;
      return response;
    },
    readResource: async () => {
      abort.abort(new Error("page cancelled"));
      return { contents: [] };
    },
  });
  await expect(
    cancelled.call({ ...key, action: "results" }, abort.signal)
  ).rejects.toThrow("page cancelled");
  store.clear();
  await expect(client.call({ ...key, action: "seal" })).rejects.toThrow(
    "Cannot retrieve"
  );
  expect(calls).toBe(3);
});
