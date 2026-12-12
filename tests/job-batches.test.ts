import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { JobEngine } from "../src/jobs/engine.js";
import { JobService } from "../src/jobs/service.js";
import {
  operationBytes,
  UPLOAD_PAGE_BYTES,
  type JobInput,
} from "../src/jobs/protocol.js";
import type { Task } from "../src/transport/pack-bridge.js";

function fixture(failSeal = false) {
  const calls: JobInput[] = [];
  const ran: string[] = [];
  const notifications: string[] = [];
  const waits: string[] = [];
  const engine = new JobEngine(
    "world",
    {
      acquire: () => undefined,
      release: () => {},
      completed: (id, scope) => notifications.push(scope + id),
      start: (op) => ({
        poll() {
          if (op.type !== "command") throw Error("Expected command");
          ran.push(op.command);
          return { success: op.command !== "fail", message: op.command };
        },
        cancel() {},
      }),
    },
    () => 1800000000000
  );
  const service = new JobService(
    {
      supportsJobEvents: true,
      async waitForJob(id, scope, generation) {
        expect(generation).toBe("world");
        waits.push(scope + id);
        engine.tick();
      },
      async enqueueTask(task: Task) {
        if (task.type !== "jobOp") throw Error("Expected job");
        calls.push(task.input);
        if (failSeal && task.input.action === "seal") throw Error("disconnect");
        const result = engine.handle(task);
        engine.tick();
        return {
          id: task.id,
          statusCode: result.success ? 0 : -1,
          statusMessage: result.message ?? "",
          data: result.data,
        };
      },
    },
    {
      jobActor: () => {
        throw Error("Unexpected agent job");
      },
    }
  );
  const run = (commands: string[]) =>
    agentContext.run(
      {
        controllerKey: "c",
        agentId: "",
        initialized: true,
        closed: false,
        access: { role: "admin", principal: "builder" },
      },
      () => service.commands(commands, true)
    );
  return { calls, ran, notifications, waits, run };
}

test("100 commands need five pack calls, a scoped completion hint and no trailing results/cancel", async () => {
  const f = fixture();
  const response = await f.run(Array<string>(100).fill("time query daytime"));
  expect(response.success).toBe(true);
  expect(f.calls.map((c) => c.action)).toEqual([
    "capabilities",
    "create",
    "append",
    "seal",
    "status",
  ]);
  expect(f.waits).toHaveLength(1);
  expect(f.waits).toEqual(f.notifications);
  expect(f.waits[0]).toStartWith("admin:builder");
  expect(response.data).not.toHaveProperty("results");
});

test("long Unicode batches respect the byte budget and preserve ordering", async () => {
  const f = fixture();
  const commands = Array.from(
    { length: 512 },
    (_, i) => "say " + i + "水".repeat(700)
  );
  const response = await f.run(commands);
  expect(response.success).toBe(true);
  expect(f.ran).toEqual(commands);
  const pages = f.calls.filter((c) => c.action === "append");
  expect(pages.length).toBeGreaterThan(1);
  for (const [i, page] of pages.entries()) {
    expect(page.sequence).toBe(i);
    expect(
      page.operations!.reduce((sum, op) => sum + operationBytes(op), 0)
    ).toBeLessThanOrEqual(UPLOAD_PAGE_BYTES);
  }
});

test("small failed batches retain details, uncertain outcomes still cancel and invalid suffixes never start", async () => {
  const f = fixture();
  const failed = await f.run(["ok", "fail", "skip"]);
  expect(failed.data).toMatchObject({
    succeeded: 1,
    failed: 1,
    skipped: 1,
    results: [{ success: true }, { success: false }],
  });
  expect(f.calls[f.calls.length - 1]?.action).toBe("results");
  const disconnected = fixture(true);
  expect((await disconnected.run(["ok"])).success).toBe(false);
  expect(disconnected.calls[disconnected.calls.length - 1]?.action).toBe(
    "cancel"
  );
  const invalid = fixture();
  expect(
    (await invalid.run([...Array<string>(512).fill("ok"), "x".repeat(8193)]))
      .success
  ).toBe(false);
  expect(invalid.calls).toHaveLength(0);
});
