import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { EntitiesTool } from "../src/tools/core/entities.js";
import { PackBridge, PackTaskError } from "../src/transport/pack-bridge.js";
import type {
  EntityOpArgs,
  PackOpResult,
  World,
} from "../src/types/minecraft.js";

const ownedSpawn = {
  op: "spawn",
  entityType: "pig",
  count: 4,
  x: 0,
  y: 64,
  z: 0,
  owned: true,
  pattern: "scatter" as const,
  seed: 123,
};
function asAdmin<T>(run: () => T): T {
  return agentContext.run(
    {
      access: { role: "admin", principal: "credential-a" },
      controllerKey: "controller",
      agentId: "agent",
      initialized: true,
      closed: false,
    },
    run
  );
}
function fixture(execute?: (args: EntityOpArgs) => Promise<PackOpResult>) {
  const calls: EntityOpArgs[] = [];
  const world = {
    runCommand: () => Promise.resolve({ statusCode: 0, statusMessage: "ok" }),
    blockQueryOp: () =>
      Promise.resolve({
        statusCode: 0,
        statusMessage: "ok",
        data: { loaded: true },
      }),
    entityOp: async (args: EntityOpArgs) => {
      calls.push(args);
      return execute
        ? execute(args)
        : {
            statusCode: 0,
            statusMessage: "ok",
            data: {
              group_id: args.groupId,
              entity_ids: ["one"],
              spawned: 1,
              failures: [],
              count: 1,
              complete: true,
              removed: 1,
            },
          };
    },
  } as unknown as World;
  const tool = new EntitiesTool();
  tool.setWorld(world);
  return { tool, calls };
}

test("owned spawning derives scope from credentials and generates independent handles", async () => {
  const f = fixture();
  await asAdmin(() => f.tool.execute(ownedSpawn));
  await asAdmin(() => f.tool.execute(ownedSpawn));
  expect(f.calls[0]).toMatchObject({
    op: "spawn_owned",
    owner: "admin:credential-a",
    entityType: "minecraft:pig",
  });
  expect(f.calls[0]!.positions).toEqual(f.calls[1]!.positions);
  expect(f.calls[0]!.positions).toHaveLength(4);
  expect(f.calls[0]!.groupId).not.toBe(f.calls[1]!.groupId);
  expect(
    f.tool.nativeInputSchema.safeParse({
      ...ownedSpawn,
      owner: "admin:someone-else",
    }).success
  ).toBe(false);
});

test("owned operations require credentials, exact handles and unambiguous schemas", async () => {
  const f = fixture();
  expect((await f.tool.execute(ownedSpawn)).success).toBe(false);
  expect(f.calls).toEqual([]);
  const group_id = crypto.randomUUID();
  expect(
    f.tool.nativeInputSchema.safeParse({ op: "group_remove", group_id }).success
  ).toBe(true);
  expect(
    f.tool.nativeInputSchema.safeParse({
      op: "group_remove",
      group_id,
      entityType: "pig",
    }).success
  ).toBe(false);
  await asAdmin(() => f.tool.execute({ op: "group_remove", group_id }));
  expect(f.calls).toEqual([
    { op: "group_remove", groupId: group_id, owner: "admin:credential-a" },
  ]);
});

test("lost spawn acknowledgement preserves the exact cleanup handle and forbids replay", async () => {
  const f = fixture(() =>
    Promise.reject(
      new PackTaskError(
        "POST lost",
        "unknown",
        "PACK_TASK_TIMEOUT",
        "operation-123"
      )
    )
  );
  const result = await asAdmin(() => f.tool.execute(ownedSpawn));
  expect(result).toMatchObject({
    success: false,
    outcome: "unknown",
    retryable: false,
    data: { group_id: f.calls[0]!.groupId },
  });
  expect(result.message).toContain("minecraft://operations/operation-123");
  expect(f.calls).toHaveLength(1);
});

test("native spawn failures retain the cleanup handle too", async () => {
  const f = fixture(() =>
    Promise.resolve({ statusCode: -1, statusMessage: "native failure" })
  );
  const result = await asAdmin(() => f.tool.execute(ownedSpawn));
  expect(result).toMatchObject({
    success: false,
    outcome: "unknown",
    retryable: false,
    data: { group_id: f.calls[0]!.groupId },
  });
});

test("an unclassified dispatch error cannot trigger a new spawn attempt", async () => {
  const f = fixture(() =>
    Promise.reject(new Error("Connection closed after dispatch"))
  );
  const result = await asAdmin(() => f.tool.execute(ownedSpawn));
  expect(result).toMatchObject({
    success: false,
    outcome: "unknown",
    retryable: false,
    data: { group_id: f.calls[0]!.groupId },
  });
  expect(f.calls).toHaveLength(1);
});

test("incomplete group cleanup explicitly reports partial rather than success", async () => {
  const f = fixture(() =>
    Promise.resolve({
      statusCode: 0,
      statusMessage: "",
      data: {
        complete: false,
        removed: 1,
        unavailable_ids: ["missing"],
        count: 0,
      },
    })
  );
  const result = await asAdmin(() =>
    f.tool.execute({ op: "group_remove", group_id: crypto.randomUUID() })
  );
  expect(result).toMatchObject({
    success: false,
    outcome: "partial",
    retryable: true,
  });
});

test("older packs reject owned operations before dispatch", async () => {
  const bridge = new PackBridge(0);
  let calls = 0;
  bridge.enqueueTask = (task) => {
    calls++;
    return Promise.resolve({ id: task.id, statusCode: 0, statusMessage: "ok" });
  };
  await expect(
    bridge.entityOp({
      op: "group_query",
      owner: "admin:a",
      groupId: crypto.randomUUID(),
    })
  ).rejects.toMatchObject({
    code: "ENTITY_GROUPS_UNSUPPORTED",
    outcome: "not_started",
  });
  expect(calls).toBe(0);
});

test("an owned spawn that was still queued when the connection ended did not start", async () => {
  const connection = new AbortController();
  const tool = new EntitiesTool();
  tool.setWorld({
    connectionSignal: connection.signal,
    runCommand: async () => ({ statusCode: 0, statusMessage: "" }),
    entityOp: async () => {
      connection.abort(new Error("World connection changed"));
      throw new PackTaskError(
        "Pack disconnected",
        "not_started",
        "PACK_DISCONNECTED"
      );
    },
  } as unknown as World);
  const result = await asAdmin(() => tool.execute(ownedSpawn));
  expect(result).toMatchObject({ success: false, outcome: "not_started" });
});
