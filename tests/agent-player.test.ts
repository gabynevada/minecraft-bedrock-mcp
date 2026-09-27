import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { agentSchema } from "../src/agent/schema.js";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { AgentService } from "../src/agent/service.js";
import type { AgentTask, AgentSnapshot } from "../src/agent/protocol.js";
import type { Task, TaskResult } from "../src/transport/pack-bridge.js";

function setup(mode = "auto") {
  const calls: AgentTask[] = [];
  const states = new Map<string, AgentSnapshot>();
  let entities = 0;
  const bridge = {
    isConnected: true,
    agentGeneration: "generation-1" as string | null,
    enqueueTask: async (task: Task): Promise<TaskResult> => {
      if (task.type !== "agentOp") throw new Error("unexpected task");
      calls.push(task);
      let s = states.get(task.identity);
      if (!s || s.generation !== task.generation) {
        s = {
          identity: task.identity,
          generation: task.generation,
          lifecycle: "absent",
          player_name: null,
          display_name: null,
          entity_id: null,
          action: null,
        };
        states.set(task.identity, s);
      }
      if (task.op === "command") {
        if (task.input.action === "join") {
          s.lifecycle = "alive";
          s.player_name ??= task.input.name ?? task.profile.name;
          s.display_name = task.input.name ?? s.display_name ?? s.player_name;
          s.entity_id ??= `entity-${++entities}`;
        }
        if (task.input.action === "rename") s.display_name = task.input.name!;
        if (task.input.action === "leave") {
          s.lifecycle = "absent";
          s.player_name = null;
          s.display_name = null;
          s.entity_id = null;
        }
      }
      return {
        id: task.id,
        statusCode: 0,
        statusMessage: "ok",
        data: structuredClone(s),
      };
    },
  };
  const service = new AgentService(bridge, {
    MCP_AGENT_MODE: mode,
    MCP_AGENT_SPAWN: '{"x":0,"y":0,"z":0}',
  });
  const ctx = (id: string, sessionKey = id): AgentContext => ({
    agentId: id,
    sessionKey,
    initialized: true,
    closed: false,
  });
  const invoke = (c: AgentContext, a: Parameters<AgentService["execute"]>[0]) =>
    agentContext.run(c, () => service.execute(a));
  return { bridge, service, ctx, invoke, calls, states };
}
describe("managed agent contract", () => {
  test("pack and bridge wire types stay identical", () => {
    expect(readFileSync("src/agent/protocol.ts", "utf8")).toBe(
      readFileSync("behavior-pack/src/agent-protocol.ts", "utf8")
    );
  });
  test("strict operation schemas reject ambiguous or irrelevant parameters", () => {
    for (const input of [
      { action: "status", slot: 0 },
      { action: "join", player_name: "Human" },
      { action: "turn" },
      { action: "turn", position: { x: 0, y: 0, z: 0 }, yaw: 0 },
      { action: "turn", pitch: 0 },
      { action: "move", forward: 0, strafe: 1, duration_ms: 100000 },
      { action: "mine", position: { x: 0.2, y: 0, z: 0 } },
      { action: "equip", slot: 1.5 },
      { action: "interact", position: { x: 0, y: 0, z: 0 }, entity_id: "x" },
    ])
      expect(agentSchema.safeParse(input).success).toBe(false);
    expect(
      agentSchema.safeParse({ action: "turn", yaw: 0, pitch: 0 }).success
    ).toBe(true);
  });
  test("names are valid only on join and rename", () => {
    for (const name of ["Builder", "Miner_2", "Scout-1", "a".repeat(32)]) {
      expect(agentSchema.safeParse({ action: "join", name }).success).toBe(
        true
      );
      expect(agentSchema.safeParse({ action: "rename", name }).success).toBe(
        true
      );
    }
    for (const name of [
      "",
      "a".repeat(33),
      "Two Words",
      "§aName",
      "bad\nname",
      "@a",
      123,
    ]) {
      expect(agentSchema.safeParse({ action: "join", name }).success).toBe(
        false
      );
      expect(agentSchema.safeParse({ action: "rename", name }).success).toBe(
        false
      );
    }
    expect(agentSchema.safeParse({ action: "rename" }).success).toBe(false);
    expect(
      agentSchema.safeParse({ action: "status", name: "Builder" }).success
    ).toBe(false);
  });
  test("chosen names survive world recreation while self uses the command name", async () => {
    const h = setup("manual"),
      a = h.ctx("a"),
      other = h.ctx("a", "other");
    h.service.opened(a);
    const joined = (await h.invoke(a, { action: "join", name: "Builder" }))
      .data as AgentSnapshot;
    expect(joined.player_name).toBe("Builder");
    await h.invoke(a, { action: "rename", name: "Architect" });
    expect(await agentContext.run(a, () => h.service.self())).toBe("Builder");
    h.service.opened(other);
    expect(
      (await h.invoke(other, { action: "rename", name: "Stolen" })).message
    ).toBe("CONTROL_IN_USE");
    await h.invoke(other, { action: "status" });
    h.bridge.agentGeneration = "generation-2";
    const recreated = (await h.invoke(a, { action: "status" }))
      .data as AgentSnapshot;
    expect(recreated.player_name).toBe("Architect");
    expect(recreated.entity_id).not.toBe(joined.entity_id);
  });
  test("a custom join recovers a name collision without enabling failed manual joins", async () => {
    for (const mode of ["manual", "auto"]) {
      const h = setup(mode),
        a = h.ctx("a");
      const original = h.bridge.enqueueTask;
      let rejectedJoins = 0;
      h.bridge.enqueueTask = async (task) => {
        if (
          task.type === "agentOp" &&
          task.input.action === "join" &&
          !task.input.name
        ) {
          rejectedJoins++;
          return { id: task.id, statusCode: -1, statusMessage: "NAME_IN_USE" };
        }
        return original(task);
      };
      h.service.opened(a);
      expect((await h.invoke(a, { action: "join" })).success).toBe(false);
      if (mode === "manual") {
        const count = rejectedJoins;
        await h.invoke(a, { action: "status" });
        expect(rejectedJoins).toBe(count);
      }
      const recovered = await h.invoke(a, {
        action: "join",
        name: "Available",
      });
      expect(recovered.success).toBe(true);
      expect((recovered.data as AgentSnapshot).player_name).toBe("Available");
    }
  });
  test("no session cannot create a player", async () => {
    const { service, calls } = setup();
    await expect(service.execute({ action: "join" })).rejects.toThrow(
      "SESSION_NOT_INITIALIZED"
    );
    expect(calls).toHaveLength(0);
  });
  test("disabled profiles do not lease or spawn", async () => {
    const h = setup("off"),
      c = h.ctx("a");
    h.service.opened(c);
    await h.service.sync();
    expect((await h.invoke(c, { action: "join" })).success).toBe(false);
    expect(h.calls).toHaveLength(0);
  });
  test("manual profiles only spawn on explicit join", async () => {
    const h = setup("manual"),
      c = h.ctx("a");
    h.service.opened(c);
    await h.invoke(c, { action: "status" });
    expect(h.calls.filter((t) => t.input.action === "join")).toHaveLength(0);
    await h.invoke(c, { action: "join" });
    expect(h.calls.filter((t) => t.input.action === "join")).toHaveLength(1);
  });
  test("pack arriving after session initialization joins exactly once", async () => {
    const h = setup(),
      c = h.ctx("a");
    h.bridge.isConnected = false;
    h.service.opened(c);
    await h.service.sync();
    expect(h.calls).toHaveLength(0);
    expect((await h.invoke(c, { action: "status" })).data).toEqual({
      lifecycle: "waiting_for_world",
      identity: "a",
    });
    h.bridge.isConnected = true;
    await h.invoke(c, { action: "status" });
    await h.invoke(c, { action: "status" });
    expect(h.calls.filter((t) => t.input.action === "join")).toHaveLength(1);
  });
  test("independent sessions have independent identities and self resolution", async () => {
    const h = setup(),
      a = h.ctx("a"),
      b = h.ctx("b");
    h.service.opened(a);
    h.service.opened(b);
    const results = await Promise.all([
      h.invoke(a, { action: "join" }),
      h.invoke(b, { action: "join" }),
    ]);
    expect((results[0]!.data as AgentSnapshot).entity_id).not.toBe(
      (results[1]!.data as AgentSnapshot).entity_id
    );
    expect(await agentContext.run(a, () => h.service.self())).toBe("Agent_a");
    expect(await agentContext.run(b, () => h.service.self())).toBe("Agent_b");
  });
  test("same identity has one controller, with ownership released on close", async () => {
    const h = setup(),
      a = h.ctx("a", "one"),
      b = h.ctx("a", "two");
    h.service.opened(a);
    h.service.opened(b);
    await h.invoke(a, { action: "join" });
    expect((await h.invoke(b, { action: "jump" })).message).toBe(
      "CONTROL_IN_USE"
    );
    a.closed = true;
    await h.service.closed(a);
    expect((await h.invoke(b, { action: "jump" })).success).toBe(true);
    expect(h.calls.some((t) => t.input.action === "stop")).toBe(true);
    expect(h.calls.some((t) => t.op === "release")).toBe(false);
  });
  test("leave suppresses auto rejoin until explicit join", async () => {
    const h = setup(),
      a = h.ctx("a");
    h.service.opened(a);
    await h.invoke(a, { action: "status" });
    await h.invoke(a, { action: "leave" });
    await h.invoke(a, { action: "status" });
    expect(h.calls.filter((t) => t.input.action === "join")).toHaveLength(1);
    await h.invoke(a, { action: "join" });
    expect((await h.invoke(a, { action: "status" })).data).toMatchObject({
      lifecycle: "alive",
    });
  });
  test("last session close releases; fresh session reuses surviving entity", async () => {
    const h = setup(),
      a = h.ctx("a");
    h.service.opened(a);
    const first = (await h.invoke(a, { action: "join" })).data as AgentSnapshot;
    a.closed = true;
    await h.service.closed(a);
    expect(h.calls.some((t) => t.op === "release")).toBe(true);
    const b = h.ctx("a", "new");
    h.service.opened(b);
    expect(
      ((await h.invoke(b, { action: "status" })).data as AgentSnapshot)
        .entity_id
    ).toBe(first.entity_id);
    await expect(h.invoke(a, { action: "jump" })).rejects.toThrow(
      "SESSION_NOT_INITIALIZED"
    );
  });
  test("world generation change recreates desired player with new entity id", async () => {
    const h = setup(),
      a = h.ctx("a");
    h.service.opened(a);
    const before = (await h.invoke(a, { action: "status" }))
      .data as AgentSnapshot;
    h.bridge.agentGeneration = "generation-2";
    const after = (await h.invoke(a, { action: "status" }))
      .data as AgentSnapshot;
    expect(after.generation).toBe("generation-2");
    expect(after.entity_id).not.toBe(before.entity_id);
  });
  test("missing pack capability fails explicitly without agent operations", async () => {
    const h = setup(),
      a = h.ctx("a");
    h.bridge.agentGeneration = null;
    h.service.opened(a);
    expect((await h.invoke(a, { action: "join" })).message).toBe(
      "UNSUPPORTED_AGENT_API"
    );
    expect(h.calls).toHaveLength(0);
  });
  test("caller request IDs are preserved on the wire", async () => {
    const h = setup(),
      a = h.ctx("a");
    h.service.opened(a);
    await h.invoke(a, { action: "jump", request_id: "retry-me" });
    expect(h.calls[h.calls.length - 1]?.input.request_id).toBe("retry-me");
  });
});

test("reconnect during release retains the new session binding", async () => {
  const h = setup(),
    a = h.ctx("a", "old"),
    b = h.ctx("a", "new");
  h.service.opened(a);
  await h.invoke(a, { action: "join" });
  let unblock!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => {
      unblock = r;
    }),
    waiting = new Promise<void>((r) => {
      entered = r;
    });
  const original = h.bridge.enqueueTask;
  h.bridge.enqueueTask = async (t) => {
    if (t.type === "agentOp" && t.op === "release") {
      entered();
      await gate;
    }
    return original(t);
  };
  a.closed = true;
  const closing = h.service.closed(a);
  await waiting;
  h.service.opened(b);
  unblock();
  await closing;
  expect((await h.invoke(b, { action: "join" })).success).toBe(true);
});
test("known old-generation action IDs cannot replay after world restart", async () => {
  const h = setup(),
    a = h.ctx("a");
  h.service.opened(a);
  await h.invoke(a, { action: "jump", request_id: "before-restart" });
  h.bridge.agentGeneration = "generation-2";
  expect(
    (await h.invoke(a, { action: "status", action_id: "before-restart" }))
      .message
  ).toBe("WORLD_RESTARTED");
  expect(
    (await h.invoke(a, { action: "jump", request_id: "before-restart" }))
      .message
  ).toBe("WORLD_RESTARTED");
  expect(h.calls.filter((t) => t.input.action === "jump")).toHaveLength(1);
});
