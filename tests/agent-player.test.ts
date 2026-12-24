import { describe, expect, test } from "bun:test";
import { agentSchema } from "../src/agent/schema.js";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { PlayerTool } from "../src/tools/core/player.js";
import { LookTool } from "../src/tools/core/look.js";
import { ObserveTool } from "../src/tools/core/observe.js";
import { AgentService } from "../src/agent/service.js";
import { PackTaskError } from "../src/transport/pack-errors.js";
import type {
  AgentTask,
  AgentSnapshot,
  AgentInput,
} from "../src/agent/protocol.js";
import type { Task, TaskResult } from "../src/transport/pack-bridge.js";
import type { BlockQueryOpArgs, World } from "../src/types/minecraft.js";
function setup(mode = "manual") {
  const calls: AgentTask[] = [];
  let response: AgentSnapshot = {
    identity: "id",
    agent_id: "id",
    name: "Builder",
    generation: "g",
    lifecycle: "alive",
    player_name: "Original",
    display_name: "Builder",
    entity_id: "entity",
    action: null,
  };
  const bridge = {
    isConnected: true,
    agentGeneration: "g" as string | null,
    enqueueTask: async (task: Task): Promise<TaskResult> => {
      if (task.type !== "agentOp") throw new Error("unexpected");
      calls.push(task);
      return {
        id: task.id,
        statusCode: 0,
        statusMessage: "ok",
        data: structuredClone(response),
      };
    },
  };
  const service = new AgentService(bridge, { MCP_AGENT_MODE: mode });
  const ctx: AgentContext = {
    agentId: "connection",
    controllerKey: "session",
    initialized: true,
    closed: false,
  };
  service.opened(ctx);
  const invoke = (input: AgentInput) =>
    agentContext.run(ctx, () => service.execute(input));
  return {
    calls,
    bridge,
    service,
    ctx,
    invoke,
    setResponse: (r: AgentSnapshot) => {
      response = r;
    },
  };
}
test("text-only observation takes one native request and never renders", async () => {
  const h = setup();
  const tool = new ObserveTool(h.service);
  const r = await agentContext.run(h.ctx, () =>
    tool.execute({ agent: "Builder", image: false })
  );
  expect(r.success).toBe(true);
  expect(r.images).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]?.op).toBe("observe");
  expect(
    (await tool.execute({ agent: "Builder", image: false, x: 100 })).success
  ).toBe(false);
  h.ctx.closed = true;
  expect(
    (
      await agentContext.run(h.ctx, () =>
        tool.execute({ agent: "Builder", image: false })
      )
    ).success
  ).toBe(false);
  expect(h.calls).toHaveLength(1);
});

test("image observations reuse the authorized pose and refresh by stable ID after rendering", async () => {
  const h = setup();
  h.ctx.access = { role: "agent", principal: "team" };
  const eye = { x: 12, y: 64.5, z: 34 };
  const calls: string[] = [];
  const send = h.bridge.enqueueTask;
  h.bridge.enqueueTask = async (task) => {
    if (task.type !== "agentOp") throw new Error("unexpected");
    calls.push(task.op === "command" ? task.input.action : task.op);
    const result = await send(task);
    if (task.op === "perception") return { ...result, data: { entities: [] } };
    if (task.op === "observe") return { ...result, data: { tick: 100 } };
    return {
      ...result,
      data: {
        ...(result.data as AgentSnapshot),
        dimension: "minecraft:overworld",
        head_position: eye,
        rotation: { x: 25, y: 90 },
      },
    };
  };
  const tool = new ObserveTool(h.service);
  tool.setWorld({
    getPlayers: async () => [
      {
        name: "Original",
        getLocation: async () => calls.push("getLocation"),
        query: async () => calls.push("query"),
      },
    ],
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      calls.push(args.op);
      expect(args.eye).toEqual(eye);
      return {
        statusCode: 0,
        statusMessage: "",
        data: { rays: [], palette: [] },
      };
    },
  } as unknown as World);
  const result = await agentContext.run(h.ctx, () =>
    tool.execute({ agent: "Builder" })
  );
  expect(result.data).toMatchObject({
    tick: 100,
    render: {
      status: "available",
      view: { camera: { eye, yaw: 90, pitch: 25 } },
    },
  });
  expect(calls).toEqual(["status", "view", "view", "perception", "observe"]);
  for (const task of h.calls.slice(1)) {
    expect(task.input).toEqual({ action: "status", agent_id: "id" });
    expect(task.access).toEqual(h.ctx.access);
  }
});

test("camera perception stops on generation change or controller closure", async () => {
  const h = setup();
  const state = await agentContext.run(h.ctx, () =>
    h.service.selfState({ agent: "Builder" })
  );
  const read = () =>
    agentContext.run(h.ctx, () => h.service.visibleEntities(state));
  h.bridge.agentGeneration = "restarted";
  await expect(read()).rejects.toThrow("WORLD_RESTARTED");
  h.bridge.agentGeneration = "g";
  await h.service.closed(h.ctx);
  await expect(read()).rejects.toThrow("SESSION_NOT_INITIALIZED");
  expect(h.calls).toHaveLength(1);
});

test("observation failures preserve stable causes without exposing transport payloads", async () => {
  const h = setup();
  h.bridge.enqueueTask = async () => {
    throw new PackTaskError(
      "private request https://secret.invalid/token",
      "unknown",
      "PACK_TASK_TIMEOUT"
    );
  };
  const read = () =>
    agentContext.run(h.ctx, () => h.service.observe({ agent: "Builder" }));
  expect(await read()).toEqual({
    success: false,
    message: "PACK_TASK_TIMEOUT",
  });
  h.bridge.enqueueTask = async () => {
    throw new Error("credential=private unexpected content");
  };
  expect(await read()).toEqual({
    success: false,
    message: "OBSERVATION_UNAVAILABLE",
  });
  h.bridge.enqueueTask = async (task) => ({
    id: task.id,
    statusCode: -1,
    statusMessage: "AGENT_NOT_OWNED",
  });
  expect(await read()).toMatchObject({
    success: false,
    message: "AGENT_NOT_OWNED",
  });
});

test("cancelled read-only observations stop waiting without dispatching native cancellation", async () => {
  const h = setup();
  const abort = new AbortController();
  let complete!: (result: TaskResult) => void;
  h.bridge.enqueueTask = async (task) => {
    if (task.type !== "agentOp") throw new Error("unexpected");
    h.calls.push(task);
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  const reading = agentContext.run({ ...h.ctx, signal: abort.signal }, () =>
    h.service.observe({ agent: "Builder" })
  );
  abort.abort();
  expect(await reading).toEqual({
    success: false,
    message: "REQUEST_CANCELLED",
  });
  expect(h.calls.map((task) => task.op)).toEqual(["observe"]);
  complete({ id: h.calls[0]!.id, statusCode: 0, statusMessage: "ok" });
});

test("removing an owned agent stops background lease renewals", async () => {
  const h = setup();
  await h.invoke({ action: "turn", agent: "Builder", yaw: 0, wait_ms: 0 });
  await h.service.sync();
  expect(h.calls.filter((c) => c.op === "lease")).toHaveLength(1);
  await h.invoke({ action: "remove", agent: "Builder", wait_ms: 0 });
  const count = h.calls.length;
  await h.service.sync();
  await h.service.closed(h.ctx);
  expect(h.calls).toHaveLength(count);
  await h.service.stop();
});
describe("named agents", () => {
  test("explicit selectors replace implicit allocation", () => {
    for (const action of ["status", "join", "leave", "remove", "stop"]) {
      expect(agentSchema.safeParse({ action }).success).toBe(false);
      expect(agentSchema.safeParse({ action, agent: "Builder" }).success).toBe(
        true
      );
      expect(agentSchema.safeParse({ action, agent_id: "id" }).success).toBe(
        true
      );
      expect(
        agentSchema.safeParse({ action, agent: "Builder", agent_id: "id" })
          .success
      ).toBe(false);
    }
    expect(
      agentSchema.safeParse({
        action: "create",
        name: "Builder",
        spawn: { x: 0, y: 1, z: 0 },
      }).success
    ).toBe(true);
    expect(
      agentSchema.safeParse({ action: "join", agent: "Builder", name: "New" })
        .success
    ).toBe(false);
    expect(
      agentSchema.safeParse({ action: "create", name: "Two Words" }).success
    ).toBe(false);
  });
  test("appearance rejects unsupported fields and invalid color channels", () => {
    expect(
      agentSchema.safeParse({
        action: "appearance",
        agent: "A",
        appearance: {
          arm_size: "Slim",
          skin_color: { red: 0.5, green: 0, blue: 1 },
        },
      }).success
    ).toBe(true);
    for (const appearance of [
      { skin_color: { red: 2, green: 0, blue: 0 } },
      { height: 2 },
      { skin_url: "https://example.com/a.png" },
    ])
      expect(
        agentSchema.safeParse({ action: "appearance", agent: "A", appearance })
          .success
      ).toBe(false);
  });
  test("movement and placement defaults and exact block coordinates", () => {
    expect(
      agentSchema.parse({
        action: "move",
        agent: "A",
        forward: 1,
        duration_ms: 100,
      })
    ).toMatchObject({ strafe: 0 });
    expect(
      agentSchema.safeParse({
        action: "place",
        agent: "A",
        position: { x: 1, y: 2, z: 3 },
        face: "Up",
      }).success
    ).toBe(true);
    expect(
      agentSchema.safeParse({
        action: "interact",
        agent: "A",
        position: { x: 1, y: 2, z: 3 },
        face: "Up",
      }).success
    ).toBe(true);
    expect(
      agentSchema.safeParse({
        action: "interact",
        agent: "A",
        position: { x: 1.2, y: 2, z: 3 },
      }).success
    ).toBe(false);
  });
  test("batch cannot switch players, inject retry IDs, nest or change lifecycle", () => {
    expect(
      agentSchema.safeParse({
        action: "batch",
        agent: "A",
        steps: [
          { action: "turn", yaw: 0 },
          { action: "move", forward: 1, duration_ms: 100 },
        ],
      }).success
    ).toBe(true);
    for (const step of [
      { action: "remove" },
      { action: "turn", yaw: 0, agent: "B" },
      { action: "turn", yaw: 0, request_id: "x" },
      { action: "batch", steps: [] },
    ])
      expect(
        agentSchema.safeParse({ action: "batch", agent: "A", steps: [step] })
          .success
      ).toBe(false);
  });
  test("opening a session never creates a player", async () => {
    const h = setup();
    await h.service.sync();
    expect(h.calls).toHaveLength(0);
    await h.service.stop();
  });
  test("same session can address multiple players without rewriting names", async () => {
    const h = setup();
    await Promise.all([
      h.invoke({ action: "turn", agent: "Builder", yaw: 0, wait_ms: 0 }),
      h.invoke({ action: "turn", agent: "Farmer", yaw: 90, wait_ms: 0 }),
    ]);
    expect(h.calls.map((c) => c.input.agent)).toEqual(["Builder", "Farmer"]);
    expect(h.calls.every((c) => c.owner === "session")).toBe(true);
    await h.service.stop();
  });
  test("self resolution requires explicit identity and uses actual Minecraft name", async () => {
    const h = setup();
    await expect(
      agentContext.run(h.ctx, () => h.service.self())
    ).rejects.toThrow("AGENT_TARGET_REQUIRED");
    expect(
      await agentContext.run(h.ctx, () => h.service.self({ agent: "Builder" }))
    ).toBe("Original");
    await h.service.stop();
  });
  test("closing controller releases known players without deleting them", async () => {
    const h = setup();
    await h.invoke({ action: "join", agent: "Builder" });
    await h.service.closed(h.ctx);
    expect(h.calls[h.calls.length - 1]).toMatchObject({
      op: "release",
      input: { agent_id: "id" },
    });
    expect(h.calls.some((c) => c.input.action === "remove")).toBe(false);
  });
  test("disabled mode and unavailable world return explicit failures", async () => {
    const h = setup("off");
    expect((await h.invoke({ action: "list" })).message).toContain(
      "AGENT_DISABLED"
    );
    expect(h.calls).toHaveLength(0);
    const a = setup();
    a.bridge.isConnected = false;
    expect((await a.invoke({ action: "list" })).message).toBe(
      "WORLD_UNAVAILABLE"
    );
    a.bridge.isConnected = true;
    a.bridge.agentGeneration = null;
    expect((await a.invoke({ action: "list" })).message).toBe(
      "UNSUPPORTED_AGENT_API"
    );
  });
  test("queued action polling follows immutable ID", async () => {
    const h = setup();
    h.setResponse({
      identity: "id",
      agent_id: "id",
      generation: "g",
      lifecycle: "alive",
      player_name: "Original",
      display_name: "Renamed",
      entity_id: "e",
      action: {
        action_id: "retry",
        action: "turn",
        state: "queued",
        reason: null,
        elapsed_ticks: 0,
        evidence: {},
      },
    });
    await h.invoke({
      action: "turn",
      agent: "Builder",
      yaw: 0,
      request_id: "retry",
      // Leave time to enter the poll loop even across a clock tick.
      wait_ms: 50,
    });
    expect(h.calls[h.calls.length - 1]?.input).toEqual({
      action: "status",
      agent_id: "id",
      action_id: "retry",
    });
    await h.service.stop();
  });
});

test("player and look advertise named selectors while retaining player actions", () => {
  const player = new PlayerTool();
  const look = new LookTool();
  expect(player.inputSchema.properties["action"]?.enum).toContain("teleport");
  for (const tool of [player, look]) {
    expect(tool.inputSchema.properties["agent"]).toBeDefined();
    expect(tool.inputSchema.properties["agent_id"]).toBeDefined();
    expect(tool.inputSchema.properties["target"]).toBeUndefined();
  }
});

test("restricted credentials ignore client-selected profiles and carry trusted principal policy", async () => {
  const calls: AgentTask[] = [];
  const service = new AgentService(
    {
      isConnected: true,
      agentGeneration: "g",
      enqueueTask: async (task) => {
        if (task.type !== "agentOp") throw new Error("unexpected");
        calls.push(task);
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "ok",
          data: { agents: [] },
        };
      },
    },
    {
      MCP_AGENT_MODE: "manual",
      MCP_AGENT_SPAWN: '{"x":24,"y":-60,"z":20}',
      MCP_AGENT_PROFILES: JSON.stringify({
        admin: {
          mode: "manual",
          name: "Creative",
          spawn: { x: 0, y: 10, z: 0 },
          gamemode: "creative",
        },
      }),
    }
  );
  const context: AgentContext = {
    controllerKey: "session",
    agentId: "admin",
    initialized: true,
    closed: false,
    access: { role: "agent", principal: "team", maxAgents: 2 },
  };
  service.opened(context);
  await agentContext.run(context, () =>
    service.execute({ action: "create", name: "Builder" })
  );
  expect(calls[0]?.profile).toMatchObject({
    gamemode: "survival",
    spawn: { x: 24, y: -60, z: 20 },
  });
  expect(calls[0]?.access).toMatchObject({
    role: "agent",
    principal: "team",
    maxAgents: 2,
  });
  const before = calls.length;
  for (const input of [
    { action: "leave", agent: "Builder" },
    { action: "create", name: "B", spawn: { x: 1, y: 2, z: 3 } },
    { action: "batch", agent: "Builder", steps: [{ action: "remove" }] },
  ] as AgentInput[]) {
    expect(
      (await agentContext.run(context, () => service.execute(input))).success
    ).toBe(false);
  }
  expect(calls).toHaveLength(before);
});

test("a late create response releases its lease if the application controller already closed", async () => {
  const { bridge, service, ctx, invoke, calls } = setup();
  const enqueue = bridge.enqueueTask;
  let complete!: () => void;
  const delayed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  bridge.enqueueTask = async (task) => {
    if (task.type === "agentOp" && task.input.action === "create")
      await delayed;
    return enqueue(task);
  };
  const creating = invoke({ action: "create", name: "Builder" });
  await service.closed(ctx);
  complete();
  expect((await creating).success).toBe(false);
  expect(calls[calls.length - 1]?.op).toBe("release");
});

test("status and vision snapshots do not poll private running job steps", async () => {
  const h = setup();
  const initial = await h.invoke({ action: "status", agent: "Builder" });
  h.setResponse({
    ...(initial.data as AgentSnapshot),
    action: {
      action_id: "job:bulk:9000",
      action: "move",
      state: "running",
      reason: null,
      elapsed_ticks: 0,
      evidence: {},
    },
  });
  h.calls.length = 0;
  h.ctx.sequence = true;
  const result = await h.invoke({ action: "status", agent: "Builder" });
  expect(result.success).toBe(true);
  expect(h.calls).toHaveLength(1);
  const snapshot = await agentContext.run(h.ctx, () =>
    h.service.selfState({ agent: "Builder" })
  );
  expect(snapshot.player_name).toBe("Original");
  expect(h.calls).toHaveLength(2);
  expect(h.calls.every((c) => c.input.action_id === undefined)).toBe(true);
});

test("internal protection behaviors cannot be injected through the public agent schema", () => {
  expect(
    agentSchema.safeParse({
      action: "behavior",
      agent: "Guardian",
      behavior: { kind: "engage", registration: "invented" },
    }).success
  ).toBe(false);
  expect(
    agentSchema.safeParse({
      action: "attack",
      agent: "Guardian",
      behavior: { kind: "engage", registration: "invented" },
    }).success
  ).toBe(false);
});

test("slow renewal is isolated, obsolete rejections cannot retire a reacquisition, and definitive loss stops renewals", async () => {
  const h = setup();
  const original = h.bridge.enqueueTask;
  const peer = { ...h.ctx, controllerKey: "other" };
  h.service.opened(peer);
  let complete!: (r: TaskResult) => void;
  let old = 0,
    other = 0;
  h.bridge.enqueueTask = async (task) => {
    if (task.type !== "agentOp" || task.op !== "lease") return original(task);
    if (task.owner === "other") {
      other++;
      return original(task);
    }
    old++;
    if (old === 1)
      return new Promise((resolve) => {
        complete = resolve;
      });
    if (old === 2) throw Error("lost");
    return { id: task.id, statusCode: -1, statusMessage: "CONTROL_IN_USE" };
  };
  const turn = {
    action: "turn",
    agent: "Builder",
    yaw: 0,
    wait_ms: 0,
  } as const;
  await h.invoke(turn);
  await agentContext.run(peer, () => h.service.execute(turn));
  const first = h.service.sync();
  await Bun.sleep(0);
  await h.service.sync();
  expect([old, other]).toEqual([1, 2]);
  await h.invoke(turn);
  complete({ id: "old", statusCode: -1, statusMessage: "CONTROL_IN_USE" });
  await first;
  await h.service.sync();
  await h.service.sync();
  await h.service.sync();
  expect([old, other]).toEqual([3, 5]);
  h.bridge.agentGeneration = "replacement";
  await h.service.sync();
  await h.service.stop();
  expect([old, other]).toEqual([3, 5]);
  expect(h.calls.some((c) => c.op === "release")).toBe(false);
});
test("a job transfer only retires the lease present at submission", async () => {
  const h = setup();
  const turn = {
    action: "turn",
    agent: "Builder",
    yaw: 0,
    wait_ms: 0,
  } as const;
  await h.invoke(turn);
  const prepare = () =>
    agentContext.run(h.ctx, () =>
      h.service.captureTransfer(h.service.jobActor({ agent: "Builder" }))
    );
  const old = prepare();
  await h.invoke(turn);
  old("id");
  await h.service.sync();
  expect(h.calls.filter((c) => c.op === "lease")).toHaveLength(1);
  prepare()("id");
  await h.service.sync();
  await h.service.stop();
  expect(
    h.calls.filter((c) => c.op === "lease" || c.op === "release")
  ).toHaveLength(1);
});
test("renewal fanout is bounded and waiting owners get the next turn", async () => {
  const h = setup();
  const send = h.bridge.enqueueTask;
  let resume!: () => void;
  const delayed = new Promise<void>((r) => {
    resume = r;
  });
  const renewed: string[] = [];
  h.bridge.enqueueTask = async (task) => {
    if (task.type === "agentOp" && task.op === "lease") {
      renewed.push(task.owner);
      await delayed;
    }
    return send(task);
  };
  for (let i = 0; i < 40; i++) {
    const ctx = { ...h.ctx, controllerKey: String(i) };
    h.service.opened(ctx);
    await agentContext.run(ctx, () =>
      h.service.execute({
        action: "turn",
        agent: "Builder",
        yaw: 0,
        wait_ms: 0,
      })
    );
  }
  const pending = h.service.sync();
  await h.service.sync();
  expect(renewed.length).toBe(32);
  resume();
  await pending;
  await h.service.sync();
  expect(new Set(renewed.slice(0, 40)).size).toBe(40);
  await h.service.stop();
});

test("a profile named like an object member cannot switch a disabled mode on", async () => {
  const h = setup("off");
  for (const agentId of ["constructor", "toString", "__proto__"]) {
    h.ctx.agentId = agentId;
    expect((await h.invoke({ action: "list" })).message).toContain(
      "AGENT_DISABLED"
    );
  }
  expect(h.calls).toHaveLength(0);
});

test("a refused action that took control is released with its controller", async () => {
  const h = setup();
  const send = h.bridge.enqueueTask;
  let refusal: Partial<TaskResult> = {
    statusCode: -1,
    statusMessage: "TARGET_REQUIRED",
  };
  h.bridge.enqueueTask = async (task) => ({
    ...(await send(task)),
    ...refusal,
  });
  await h.invoke({ action: "attack", agent: "Builder" });
  await h.service.closed(h.ctx);
  expect(h.calls.map((c) => c.op)).toEqual(["command", "release"]);
  // Without a snapshot the pack gave no control, so there is nothing to release.
  h.calls.length = 0;
  h.service.opened(h.ctx);
  refusal = {
    statusCode: -1,
    statusMessage: "CONTROL_IN_USE",
    data: undefined,
  };
  await h.invoke({ action: "attack", agent: "Builder" });
  await h.service.closed(h.ctx);
  expect(h.calls.map((c) => c.op)).toEqual(["command"]);
});

test("an absent character is reported as not joined", async () => {
  const h = setup();
  const { player_name: _name, ...absent } = {
    identity: "id",
    agent_id: "id",
    name: "Builder",
    generation: "g",
    lifecycle: "alive" as const,
    player_name: "Original",
    display_name: "Builder",
    entity_id: "entity",
    action: null,
  };
  h.setResponse({ ...absent, player_name: null } as AgentSnapshot);
  await expect(
    agentContext.run(h.ctx, () => h.service.selfState({ agent: "Builder" }))
  ).rejects.toThrow("NOT_JOINED");
});

test("malformed settings are named without quoting them", () => {
  for (const name of ["MCP_AGENT_PROFILES", "MCP_AGENT_SPAWN"]) {
    let message = "";
    try {
      new AgentService({} as ConstructorParameters<typeof AgentService>[0], {
        [name]: '{"a": secret}',
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(`${name} must be valid JSON`);
    expect(message).not.toContain("secret");
  }
});
