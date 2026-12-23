import type { Client } from "@modelcontextprotocol/client";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { JobEngine } from "../src/jobs/engine.js";
import { JOB_LIMITS } from "../src/jobs/protocol.js";
import { jobSchema } from "../src/jobs/schema.js";
import { coalesceSets, JobsClient } from "../src/client/jobs.js";
import type {
  JobInput,
  JobOperation,
  JobSummary,
} from "../src/jobs/protocol.js";
function fixture() {
  let now = 1_800_000_000_000;
  const ran: string[] = [];
  const cancelled: string[] = [];
  const engine = new JobEngine(
    "world",
    {
      acquire: (t) => t.input.job_id,
      start: (op, _index, id) => ({
        poll: () => {
          const cmd = op.type === "command" ? op.command : "agent";
          if (cmd === "wait") return undefined;
          ran.push(cmd);
          return { success: cmd !== "fail", message: cmd };
        },
        cancel: () => {
          cancelled.push(String(id));
        },
      }),
      release: () => {},
    },
    () => now
  );
  const key = { job_id: `${now}_abcdefgh`, generation: "world" };
  const call = (input: Partial<JobInput>, scope = "admin:a") =>
    engine.handle({
      type: "jobOp",
      id: "task",
      scope,
      input: { ...key, action: "status", ...input },
      ...(input.operations
        ? {
            hash: createHash("sha256")
              .update(JSON.stringify(input.operations))
              .digest("hex"),
          }
        : {}),
    });
  return {
    engine,
    call,
    key,
    ran,
    cancelled,
    advance: (ms: number) => (now += ms),
  };
}
const command = (s: string): JobOperation => ({ type: "command", command: s });
const summary = (r: { data?: unknown }) => r.data as JobSummary;
test("generated pack protocols and scheduler match the tested canonical sources", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/sync-pack-sources.mjs", "--check"],
    { encoding: "utf8" }
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});
test("50,000 operations stream in order with bounded memory, receipts and precise counts", () => {
  const f = fixture();
  expect(f.call({ action: "create", kind: "commands" }).success).toBe(true);
  let seq = 0;
  for (let i = 0; i < 50_000; i += 1000) {
    const ops = Array.from({ length: 1000 }, (_, n) => command(String(i + n)));
    let r = f.call({ action: "append", sequence: seq, operations: ops });
    while (!r.success && r.message === "BACKPRESSURE") {
      f.engine.tick();
      r = f.call({ action: "append", sequence: seq, operations: ops });
    }
    expect(r.success).toBe(true);
    seq++;
  }
  f.call({ action: "seal" });
  for (let n = 0; n < 1000; n++) f.engine.tick();
  const s = summary(f.call({ action: "status" }));
  expect(s.state).toBe("completed");
  expect(s.completed).toBe(50_000);
  expect(s.buffered).toBe(0);
  expect(f.ran).toEqual(Array.from({ length: 50_000 }, (_, i) => String(i)));
  const results = f.call({ action: "results" }).data as {
    results: unknown[];
    truncated: boolean;
  };
  expect(results.results.length).toBe(128);
  expect(results.truncated).toBe(true);
});
test("lost append acknowledgements and retries cannot repeat mutations", () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  const append = {
    action: "append" as const,
    sequence: 0,
    operations: [command("once")],
  };
  f.call(append);
  f.engine.tick();
  expect(f.call(append).success).toBe(true);
  expect(
    f.call({ ...append, operations: [command("different")] }).message
  ).toBe("APPEND_CONFLICT");
  expect(f.call({ ...append, sequence: 2 }).message).toBe(
    "APPEND_OUT_OF_ORDER"
  );
  f.call({ action: "seal" });
  f.engine.tick();
  expect(f.ran).toEqual(["once"]);
  expect(summary(f.call({ action: "create", kind: "commands" })).state).toBe(
    "completed"
  );
});
test("forgotten append receipts and job IDs never replay", () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  for (let i = 0; i < 140; i++) {
    f.call({ action: "append", sequence: i, operations: [command("x")] });
    f.engine.tick();
  }
  expect(
    f.call({ action: "append", sequence: 0, operations: [command("x")] })
      .message
  ).toBe("APPEND_RECEIPT_EXPIRED");
  f.call({ action: "seal" });
  f.engine.tick();
  f.advance(600_001);
  f.engine.tick();
  expect(f.call({ action: "create", kind: "commands" }).message).toBe(
    "JOB_ID_EXPIRED"
  );
  expect(
    f.call({ action: "status", generation: "new-world" }).message
  ).toContain("WORLD_RESTARTED");
});
test("stop, continue, empty seal, fairness and cancellation", () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  f.call({
    action: "append",
    sequence: 0,
    operations: [command("ok"), command("fail"), command("skipped")],
  });
  f.engine.tick();
  expect(summary(f.call({}))).toMatchObject({
    state: "failed",
    succeeded: 1,
    failed: 1,
    skipped: 1,
  });
  const other = { job_id: "1800000000000_ijklmnop" };
  f.call({
    action: "create",
    kind: "commands",
    ...other,
    on_error: "continue",
  });
  f.call({
    action: "append",
    ...other,
    sequence: 0,
    operations: [command("fail"), command("after")],
  });
  f.call({ action: "seal", ...other });
  for (let i = 0; i < 10; i++) f.engine.tick();
  expect(summary(f.call(other))).toMatchObject({
    state: "failed",
    completed: 2,
  });
  const empty = { job_id: "1800000000000_emptyjob" };
  f.call({ action: "create", kind: "commands", ...empty });
  f.call({ action: "seal", ...empty });
  for (let i = 0; i < 10; i++) f.engine.tick();
  expect(summary(f.call(empty)).state).toBe("completed");
  const slow = { job_id: "1800000000000_slowjobx" };
  f.call({ action: "create", kind: "commands", ...slow });
  f.call({
    action: "append",
    ...slow,
    sequence: 0,
    operations: [command("wait"), command("never")],
  });
  f.engine.tick();
  f.call({ action: "cancel", ...slow });
  expect(f.cancelled).toContain(slow.job_id);
  expect(f.ran).not.toContain("never");
});
test("principal isolation, mixed operations, buffer and idle bounds", () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  expect(f.call({}, "agent:a").message).toBe("JOB_NOT_FOUND");
  expect(f.call({}, "admin:b").message).toBe("JOB_NOT_FOUND");
  expect(
    f.call({
      action: "append",
      sequence: 0,
      operations: [{ type: "agent", input: { action: "turn", yaw: 0 } }],
    }).message
  ).toBe("OPERATION_FORBIDDEN");
  for (let i = 0; i < 4; i++)
    expect(
      f.call({
        action: "append",
        sequence: i,
        operations: Array.from({ length: 1024 }, () => command("wait")),
      }).success
    ).toBe(true);
  expect(
    f.call({ action: "append", sequence: 4, operations: [command("extra")] })
      .message
  ).toBe("BACKPRESSURE");
  f.advance(120_001);
  f.engine.tick();
  expect(summary(f.call({}))).toMatchObject({
    state: "running",
    buffered: 4096,
  });
  f.advance(JOB_LIMITS.uploadIdleMs + 1);
  f.engine.tick();
  expect(f.cancelled).toHaveLength(0);
  f.call({ action: "cancel" });
});
test("status and duplicate uploads do not retain empty slots, but draining starts a fresh grace period", () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  const page = {
    action: "append",
    sequence: 0,
    operations: [command("once")],
  } as const;
  f.call({ ...page, operations: [...page.operations] });
  f.advance(JOB_LIMITS.uploadIdleMs + 1);
  f.engine.tick();
  expect(f.ran).toEqual(["once"]);
  for (let i = 0; i < 3; i++) {
    f.advance(40001);
    f.call({});
    f.call({ action: "results" });
    f.call({ ...page, operations: [...page.operations] });
    f.engine.tick();
  }
  expect(summary(f.call({})).reason).toBe("UPLOAD_IDLE");
  expect(f.ran).toEqual(["once"]);
});
test("one restricted principal cannot occupy the world and polling cannot pin eight empty jobs", () => {
  const f = fixture();
  const create = (i: number, scope = "agent:one") =>
    f.call(
      { action: "create", kind: "agent", job_id: f.key.job_id + i },
      scope
    );
  for (let i = 0; i < 4; i++) expect(create(i).success).toBe(true);
  expect(create(4).message).toBe("JOB_PRINCIPAL_CAPACITY");
  expect(create(0).success).toBe(true);
  for (let i = 4; i < 8; i++) expect(create(i, "agent:two").success).toBe(true);
  expect(create(8, "agent:three").message).toBe("JOB_CAPACITY");
  for (let turn = 0; turn < 5; turn++) {
    f.advance(30000);
    for (let i = 0; i < 8; i++)
      f.call({ job_id: f.key.job_id + i }, i < 4 ? "agent:one" : "agent:two");
    f.engine.tick();
  }
  expect(f.engine.workload().activeJobs).toBe(0);
  expect(create(0).data).toMatchObject({
    state: "cancelled",
    reason: "UPLOAD_IDLE",
  });
});
test("only the initial acquisition reports native job ownership transfer", () => {
  const engine = new JobEngine(
    "g",
    {
      acquire: () => ({}),
      transferredAgent: () => "abc",
      release: () => {},
      start: () => {
        throw Error("unused");
      },
    },
    () => 1800000000000
  );
  const create = () =>
    engine.handle({
      type: "jobOp",
      scope: "agent:one",
      id: "id",
      input: {
        action: "create",
        job_id: "1800000000000_agentjob",
        kind: "agent",
        generation: "g",
      },
    });
  expect(create().data).toHaveProperty("transferred_agent_id", "abc");
  expect(create().data).not.toHaveProperty("transferred_agent_id");
});
test("schemas reject selectors, nested lifecycle escapes, huge fills and malformed actions before upload", () => {
  for (const input of [
    { action: "remove" },
    { action: "batch", steps: [] },
    { action: "turn", yaw: 0, agent: "other" },
    { action: "move", forward: 4 },
    { action: "turn", yaw: 0, spawn: { x: 0, y: 0, z: 0 } },
  ])
    expect(
      jobSchema.safeParse({
        action: "append",
        job_id: "x",
        generation: "g",
        sequence: 0,
        operations: [{ type: "agent", input }],
      }).success
    ).toBe(false);
  expect(
    jobSchema.safeParse({
      action: "append",
      job_id: "x",
      generation: "g",
      sequence: 0,
      operations: [
        {
          type: "fill",
          from: { x: 0, y: 0, z: 0 },
          to: { x: 100, y: 100, z: 100 },
          block: "stone",
        },
      ],
    }).success
  ).toBe(false);
});
test("client streams pages with backpressure and resumes the same job after transport loss", async () => {
  const f = fixture();
  let dropped = false;
  const sdk = {
    callTool: async (args: Parameters<Client["callTool"]>[0]) => {
      f.engine.tick();
      const input = args.arguments as unknown as JobInput;
      const r = f.call(input);
      if (input.action === "append" && !dropped) {
        dropped = true;
        throw new Error("lost response");
      }
      return { content: [], structuredContent: { ...r } };
    },
  };
  const client = new JobsClient(sdk);
  f.call({ action: "create", kind: "commands" });
  const job = await client.resume(f.key);
  await job.write(
    Array.from({ length: 5000 }, (_, i) => command(String(i))),
    { batchSize: 64, maxBufferedBatches: 4 }
  );
  await job.seal();
  expect((await job.wait({ pollMs: 1 })).completed).toBe(5000);
  expect(new Set(f.ran).size).toBe(5000);
}, 10_000);
test("opt-in geometry compression preserves boundaries and order", () => {
  const ops: JobOperation[] = Array.from({ length: 10 }, (_, x) => ({
    type: "set",
    position: { x, y: 0, z: 0 },
    block: "stone",
  }));
  const result = [...coalesceSets([...ops, command("boundary"), ...ops])];
  expect(result).toHaveLength(3);
  expect(result[0]).toMatchObject({
    type: "fill",
    from: { x: 0 },
    to: { x: 9 },
  });
  expect(result[1]).toEqual(command("boundary"));
});

test("retained completed jobs do not consume the active per-tick budget", () => {
  const f = fixture();
  for (let i = 0; i < 50; i++) {
    const key = { job_id: `1800000000000_retained${i}` };
    f.call({ action: "create", kind: "commands", ...key });
    f.call({ action: "seal", ...key });
    f.engine.tick();
  }
  f.call({ action: "create", kind: "commands" });
  f.call({
    action: "append",
    sequence: 0,
    operations: Array.from({ length: 100 }, (_, i) => command(String(i))),
  });
  f.engine.tick();
  expect(f.ran.length).toBe(64);
});

test("cancel records an in-flight action outcome without counting it as skipped", () => {
  const now = 1800000000000;
  const engine = new JobEngine(
    "g",
    {
      acquire: () => undefined,
      start: () => ({
        poll: () => undefined,
        cancel: () => ({ success: false, message: "cancelled" }),
      }),
      release: () => {},
    },
    () => now
  );
  const key = { job_id: `${now}_cancelled`, generation: "g" };
  const call = (a: Partial<JobInput>) =>
    engine.handle({
      type: "jobOp",
      id: "t",
      scope: "admin:a",
      input: { ...key, action: "status", ...a },
      hash: "hash",
    });
  call({ action: "create", kind: "commands" });
  call({
    action: "append",
    sequence: 0,
    operations: [command("slow"), command("never")],
  });
  engine.tick();
  expect(summary(call({ action: "cancel" }))).toMatchObject({
    state: "cancelled",
    completed: 1,
    failed: 1,
    skipped: 1,
  });
});

test("client retries temporary pack-disconnected tool errors with the same identity", async () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  let unavailable = true;
  const client = new JobsClient({
    callTool: async (args) => {
      const input = args.arguments as unknown as JobInput;
      if (input.action === "append" && unavailable) {
        unavailable = false;
        return {
          content: [],
          structuredContent: {
            success: false,
            message: "JOB_TRANSPORT_UNAVAILABLE: Pack not connected",
          },
        };
      }
      return { content: [], structuredContent: { ...f.call(input) } };
    },
  });
  const job = await client.resume(f.key);
  await job.append([command("once")]);
  f.engine.tick();
  expect(f.ran).toEqual(["once"]);
  expect(job.summary.next_sequence).toBe(1);
});

test("mutations outlast a slow pack reconnect only when nothing was delivered", async () => {
  for (const undelivered of [true, false]) {
    const f = fixture();
    f.call({ action: "create", kind: "commands" });
    let appends = 0;
    const client = new JobsClient(
      {
        callTool: async (args) => {
          const input = args.arguments as unknown as JobInput;
          // The bridge can restart again while the pack is still reconnecting.
          if (undelivered && input.action === "append" && appends === 15) {
            appends++;
            throw new Error("ECONNREFUSED");
          }
          if (input.action === "append" && ++appends <= 20)
            return {
              content: [],
              structuredContent: {
                success: false,
                message: "JOB_TRANSPORT_UNAVAILABLE: test",
                ...(undelivered
                  ? { code: "PACK_NOT_CONNECTED", outcome: "not_started" }
                  : { outcome: "unknown" }),
              },
            };
          return { content: [], structuredContent: { ...f.call(input) } };
        },
      },
      async <T>(_ms?: number, value?: T) => value as T
    );
    const job = await client.resume(f.key);
    const append = job.append([command("once")]);
    if (undelivered) await append;
    else await expect(append).rejects.toThrow("JOB_TRANSPORT_UNAVAILABLE");
    f.engine.tick();
    expect(appends).toBe(undelivered ? 21 : 5);
    expect(f.ran).toEqual(undelivered ? ["once"] : []);
  }
});

test("starting a job without a pack still fails after five attempts", async () => {
  let calls = 0;
  const client = new JobsClient(
    {
      callTool: async () => {
        calls++;
        return {
          content: [],
          structuredContent: {
            success: false,
            message: "JOB_TRANSPORT_UNAVAILABLE: Pack not connected",
            code: "PACK_NOT_CONNECTED",
            outcome: "not_started",
          },
        };
      },
    },
    async <T>(_ms?: number, value?: T) => value as T
  );
  await expect(client.create({ kind: "commands" })).rejects.toThrow(
    "Pack not connected"
  );
  expect(calls).toBe(5);
});

test("loaded-region cleanup runs after request cancellation", async () => {
  const { agentContext } = await import("../src/agent/context.js");
  const { withLoadedRegion } =
    await import("../src/utils/integration/ensure-loaded.js");
  const abort = new AbortController();
  let removed = false;
  const world = {
    runCommand: async (command: string) => {
      if (command.startsWith("tickingarea remove")) {
        expect(agentContext.getStore()?.signal?.aborted).not.toBe(true);
        removed = true;
      }
      return { statusCode: 0 };
    },
  } as unknown as import("../src/types/minecraft.js").World;
  await expect(
    agentContext.run(
      {
        controllerKey: "cleanup",
        agentId: "cleanup",
        initialized: true,
        closed: false,
        signal: abort.signal,
      },
      () =>
        withLoadedRegion(
          world,
          { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          async () => {
            abort.abort();
          },
          0
        )
    )
  ).rejects.toThrow();
  expect(removed).toBe(true);
});

test("client preserves MCP schema error details when structured content is absent", async () => {
  const client = new JobsClient({
    callTool: async () => ({
      isError: true,
      content: [
        { type: "text", text: "Invalid arguments: kind must be agent" },
      ],
    }),
  });
  await expect(client.call({ action: "capabilities" })).rejects.toThrow(
    "Invalid arguments: kind must be agent"
  );
});

test("64 retained receipts cannot starve jobs, evict active work or permit replay", () => {
  const f = fixture();
  f.call({ action: "create", kind: "commands" });
  f.call({ action: "append", sequence: 0, operations: [command("wait")] });
  const id = (i: number) => `1800000005000_fastjob-${i}`;
  for (let i = 0; i < 80; i++) {
    const job_id = id(i);
    expect(f.call({ action: "create", kind: "commands", job_id }).success).toBe(
      true
    );
    f.call({
      action: "append",
      sequence: 0,
      operations: [command("once")],
      job_id,
    });
    f.call({ action: "seal", job_id });
    f.engine.tick();
  }
  expect(f.ran).toHaveLength(80);
  expect(summary(f.call({})).state).toBe("running");
  expect(f.call({ job_id: id(15) }).message).toContain("JOB_NOT_FOUND");
  expect(summary(f.call({ job_id: id(16) })).state).toBe("completed");
  f.advance(35_000);
  expect(
    f.call({ job_id: id(0), action: "create", kind: "commands" }).message
  ).toBe("JOB_ID_EXPIRED");
  f.advance(1);
  expect(
    f.call({ job_id: id(0), action: "create", kind: "commands" }).message
  ).toBe("JOB_ID_EXPIRED");
  for (let i = 0; i < 8; i++) {
    const result = f.call({
      action: "create",
      job_id: `1800000035001_activejob-${i}`,
      kind: "commands",
    });
    if (i < 7) expect(result.success).toBe(true);
    else expect(result.message).toBe("JOB_CAPACITY");
  }
});

test("replay protection bounds ID storage and frees capacity only after the creation window", () => {
  const f = fixture();
  for (let i = 0; i < JOB_LIMITS.recentIds; i++) {
    const job_id = `1800000000000_completed-${i}`;
    expect(f.call({ action: "create", kind: "commands", job_id }).success).toBe(
      true
    );
    expect(f.call({ action: "cancel", job_id }).success).toBe(true);
  }
  f.advance(JOB_LIMITS.createWindowMs + JOB_LIMITS.clockSkewMs);
  const next = {
    action: "create",
    kind: "commands",
    job_id: "1800000035000_new-job-1",
  } as const;
  expect(f.call(next).message).toBe("JOB_CAPACITY");
  f.advance(1);
  expect(f.call(next).success).toBe(true);
});

test("SDK waits for completion on capable bridges, with explicit polling and legacy fallback", async () => {
  for (const [capable, pollMs] of [
    [true, undefined],
    [true, 1],
    [false, undefined],
  ] as const) {
    const requests: JobInput[] = [];
    const sdk = {
      callTool: async (args: Parameters<Client["callTool"]>[0]) => {
        requests.push(args.arguments as unknown as JobInput);
        return {
          content: [],
          structuredContent: {
            success: true,
            data: {
              generation: "g",
              job_id: "id",
              completion_events: capable,
              sealed: true,
              state: requests.length === 1 ? "running" : "completed",
            },
          },
        };
      },
    };
    const client = new JobsClient(sdk);
    const job = await client.resume({ generation: "g", job_id: "id" });
    expect((await job.wait(pollMs ? { pollMs } : {})).state).toBe("completed");
    expect(requests[1]!.wait_ms).toBe(capable && !pollMs ? 1000 : undefined);
  }
});

test("aborting an event wait cancels only the pending status request without retries", async () => {
  const abort = new AbortController();
  let calls = 0;
  const sdk = {
    callTool: async (
      args: Parameters<Client["callTool"]>[0],
      options?: { signal?: AbortSignal }
    ) => {
      calls++;
      if (calls === 1)
        return {
          content: [],
          structuredContent: {
            success: true,
            data: {
              generation: "g",
              job_id: "id",
              completion_events: true,
              sealed: true,
              state: "running",
            },
          },
        };
      expect(args.arguments).toMatchObject({ action: "status", wait_ms: 1000 });
      expect(options?.signal).toBe(abort.signal);
      abort.abort(new Error("cancel wait"));
      throw new Error("SDK disconnected");
    },
  };
  const job = await new JobsClient(sdk).resume({
    generation: "g",
    job_id: "id",
  });
  await expect(job.wait({ signal: abort.signal })).rejects.toThrow(
    "cancel wait"
  );
  expect(calls).toBe(2);
});

test("a sealed blueprint is scoped and idempotent, including after completion", () => {
  const f = fixture();
  const cell: JobOperation = {
    type: "build",
    position: { x: 0, y: 64, z: 0 },
    block: "stone",
  };
  const a: JobInput = {
    action: "blueprint",
    kind: "agent",
    agent: "Pip",
    operations: [cell],
  };
  expect(f.call({ ...a, operations: [command("no")] }).message).toBe(
    "INVALID_BLUEPRINT"
  );
  expect(summary(f.call(a))).toMatchObject({ sealed: true, accepted: 1 });
  expect(f.call(a, "agent:a").message).toBe("JOB_NOT_FOUND");
  expect(f.call({ ...a, operations: [cell, cell] }).message).toBe(
    "JOB_ID_CONFLICT"
  );
  f.engine.tick();
  expect(summary(f.call(a))).toMatchObject({
    completed: 1,
    state: "completed",
  });
  expect(f.ran).toEqual(["agent"]);
});
