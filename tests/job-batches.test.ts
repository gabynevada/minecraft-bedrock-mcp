import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { JobEngine } from "../src/jobs/engine.js";
import { JobService } from "../src/jobs/service.js";
import {
  operationBytes,
  UPLOAD_PAGE_BYTES,
  type PackJobInput,
} from "../src/jobs/protocol.js";
import type { Task } from "../src/transport/pack-bridge.js";

function fixture(failSeal = false, legacy = false, loseSubmit = false) {
  const calls: PackJobInput[] = [];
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
        if (legacy && task.input.action === "capabilities")
          delete (result.data as { submit_commands?: boolean }).submit_commands;
        if (loseSubmit && task.input.action === "submit")
          throw Error("lost acknowledgement");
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
      captureTransfer: () => {
        throw Error("Unexpected agent transfer");
      },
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
  return { calls, ran, notifications, waits, run, engine };
}

test("100 commands need three pack calls, a scoped completion hint and no trailing results/cancel", async () => {
  const f = fixture();
  const response = await f.run(Array<string>(100).fill("time query daytime"));
  expect(response.success).toBe(true);
  expect(f.calls.map((c) => c.action)).toEqual([
    "capabilities",
    "submit",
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
  const disconnected = fixture(true, true);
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

test("single-page submissions return small receipts in three tasks and are never replayed on uncertainty", async () => {
  const f = fixture();
  const response = await f.run(["ok"]);
  expect(response.data).toMatchObject({
    results: [{ success: true, command: "ok" }],
  });
  expect(f.calls.map((c) => c.action)).toEqual([
    "capabilities",
    "submit",
    "results",
  ]);
  const lost = fixture(false, false, true);
  expect((await lost.run(["once"])).success).toBe(false);
  expect(lost.calls.map((c) => c.action)).toEqual([
    "capabilities",
    "submit",
    "cancel",
  ]);
  expect(lost.calls[1]?.job_id).toBe(lost.calls[2]?.job_id);
  const old = fixture(false, true);
  await old.run(["ok"]);
  expect(old.calls.map((c) => c.action)).toEqual([
    "capabilities",
    "create",
    "append",
    "seal",
    "status",
    "results",
  ]);
});

test("atomic submission validates before admission and binds duplicate delivery to its original page", () => {
  const f = fixture();
  const input = {
    action: "submit" as const,
    kind: "commands" as const,
    generation: "world",
    job_id: "1800000000000_abcdef123456",
    operations: [{ type: "command" as const, command: "once" }],
  };
  const task = {
    type: "jobOp" as const,
    id: "req",
    scope: "admin:owner",
    input,
    hash: "page",
  };
  expect(f.engine.handle({ ...task, scope: "agent:owner" }).success).toBe(
    false
  );
  expect(
    f.engine.handle({
      ...task,
      input: { ...input, operations: Array(513).fill(input.operations[0]) },
    }).success
  ).toBe(false);
  expect(
    f.engine.handle({
      ...task,
      input: {
        ...input,
        operations: Array(10).fill({
          type: "command",
          command: "x".repeat(8000),
        }),
      },
    }).message
  ).toBe("APPEND_BYTES_LIMIT");
  expect(f.engine.handle(task).data).toMatchObject({
    accepted: 1,
    sealed: true,
    next_sequence: 1,
  });
  expect(f.engine.handle(task).success).toBe(true);
  expect(f.engine.handle({ ...task, hash: "other" }).message).toBe(
    "JOB_ID_CONFLICT"
  );
  expect(
    f.engine.handle({ ...task, input: { ...input, on_error: "continue" } })
      .message
  ).toBe("JOB_ID_CONFLICT");
  expect(
    f.engine.handle({ ...task, scope: "admin:someone-else" }).message
  ).toBe("JOB_NOT_FOUND");
  f.engine.tick();
  expect(f.engine.handle(task).data).toMatchObject({
    state: "completed",
    completed: 1,
  });
  f.engine.tick();
  expect(f.ran).toEqual(["once"]);
});

test("a full scheduler refuses a batch before anything runs, and says so", async () => {
  for (const legacy of [false, true]) {
    const f = fixture(false, legacy);
    for (let i = 0; i < 8; i++)
      expect(
        f.engine.handle({
          type: "jobOp",
          id: "req",
          scope: "admin:other",
          input: {
            action: "create",
            kind: "commands",
            generation: "world",
            job_id: `1800000000000_abcdef12345${i}`,
          },
        }).success
      ).toBe(true);
    const response = await f.run(["a"]);
    expect(response).toMatchObject({
      success: false,
      outcome: "not_started",
      retryable: true,
    });
    expect(response.message).toContain("JOB_CAPACITY");
    expect(f.ran).toEqual([]);
  }
});
