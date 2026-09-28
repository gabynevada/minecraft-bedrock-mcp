/** Execute the real pack controller against a deterministic native API boundary. */
import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import type {
  AgentTask,
  AgentInput,
  AgentSnapshot,
} from "../src/agent/protocol.js";
const properties = new Map<string, string | number | boolean>();
let players: FakePlayer[] = [];
let callbacks: (() => void)[] = [];
let tick = 0;
let instance = 0;
class FakePlayer {
  nameTag: string;
  isValid = true;
  id: string;
  selectedSlotIndex = 0;
  skinWritable = true;
  location = { x: 24, y: -60, z: 20 };
  skin = { armSize: "Wide", skinColor: { red: 0, green: 0, blue: 0 } };
  constructor(public name: string) {
    this.nameTag = name;
    this.id = `entity-${++instance}`;
  }
  getHeadLocation() {
    return { ...this.location, y: this.location.y + 1.6 };
  }
  getRotation() {
    return { x: 0, y: 0 };
  }
  getComponent(id: string) {
    if (id === "minecraft:health") return { currentValue: 20 };
    if (id === "minecraft:equippable")
      return { getEquipment: () => undefined, setEquipment: () => true };
    return undefined;
  }
  get dimension() {
    return dimension;
  }
  setSkin(skin: typeof this.skin) {
    if (this.skinWritable) this.skin = structuredClone(skin);
  }
  setRotation() {}
  stopMoving() {}
  stopBreakingBlock() {}
  stopInteracting() {}
  stopUsingItem() {}
  stopSwimming() {}
  moveRelative() {}
  disconnect() {
    this.isValid = false;
  }
}
const dimension = {
  id: "minecraft:overworld",
  getBlock: (p: { x: number; y: number; z: number }) => ({
    isAir: p.y >= -60,
    isLiquid: false,
  }),
};
await mock.module("@minecraft/server", () => ({
  world: {
    getDynamicPropertyIds: () => [...properties.keys()],
    getDynamicProperty: (k: string) => properties.get(k),
    setDynamicProperty: (
      k: string,
      v: string | number | boolean | undefined
    ) => (v === undefined ? properties.delete(k) : properties.set(k, v)),
    getAllPlayers: () => players.filter((p) => p.isValid),
    getDimension: () => dimension,
  },
  system: {
    get currentTick() {
      return tick;
    },
    runInterval: (fn: () => void) => callbacks.push(fn),
  },
  GameMode: {
    Survival: "survival",
    Creative: "creative",
    Adventure: "adventure",
  },
  Direction: { Up: "Up" },
  EquipmentSlot: {
    Head: "Head",
    Chest: "Chest",
    Legs: "Legs",
    Feet: "Feet",
    Offhand: "Offhand",
    Mainhand: "Mainhand",
  },
  ItemStack: class {},
  ItemLockMode: { none: "none" },
  EnchantmentTypes: { get: () => undefined },
}));
await mock.module("@minecraft/server-gametest", () => ({
  spawnSimulatedPlayer: (_pos: unknown, name: string) => {
    const p = new FakePlayer(name);
    players.push(p);
    return p;
  },
  getPlayerSkin: (p: FakePlayer) => structuredClone(p.skin),
  PersonaArmSize: { Slim: "Slim", Wide: "Wide" },
}));
let controller: {
  agentGeneration: string;
  handleAgent(
    task: AgentTask,
    jobStep?: boolean
  ): {
    id: string;
    statusCode: number;
    statusMessage: string;
    data?: unknown;
  };
};
let moduleIndex = 0;
async function reload() {
  callbacks = [];
  controller = await import(
    `../behavior-pack/src/agent-controller.ts?test=${++moduleIndex}`
  );
}
beforeEach(async () => {
  properties.clear();
  players = [];
  tick = 0;
  await reload();
});
function call(
  input: AgentInput,
  owner = "owner",
  op: AgentTask["op"] = "command",
  access?: AgentTask["access"],
  jobStep = false
) {
  return controller.handleAgent(
    {
      type: "agentOp",
      id: "task",
      identity: input.agent_id ?? input.agent ?? "",
      owner,
      ...(access ? { access } : {}),
      generation: controller.agentGeneration,
      expires: Date.now() + 10000,
      op,
      profile: {
        mode: "manual",
        name: "Default",
        spawn: { x: 24, y: -60, z: 20 },
        dimension: "overworld",
        gamemode: "survival",
      },
      input,
    },
    jobStep
  );
}
const data = (r: ReturnType<typeof call>) => r.data as AgentSnapshot;
function advance(count: number) {
  for (let i = 0; i < count; i++) {
    tick++;
    for (const fn of callbacks) fn();
  }
}
test("real controller creates multiple identities, renames registry and rejects collisions", () => {
  const a = call({ action: "create", name: "Builder", request_id: "create-a" });
  const b = call({ action: "create", name: "Farmer", request_id: "create-b" });
  expect(a.statusCode).toBe(0);
  expect(data(a).agent_id).not.toBe(data(b).agent_id);
  expect(
    call({
      action: "rename",
      agent: "Builder",
      name: "Architect",
      request_id: "rename",
    }).statusCode
  ).toBe(0);
  expect(call({ action: "status", agent: "Builder" }).statusMessage).toBe(
    "AGENT_NOT_FOUND"
  );
  expect(data(call({ action: "status", agent: "Architect" })).entity_id).toBe(
    data(a).entity_id
  );
  expect(
    call({
      action: "rename",
      agent: "Architect",
      name: "farmer",
      request_id: "collision",
    }).statusMessage
  ).toBe("NAME_IN_USE");
});
test("real controller queues same-player work and stop cancels each result", () => {
  call({ action: "create", name: "Builder", request_id: "create" });
  const move = call({
    action: "move",
    agent: "Builder",
    forward: 1,
    duration_ms: 1000,
    request_id: "move",
  });
  const turn = call({
    action: "turn",
    agent: "Builder",
    yaw: 90,
    request_id: "turn",
  });
  expect(data(move).action?.state).toBe("running");
  expect(data(turn).action?.state).toBe("queued");
  call({ action: "stop", agent: "Builder", request_id: "stop" });
  expect(
    call({ action: "status", agent: "Builder", action_id: "turn" }).statusCode
  ).toBe(-1);
  expect(
    data(call({ action: "status", agent: "Builder", action_id: "move" })).action
      ?.state
  ).toBe("cancelled");
});
test("queued rename follows immutable player and collision rechecks at execution", () => {
  call({ action: "create", name: "A", request_id: "create-a" });
  call({ action: "create", name: "B", request_id: "create-b" });
  call({
    action: "move",
    agent: "A",
    forward: 0,
    duration_ms: 100,
    request_id: "wait",
  });
  call({
    action: "rename",
    agent: "A",
    name: "Reserved",
    request_id: "queued",
  });
  call({ action: "rename", agent: "B", name: "Reserved", request_id: "other" });
  advance(5);
  expect(
    call({ action: "status", agent: "A", action_id: "queued" }).statusMessage
  ).toBe("NAME_IN_USE");
});
test("appearance profile survives suspension and a fresh script registry", async () => {
  const first = data(
    call({ action: "create", name: "Builder", request_id: "create" })
  );
  expect(
    call({
      action: "appearance",
      agent: "Builder",
      appearance: { arm_size: "Slim" },
      request_id: "skin",
    }).statusCode
  ).toBe(0);
  call({ action: "leave", agent: "Builder", request_id: "leave" });
  players = [];
  await reload();
  const restored = data(
    call({ action: "join", agent: "Builder", request_id: "join" })
  );
  expect(restored.agent_id).toBe(first.agent_id);
  expect(restored.appearance?.arm_size).toBe("Slim");
  expect(restored.entity_id).not.toBe(first.entity_id);
});
test("lifecycle retry after reload returns receipt without repeating its effect", async () => {
  call({ action: "create", name: "Builder", request_id: "create" });
  call({
    action: "rename",
    agent: "Builder",
    name: "Architect",
    request_id: "rename",
  });
  call({ action: "leave", agent: "Architect", request_id: "leave" });
  players = [];
  await reload();
  const before = data(call({ action: "status", agent: "Architect" }));
  const retry = call({
    action: "create",
    name: "Builder",
    request_id: "create",
  });
  expect(data(retry).agent_id).toBe(before.agent_id);
  expect(data(retry).lifecycle).toBe("absent");
  expect(players).toHaveLength(0);
});
test("unverified item transfer is blocked after reload", async () => {
  const first = data(
    call({ action: "create", name: "Builder", request_id: "create" })
  );
  const key = `mcp_agents:${first.agent_id}`;
  const record = JSON.parse(properties.get(key) as string);
  record.equipmentState = "transferring";
  properties.set(key, JSON.stringify(record));
  players = [];
  await reload();
  expect(
    call({ action: "join", agent: "Builder", request_id: "join" }).statusMessage
  ).toContain("EQUIPMENT_RECOVERY_REQUIRED");
  expect(players).toHaveLength(0);
});
test("session release cancels work without deleting the world record", () => {
  const first = data(
    call({ action: "create", name: "Builder", request_id: "create" })
  );
  call({
    action: "move",
    agent: "Builder",
    forward: 1,
    duration_ms: 1000,
    request_id: "move",
  });
  call({ action: "status", agent: "Builder" }, "owner", "release");
  expect(properties.has(`mcp_agents:${first.agent_id}`)).toBe(true);
  expect(
    data(call({ action: "join", agent: "Builder", request_id: "join" }, "next"))
      .entity_id
  ).toBe(first.entity_id);
});

test("removed create retries cannot recreate a player, removal retries cannot delete a replacement", async () => {
  call({ action: "create", name: "Builder", request_id: "create-old" });
  expect(
    call({ action: "remove", agent: "Builder", request_id: "remove-old" })
      .statusCode
  ).toBe(0);
  expect(
    call({ action: "create", name: "Builder", request_id: "create-old" })
      .statusMessage
  ).toBe("AGENT_REMOVED");
  const replacement = data(
    call({ action: "create", name: "Builder", request_id: "create-new" })
  );
  expect(
    call({ action: "remove", agent: "Builder", request_id: "remove-old" })
      .statusCode
  ).toBe(0);
  expect(data(call({ action: "status", agent: "Builder" })).agent_id).toBe(
    replacement.agent_id
  );
  players = [];
  await reload();
  expect(
    call({ action: "create", name: "Builder", request_id: "create-old" })
      .statusMessage
  ).toBe("AGENT_REMOVED");
});

test("unsupported skin application retains previous appearance", () => {
  call({ action: "create", name: "Builder", request_id: "create" });
  players[0]!.skinWritable = false;
  const before = data(call({ action: "status", agent: "Builder" }));
  expect(
    call({
      action: "appearance",
      agent: "Builder",
      appearance: { arm_size: "Slim" },
      request_id: "skin",
    }).statusMessage
  ).toContain("APPEARANCE_UNSUPPORTED");
  expect(data(call({ action: "status", agent: "Builder" })).appearance).toEqual(
    before.appearance
  );
});
test("create and rename retries return their own result after later failures or collisions", () => {
  const original = data(
    call({ action: "create", name: "Builder", request_id: "create" })
  );
  call({
    action: "rename",
    agent: "Builder",
    name: "Architect",
    request_id: "rename",
  });
  call({
    action: "rename",
    agent: "Architect",
    name: "Foreman",
    request_id: "new-name",
  });
  call({ action: "create", name: "Architect", request_id: "other" });
  const retry = call({
    action: "rename",
    agent_id: original.agent_id!,
    name: "Architect",
    request_id: "rename",
  });
  expect(retry.statusCode).toBe(0);
  expect(data(retry).name).toBe("Foreman");
  call({
    action: "rename",
    agent: "Foreman",
    name: "Architect",
    request_id: "fail",
  });
  const created = call({
    action: "create",
    name: "Builder",
    request_id: "create",
  });
  expect(created.statusCode).toBe(0);
  expect(data(created).action?.action).toBe("create");
});

const team = { role: "agent" as const, principal: "team", maxAgents: 2 };
const other = { role: "agent" as const, principal: "other", maxAgents: 2 };
function restricted(
  input: AgentInput,
  access = team,
  owner = "team-session",
  op: AgentTask["op"] = "command"
) {
  return call(input, owner, op, access);
}
test("restricted ownership protects reads, mutations, retries and list across principals", () => {
  const created = data(
    restricted({ action: "create", name: "A", request_id: "create" })
  );
  call({ action: "create", name: "Admin", request_id: "admin" });
  for (const action of [
    "status",
    "inventory",
    "join",
    "stop",
    "rename",
    "appearance",
  ] as const) {
    expect(
      restricted(
        { action, agent_id: created.agent_id!, name: "Hijack", appearance: {} },
        other
      ).statusMessage
    ).toBe("AGENT_ACCESS_DENIED");
  }
  expect(
    restricted({ action: "create", name: "A", request_id: "create" }, other)
      .statusMessage
  ).toBe("AGENT_ACCESS_DENIED");
  expect(restricted({ action: "status", agent: "Admin" }).statusMessage).toBe(
    "AGENT_ACCESS_DENIED"
  );
  const list = restricted({ action: "list" }).data as {
    agents: AgentSnapshot[];
  };
  expect(list.agents.map((a) => a.name)).toEqual(["A"]);
  expect(
    (restricted({ action: "list" }, other).data as { agents: unknown[] }).agents
  ).toHaveLength(0);
  expect(
    restricted(
      { action: "status", agent: "A" },
      other,
      "other-session",
      "perception"
    ).statusMessage
  ).toBe("AGENT_ACCESS_DENIED");
});
test("restricted quota is principal-wide and survives a registry reload", async () => {
  restricted({ action: "create", name: "A", request_id: "a" });
  restricted(
    { action: "create", name: "B", request_id: "b" },
    team,
    "second-session"
  );
  expect(
    restricted({ action: "create", name: "C", request_id: "c" }).statusMessage
  ).toBe("AGENT_QUOTA_EXCEEDED");
  players = [];
  await reload();
  expect(
    restricted(
      { action: "create", name: "C", request_id: "c" },
      team,
      "new-session"
    ).statusMessage
  ).toBe("AGENT_QUOTA_EXCEEDED");
  expect(
    restricted({ action: "status", agent: "A" }, other).statusMessage
  ).toBe("AGENT_ACCESS_DENIED");
  expect(restricted({ action: "status", agent: "A" }).statusCode).toBe(0);
  expect(
    restricted({ action: "join", agent: "A", request_id: "join" }).statusMessage
  ).toContain("AGENT_RECOVERY_REQUIRED");
  // Only a trusted administrator can recover an absent character.
  expect(
    call({ action: "join", agent: "A", request_id: "recover" }).statusCode
  ).toBe(0);
});
test("restricted reconnect retains the live entity and blocks lifecycle/spawn escapes", () => {
  const first = data(
    restricted({ action: "create", name: "A", request_id: "a" })
  );
  players[0]!.location = { x: 30, y: -60, z: 24 };
  restricted({ action: "status", agent: "A" }, team, "team-session", "release");
  const resumed = data(
    restricted(
      { action: "join", agent: "A", request_id: "join" },
      team,
      "new-session"
    )
  );
  expect(resumed.entity_id).toBe(first.entity_id);
  expect(resumed.position).toEqual({ x: 30, y: -60, z: 24 });
  for (const action of ["leave", "remove"] as const)
    expect(restricted({ action, agent: "A" }).statusMessage).toBe(
      "FORBIDDEN_ACTION"
    );
  for (const action of ["create", "join"] as const)
    expect(
      restricted({ action, agent: "A", name: "B", spawn: { x: 0, y: 0, z: 0 } })
        .statusMessage
    ).toBe("SPAWN_OVERRIDE_FORBIDDEN");
  expect(
    restricted({ action: "batch", agent: "A", steps: [{ action: "leave" }] })
      .statusMessage
  ).toBe("FORBIDDEN_ACTION");
});

test("released restricted character remains physical after normal suspension grace", () => {
  restricted({ action: "create", name: "A", request_id: "a" });
  restricted({ action: "status", agent: "A" }, team, "team-session", "release");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
  try {
    advance(10);
    expect(players[0]!.isValid).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test("visual readback excludes inventory and partial visibility samples head/bounds", async () => {
  const { entityVisual, entityInSight } =
    await import("../behavior-pack/src/entity-visual.js");
  const calls: string[] = [];
  const p = {
    getAABB: () => ({
      center: { x: 0, y: 0.9, z: 4 },
      extent: { x: 0.3, y: 0.9, z: 0.3 },
    }),
    getHeadLocation: () => ({ x: 0, y: 1.6, z: 4 }),
    getRotation: () => ({ x: 0, y: 90 }),
    getComponent: (id: string) => {
      calls.push(id);
      if (id === "minecraft:equippable")
        return {
          getEquipment: (slot: string) =>
            slot === "Head"
              ? {
                  typeId: "minecraft:diamond_helmet",
                  nameTag: "private",
                  lore: ["secret"],
                }
              : undefined,
        };
      if (id === "minecraft:color") return { value: 14 };
      return undefined;
    },
    dimension: {
      getBlockFromRay: (_eye: unknown, dir: { y: number }) =>
        dir.y < 0 ? {} : undefined,
    },
  };
  const e = p as unknown as Parameters<typeof entityVisual>[0];
  const visual = entityVisual(e);
  expect(visual.height).toBe(1.8);
  expect(visual.equipment).toEqual({ head: "minecraft:diamond_helmet" });
  expect(visual.color).toBe(14);
  expect(calls).not.toContain("minecraft:inventory");
  expect(entityInSight(e, { x: 0, y: 1.5, z: 0 })).toBe(true);
  p.dimension.getBlockFromRay = () => ({});
  expect(entityInSight(e, { x: 0, y: 1.5, z: 0 })).toBe(false);
});

test("request cancellation stops only its action and preserves the next queued action", () => {
  call({
    action: "create",
    name: "CancelBuilder",
    request_id: "create-cancel",
  });
  call({
    action: "move",
    agent: "CancelBuilder",
    forward: 1,
    duration_ms: 1000,
    request_id: "cancel-move",
  });
  call({
    action: "turn",
    agent: "CancelBuilder",
    yaw: 90,
    request_id: "keep-turn",
  });
  expect(
    call(
      { action: "status", agent: "CancelBuilder", action_id: "cancel-move" },
      "intruder",
      "cancel"
    ).statusMessage
  ).toBe("CONTROL_IN_USE");
  call(
    { action: "status", agent: "CancelBuilder", action_id: "cancel-move" },
    "owner",
    "cancel"
  );
  expect(
    data(
      call({
        action: "status",
        agent: "CancelBuilder",
        action_id: "cancel-move",
      })
    ).action?.state
  ).toBe("cancelled");
  advance(12);
  expect(
    data(
      call({ action: "status", agent: "CancelBuilder", action_id: "keep-turn" })
    ).action?.state
  ).toBe("completed");
});

test("request cancellation removes a queued action without stopping the running action", () => {
  call({ action: "create", name: "CancelQueue", request_id: "create-queue" });
  call({
    action: "move",
    agent: "CancelQueue",
    forward: 1,
    duration_ms: 1000,
    request_id: "keep-move",
  });
  call({
    action: "turn",
    agent: "CancelQueue",
    yaw: 90,
    request_id: "cancel-turn",
  });
  call(
    { action: "status", agent: "CancelQueue", action_id: "cancel-turn" },
    "owner",
    "cancel"
  );
  expect(
    data(
      call({ action: "status", agent: "CancelQueue", action_id: "keep-move" })
    ).action?.state
  ).toBe("running");
  expect(
    data(
      call({ action: "status", agent: "CancelQueue", action_id: "cancel-turn" })
    ).action?.state
  ).toBe("cancelled");
});

test("cancelling a batch preserves unrelated queued work", () => {
  call({ action: "create", name: "CancelBatch", request_id: "cb-create" });
  call({
    action: "batch",
    agent: "CancelBatch",
    request_id: "cb-batch",
    steps: [
      { action: "move", forward: 1, duration_ms: 5000 },
      { action: "turn", yaw: 90 },
    ],
  });
  advance(1);
  call({
    action: "turn",
    agent: "CancelBatch",
    yaw: 180,
    request_id: "cb-next",
  });
  call(
    { action: "status", agent: "CancelBatch", action_id: "cb-batch" },
    "owner",
    "cancel"
  );
  expect(
    data(
      call({ action: "status", agent: "CancelBatch", action_id: "cb-batch" })
    ).action?.state
  ).toBe("cancelled");
  advance(12);
  expect(
    data(call({ action: "status", agent: "CancelBatch", action_id: "cb-next" }))
      .action?.state
  ).toBe("completed");
});

test("50,000 job steps keep character receipts bounded and ordinary retry protection intact", () => {
  call({
    action: "create",
    name: "StreamBuilder",
    request_id: "create-stream",
  });
  advance(2);
  for (let i = 0; i < 50_000; i++) {
    const r = call(
      {
        action: "turn",
        agent: "StreamBuilder",
        yaw: 0,
        request_id: `job:stream:${i}`,
      },
      "owner",
      "command",
      undefined,
      true
    );
    if (r.statusCode < 0) throw new Error(r.statusMessage);
    advance(10);
  }
  const r = call({
    action: "turn",
    agent: "StreamBuilder",
    yaw: 0,
    request_id: "ordinary-after-job",
  });
  expect(r.statusCode).toBe(0);
  advance(10);
  expect(
    data(
      call({
        action: "turn",
        agent: "StreamBuilder",
        yaw: 0,
        request_id: "ordinary-after-job",
      })
    ).action?.state
  ).toBe("completed");
  expect(
    call({
      action: "turn",
      agent: "StreamBuilder",
      yaw: 30,
      request_id: "ordinary-after-job",
    }).statusMessage
  ).toBe("REQUEST_ID_CONFLICT");
});

test("50,000 steps through ordinary agent batches share parent receipts", () => {
  call({
    action: "create",
    name: "BatchStream",
    request_id: "create-batch-stream",
  });
  advance(2);
  let last: AgentInput | undefined;
  for (let offset = 0; offset < 50_000; offset += 64) {
    last = {
      action: "batch",
      agent: "BatchStream",
      request_id: `page-${offset}`,
      steps: Array.from({ length: Math.min(64, 50_000 - offset) }, () => ({
        action: "move" as const,
        forward: 0,
        duration_ms: 50,
      })),
    };
    const result = call(last);
    if (result.statusCode < 0) throw new Error(result.statusMessage);
    const action = data(result).action!;
    for (let ticks = 0; action.state === "running" && ticks < 200; ticks++)
      advance(1);
    if (action.state !== "completed") throw new Error(JSON.stringify(action));
  }
  expect(data(call(last!)).action?.state).toBe("completed");
  expect(
    call({
      action: "batch",
      agent: "BatchStream",
      request_id: "page-0",
      steps: [{ action: "turn", yaw: 0 }],
    }).statusMessage
  ).toBe("ACTION_EXPIRED");
  expect(
    call({
      action: "turn",
      agent: "BatchStream",
      yaw: 0,
      request_id: "after-batches",
    }).statusCode
  ).toBe(0);
});
