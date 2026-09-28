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
type Hurt = {
  hurtEntity: FakePlayer;
  damage: number;
  damageSource: { damagingEntity?: FakePlayer; cause: string };
};
const hurtCallbacks: ((event: Hurt) => void)[] = [];
class FakePlayer {
  rotation = { x: 0, y: 0 };
  nameTag: string;
  isValid = true;
  id: string;
  selectedSlotIndex = 0;
  typeId = "minecraft:player";
  health = 20;
  skinWritable = true;
  location = { x: 24, y: -60, z: 20 };
  skin = { armSize: "Wide", skinColor: { red: 0, green: 0, blue: 0 } };
  constructor(public name: string) {
    this.nameTag = name;
    this.id = `entity-${++instance}`;
  }
  velocity = { x: 0, y: 0, z: 0 };
  getVelocity() {
    return { ...this.velocity };
  }
  getViewDirection() {
    const yaw = (this.rotation.y * Math.PI) / 180;
    return { x: -Math.sin(yaw), y: 0, z: Math.cos(yaw) };
  }
  getEffects() {
    return [];
  }
  getHeadLocation() {
    return { ...this.location, y: this.location.y + 1.6 };
  }
  getRotation() {
    return { ...this.rotation };
  }
  getComponent(id: string) {
    if (id === "minecraft:health") return { currentValue: this.health };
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
  // Model the native bug: setRotation changes yaw but not simulated head pitch.
  setRotation(r: { x: number; y: number }) {
    this.rotation.y = r.y;
  }
  lookAtLocation(p: { x: number; y: number; z: number }) {
    const eye = this.getHeadLocation();
    const x = p.x - eye.x,
      y = p.y - eye.y,
      z = p.z - eye.z;
    this.rotation = {
      x: (-Math.atan2(y, Math.hypot(x, z)) * 180) / Math.PI,
      y: (Math.atan2(-x, z) * 180) / Math.PI,
    };
  }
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
  getEntities: () => [],
  getBlockFromRay: () => undefined,
  getBlock: (p: { x: number; y: number; z: number }) => ({
    isValid: true,
    isAir: p.y >= -60,
    isLiquid: false,
    isSolid: p.y < -60,
    typeId: p.y >= -60 ? "minecraft:air" : "minecraft:grass_block",
    permutation: { getAllStates: () => ({}) },
  }),
};
await mock.module("@minecraft/server", () => ({
  world: {
    afterEvents: {
      entityHurt: {
        subscribe: (fn: (event: Hurt) => void) => hurtCallbacks.push(fn),
      },
    },
    getEntity: (id: string) => players.find((p) => p.id === id && p.isValid),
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
  jobStep = false,
  delegateOwner?: string
) {
  return controller.handleAgent(
    {
      type: "agentOp",
      id: "task",
      identity: input.agent_id ?? input.agent ?? "",
      owner,
      ...(delegateOwner ? { delegate_owner: delegateOwner } : {}),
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

test("absolute turn replaces stale native head pitch and verifies the result", () => {
  call({ action: "create", name: "Pitch", request_id: "create" });
  players[0]!.rotation = { x: 67, y: -90 };
  call({
    action: "turn",
    agent: "Pitch",
    yaw: 90,
    pitch: -20,
    request_id: "turn",
  });
  advance(3);
  const result = data(call({ action: "status", agent: "Pitch" }));
  expect(result.action?.state).toBe("completed");
  expect(result.rotation?.x).toBeCloseTo(-20, 2);
  expect(result.rotation?.y).toBeCloseTo(90, 2);
});
test("guarded actions reject stale state, other identities, changed blocks and busy queues", () => {
  const created = data(
    call({ action: "create", name: "Guard", request_id: "create" })
  );
  const guard = {
    agent_id: created.agent_id!,
    generation: controller.agentGeneration,
    tick: 0,
    max_age_ticks: 40,
  };
  for (const [id, change, reason] of [
    ["future", { tick: 100 }, "STALE_OBSERVATION"],
    ["identity", { agent_id: "other" }, "STALE_OBSERVATION"],
    ["generation", { generation: "old" }, "WORLD_RESTARTED"],
    [
      "block",
      {
        blocks: [
          { position: { x: 24, y: -60, z: 20 }, block: "minecraft:wheat" },
        ],
      },
      "PRECONDITION_CHANGED",
    ],
  ] as [
    string,
    Partial<import("../src/agent/protocol.js").ActionGuard>,
    string,
  ][]) {
    const result = call({
      action: "turn",
      agent: "Guard",
      yaw: 0,
      request_id: id,
      guard: {
        ...guard,
        ...change,
      },
    });
    expect(result.statusMessage).toBe(reason);
  }
  call({ action: "turn", agent: "Guard", yaw: 0, request_id: "ok", guard });
  expect(
    call({ action: "turn", agent: "Guard", yaw: 0, request_id: "busy", guard })
      .statusMessage
  ).toBe("CONTROL_BUSY");
  advance(45);
  expect(
    call({
      action: "turn",
      agent: "Guard",
      yaw: 0,
      request_id: "expired",
      guard,
    }).statusMessage
  ).toBe("STALE_OBSERVATION");
  // Identical retries return the original receipt, even after its observation expires.
  expect(
    data(
      call({ action: "turn", agent: "Guard", yaw: 0, request_id: "ok", guard })
    ).action?.state
  ).toBe("completed");
});
test("native observation is bounded, carries generation/inventory and enforces principal access", () => {
  restricted({ action: "create", name: "Observer", request_id: "create" });
  const r = restricted(
    { action: "status", agent: "Observer" },
    team,
    "session",
    "observe"
  );
  expect(r.statusCode).toBe(0);
  expect(r.data).toMatchObject({
    generation: controller.agentGeneration,
    tick: 0,
    blocks: [],
    visible: [],
    sampling: { rays: 45, entity_limit: 32, complete: false },
    inventory: { selected_slot: 0, slots: [] },
  });
  expect(
    restricted(
      { action: "status", agent: "Observer" },
      other,
      "other",
      "observe"
    ).statusMessage
  ).toBe("AGENT_ACCESS_DENIED");
});

test("atomic delegation preserves identity, rejects active work and scopes native control", () => {
  const a = data(
    call(
      { action: "create", name: "GoalActor", request_id: "c" },
      "creator",
      "command",
      team
    )
  );
  const selector = { action: "status" as const, agent_id: a.agent_id! };
  expect(
    call(selector, "intruder", "delegate", team, false, "goal").statusMessage
  ).toBe("CONTROL_IN_USE");
  expect(
    call(selector, "creator", "delegate", other, false, "goal").statusMessage
  ).toBe("AGENT_ACCESS_DENIED");
  call(
    {
      action: "move",
      agent_id: a.agent_id!,
      forward: 1,
      duration_ms: 1000,
      request_id: "moving",
    },
    "creator",
    "command",
    team
  );
  expect(
    call(selector, "creator", "delegate", team, false, "goal").statusMessage
  ).toBe("CONTROL_BUSY");
  call(
    { action: "stop", agent_id: a.agent_id!, request_id: "stop" },
    "creator",
    "command",
    team
  );
  const delegated = call(selector, "creator", "delegate", team, false, "goal");
  expect(delegated.statusCode).toBe(0);
  expect(data(delegated).entity_id).toBe(a.entity_id);
  // A retry may acknowledge the same handoff without transferring to another owner.
  expect(
    call(selector, "creator", "delegate", team, false, "goal").statusCode
  ).toBe(0);
  expect(
    call(
      { action: "turn", agent_id: a.agent_id!, yaw: 90, request_id: "manual" },
      "creator",
      "command",
      team
    ).statusMessage
  ).toBe("CONTROL_IN_USE");
  call(selector, "creator", "release", team);
  expect(call(selector, "goal", "lease", team).statusCode).toBe(0);
  call(selector, "goal", "release", team);
  expect(
    call(selector, "creator", "delegate", team, false, "goal2").statusCode
  ).toBe(0);
});

test("native aggression is observed, owner-scoped, expiring and never inferred from nearby damage", async () => {
  const { registerProtection, protectionView, checkDefense, clearProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  const guard = new FakePlayer("Defender"),
    ward = new FakePlayer("Ward"),
    enemy = new FakePlayer("Attacker");
  ward.location = { x: 24, y: -60, z: 23 };
  enemy.location = { x: 25, y: -60, z: 23 };
  players.push(guard, ward, enemy);
  let active = true;
  const config = {
    registration: "r",
    player_entity_id: ward.id,
    max_chase_distance: 10,
    aggression_ttl_ms: 1000,
    allow_player_retaliation: true,
    expires_at: Date.now() + 10000,
  };
  const nativeGuard = guard as unknown as Parameters<
    typeof registerProtection
  >[2];
  registerProtection("testguard", "owner", nativeGuard, config, () => active);
  expect(protectionView("testguard", "stranger")).toBeUndefined();
  const emit = (event: Hurt) => hurtCallbacks.forEach((fn) => fn(event));
  emit({
    hurtEntity: enemy,
    damage: 2,
    damageSource: { damagingEntity: ward, cause: "entityAttack" },
  });
  expect(protectionView("testguard", "owner")?.events).toHaveLength(0);
  emit({ hurtEntity: ward, damage: 2, damageSource: { cause: "fall" } });
  expect(
    protectionView("testguard", "owner")?.events[0]?.attacker_id
  ).toBeUndefined();
  enemy.location.z = 19;
  emit({
    hurtEntity: ward,
    damage: 2,
    damageSource: { damagingEntity: enemy, cause: "projectile" },
  });
  expect(
    protectionView("testguard", "owner")?.events[1]?.attacker_id
  ).toBeUndefined();
  enemy.location.z = 23;
  emit({
    hurtEntity: ward,
    damage: 2,
    damageSource: { damagingEntity: enemy, cause: "entityAttack" },
  });
  const event = protectionView("testguard", "owner")!.events[2]!;
  const evidence = {
    registration: "r",
    event_id: event.event_id,
    attacker_id: enemy.id,
  };
  expect(() =>
    checkDefense("testguard", "owner", evidence, enemy.id)
  ).not.toThrow();
  expect(() =>
    checkDefense("testguard", "stranger", evidence, enemy.id)
  ).toThrow("DEFENSE_NOT_AUTHORIZED");
  expect(() =>
    checkDefense(
      "testguard",
      "owner",
      { ...evidence, event_id: "invented" },
      enemy.id
    )
  ).toThrow("AGGRESSION_EXPIRED");
  config.allow_player_retaliation = false;
  expect(() => checkDefense("testguard", "owner", evidence, enemy.id)).toThrow(
    "DEFENSE_TARGET_EXCLUDED"
  );
  config.allow_player_retaliation = true;
  enemy.location.z = 19;
  expect(() => checkDefense("testguard", "owner", evidence, enemy.id)).toThrow(
    "DEFENSE_ATTACKER_NOT_VISIBLE"
  );
  enemy.location.z = 23;
  const originalDimension = ward.dimension;
  Object.defineProperty(ward, "dimension", {
    value: { ...originalDimension, id: "minecraft:nether" },
    configurable: true,
  });
  expect(() => checkDefense("testguard", "owner", evidence, enemy.id)).toThrow(
    "DEFENSE_DIMENSION_CHANGED"
  );
  Reflect.deleteProperty(ward, "dimension");
  for (const health of [6, 5, 0.5]) {
    guard.health = health;
    expect(() =>
      checkDefense("testguard", "owner", evidence, enemy.id)
    ).not.toThrow();
  }
  guard.health = 0;
  expect(() => checkDefense("testguard", "owner", evidence, enemy.id)).toThrow(
    "DEFENSE_PROTECTOR_DEAD"
  );
  guard.health = 20;
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 1001);
  try {
    expect(() =>
      checkDefense("testguard", "owner", evidence, enemy.id)
    ).toThrow("AGGRESSION_EXPIRED");
  } finally {
    clock.mockRestore();
  }
  active = false;
  expect(() => checkDefense("testguard", "owner", evidence, enemy.id)).toThrow(
    "DEFENSE_NOT_AUTHORIZED"
  );
  clearProtection("testguard");
});

async function behaviorFixture(style: "melee" | "bow" = "melee") {
  const { registerProtection, protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  const { observeItem } = await import("../behavior-pack/src/agent-items.js");
  const created = data(
    call({ action: "create", name: "BehaviorGuard", request_id: "create" })
  );
  const guard = players[0]!,
    ward = new FakePlayer("BehaviorWard"),
    enemy = new FakePlayer("BehaviorEnemy");
  ward.location = { x: 24, y: -60, z: 24 };
  enemy.location = { x: 24.5, y: -60, z: 22 };
  players.push(ward, enemy);
  const item = (typeId: string, amount = 1) => {
    const durability = { maxDurability: 250, damage: 0 };
    return {
      typeId,
      amount,
      durability,
      getComponent: (id: string) =>
        id === "minecraft:durability" && typeId !== "minecraft:arrow"
          ? durability
          : undefined,
      getLore: () => [],
      getDynamicPropertyIds: () => [],
    };
  };
  const items = new Map([
    [10, item(style === "bow" ? "minecraft:bow" : "minecraft:iron_sword")],
    [1, item("minecraft:arrow", 16)],
  ]);
  const inventory = {
    size: 36,
    getItem: (slot: number) => items.get(slot),
    swapItems: (a: number, b: number) => {
      const x = items.get(a),
        y = items.get(b);
      if (y) items.set(a, y);
      else items.delete(a);
      if (x) items.set(b, x);
      else items.delete(b);
    },
  };
  const original = guard.getComponent.bind(guard);
  Object.assign(guard, {
    getComponent: (id: string) =>
      id === "minecraft:inventory" ? { container: inventory } : original(id),
    lookAtEntity: (p: FakePlayer) => guard.lookAtLocation(p.getHeadLocation()),
    getEntitiesFromViewDirection: () => [{ entity: enemy }],
    attackEntity: (p: FakePlayer) => {
      p.health -= 6;
      return true;
    },
    useItemInSlot: () => true,
  });
  const config = {
    registration: "behavior-r",
    player_entity_id: ward.id,
    max_chase_distance: 10,
    aggression_ttl_ms: 10000,
    allow_player_retaliation: true,
    expires_at: Date.now() + 20000,
  };
  registerProtection(
    created.agent_id!,
    "owner",
    guard as unknown as Parameters<typeof registerProtection>[2],
    config,
    () => true
  );
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: ward,
      damage: 2,
      damageSource: { damagingEntity: enemy, cause: "entityAttack" },
    })
  );
  const event = protectionView(created.agent_id!, "owner")!.events[0]!;
  const input: AgentInput = {
    action: "behavior",
    agent_id: created.agent_id!,
    request_id: "behavior",
    entity_id: enemy.id,
    behavior: { kind: "engage", style, registration: config.registration },
    guard: {
      generation: controller.agentGeneration,
      agent_id: created.agent_id!,
      tick,
      max_age_ticks: 40,
      item: {
        slot: 10,
        fingerprint: observeItem(
          items.get(10)! as unknown as Parameters<typeof observeItem>[0],
          10
        ).fingerprint!,
      },
      defense: {
        registration: config.registration,
        event_id: event.event_id,
        attacker_id: enemy.id,
      },
    },
  };
  return {
    guard,
    ward,
    enemy,
    input,
    items,
    config,
    status: () => data(call({ action: "status", agent_id: created.agent_id! })),
  };
}
test("native engagement equips from inventory and delivers repeated guarded strikes under one receipt", async () => {
  const f = await behaviorFixture();
  expect(call(f.input).statusCode).toBe(0);
  expect(f.guard.selectedSlotIndex).toBe(0);
  advance(45);
  const action = f.status().action!;
  expect(action.state).toBe("completed");
  expect(action.evidence["strikes"]).toBe(4);
  expect(action.evidence["observed_target_damage"]).toBe(24);
  const hp = f.enemy.health;
  call(f.input);
  advance(15);
  expect(f.enemy.health).toBe(hp);
});
for (const style of ["melee", "bow"] as const) {
  test(`native ${style} continues a chosen engagement across the old health cutoff`, async () => {
    const f = await behaviorFixture(style);
    let releases = 0;
    f.guard.stopUsingItem = () => {
      if (f.guard.selectedSlotIndex === 0) releases++;
    };
    call(f.input);
    advance(3);
    const hp = f.enemy.health;
    f.guard.health = 0.5;
    advance(25);
    if (style === "melee") expect(f.enemy.health).toBeLessThan(hp);
    else expect(releases).toBeGreaterThan(0);
    expect(f.status().action?.state).not.toBe("failed");
  });
}
for (const change of [
  "inventory",
  "occlusion",
  "revocation",
  "pvp",
  "leash",
  "death",
  "stop",
]) {
  test(`native engagement rechecks ${change} before further strikes`, async () => {
    const f = await behaviorFixture();
    call(f.input);
    advance(3);
    const hp = f.enemy.health;
    if (change === "inventory") f.items.delete(0);
    if (change === "occlusion") f.enemy.location.z = 19;
    if (change === "revocation") {
      const { clearProtection } =
        await import("../behavior-pack/src/agent-protection.js");
      clearProtection(f.input.agent_id!);
    }
    if (change === "pvp") f.config.allow_player_retaliation = false;
    if (change === "leash") f.ward.location.z = 40;
    if (change === "death") f.guard.health = 0;
    if (change === "stop")
      call({
        action: "stop",
        agent_id: f.input.agent_id!,
        request_id: "stop-behavior",
      });
    advance(25);
    expect(f.enemy.health).toBe(hp);
    expect(f.status().action?.state).not.toBe("running");
  });
}
test("native bow cancellation discards the charged shot when ammunition disappears", async () => {
  const f = await behaviorFixture("bow");
  let releases = 0;
  f.guard.stopUsingItem = () => {
    if (f.guard.selectedSlotIndex === 0) releases++;
  };
  call(f.input);
  advance(3);
  f.items.delete(1);
  advance(25);
  expect(releases).toBe(0);
  expect(f.status().action?.reason).toBe("NO_AMMUNITION");
  expect(f.status().action?.evidence["cancelled_before_release"]).toBe(true);
});

test("native engagement accepts only one delayed point of weapon wear", async () => {
  const f = await behaviorFixture();
  call(f.input);
  advance(2);
  f.items.get(0)!.durability.damage++;
  advance(1);
  expect(f.status().action?.state).toBe("running");
  f.items.get(0)!.durability.damage += 5;
  advance(1);
  expect(f.status().action?.reason).toBe("INVENTORY_CHANGED");
});
test("native bow cancels instead of releasing through an intervening player", async () => {
  const f = await behaviorFixture("bow");
  let releases = 0;
  f.guard.stopUsingItem = () => {
    if (f.guard.selectedSlotIndex === 0) releases++;
  };
  call(f.input);
  advance(3);
  Object.assign(f.guard, {
    getEntitiesFromViewDirection: () => [{ entity: f.ward }],
  });
  advance(25);
  expect(releases).toBe(0);
  expect(f.status().action?.reason).toBe("BOW_AIM_LOST");
});

test("native self-recovery retains ownership guards but can finish with the ward out of view", async () => {
  const f = await behaviorFixture();
  const { observeItem } = await import("../behavior-pack/src/agent-items.js");
  const food = f.items.get(10)!;
  food.typeId = "minecraft:bread";
  f.input.behavior = { kind: "recover", registration: f.config.registration };
  delete f.input.entity_id;
  delete f.input.guard!.defense;
  f.input.guard!.item!.fingerprint = observeItem(
    food as unknown as Parameters<typeof observeItem>[0],
    10
  ).fingerprint!;
  f.ward.location.z = 18;
  expect(call(f.input).statusCode).toBe(0);
  advance(2);
  expect(f.status().action?.state).toBe("running");
  f.items.delete(0);
  advance(1);
  expect(f.status().action?.state).toBe("completed");
  expect(f.status().action?.evidence["outcome"]).toBe("consumed");
});

test("native approach waits through knockback and checks ground before moving again", async () => {
  const f = await behaviorFixture();
  f.enemy.location.z = 26;
  let moves = 0;
  Object.assign(f.guard, {
    isOnGround: false,
    moveRelative: () => {
      moves++;
    },
  });
  call(f.input);
  advance(5);
  expect(f.status().action?.state).toBe("running");
  expect(f.status().action?.evidence["stage"]).toBe("wait_for_ground");
  expect(moves).toBe(0);
  Object.assign(f.guard, { isOnGround: true });
  advance(1);
  expect(moves).toBeGreaterThan(0);
});

test("idle native tracking follows visible motion each tick and yields to an explicit turn", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  const move = spyOn(f.guard, "moveRelative");
  for (let i = 0; i < 8; i++) {
    f.ward.location.x += 0.15;
    advance(1);
  }
  expect(f.guard.rotation.y).toBeLessThan(-10);
  expect(
    protectionView(f.input.agent_id!, "owner")?.tracking?.last_seen_position.x
  ).toBe(f.ward.location.x);
  expect(move).not.toHaveBeenCalled();
  call({
    action: "turn",
    agent_id: f.input.agent_id!,
    request_id: "manual-turn",
    yaw: 90,
    pitch: 0,
  });
  advance(1);
  expect(f.guard.rotation.y).toBeCloseTo(90);
  move.mockRestore();
});

test("native tracking scans to reacquire a displaced ward without bridge turn calls", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  advance(1);
  f.ward.location = { x: 23, y: -59, z: 18 };
  advance(1);
  expect(protectionView(f.input.agent_id!, "owner")?.tracking?.state).toBe(
    "searching"
  );
  advance(70);
  const tracking = protectionView(f.input.agent_id!, "owner")!.tracking!;
  expect(tracking.state).toBe("tracking");
  expect(tracking.reacquisitions).toBeGreaterThan(0);
  expect(tracking.last_seen_position).toEqual(f.ward.location);
});

test("occluded motion never updates tracking memory and revocation stops steering", async () => {
  const f = await behaviorFixture();
  const { protectionView, clearProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  f.ward.location.x += 0.1;
  advance(1);
  const known = protectionView(f.input.agent_id!, "owner")!.tracking!;
  const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
    {} as never
  );
  const look = spyOn(f.guard, "lookAtLocation");
  try {
    f.ward.location = { x: 90, y: -30, z: -70 };
    advance(40);
    expect(
      protectionView(f.input.agent_id!, "owner")!.tracking!.last_seen_position
    ).toEqual(known.last_seen_position);
    expect(protectionView(f.input.agent_id!, "owner")!.tracking!.state).toBe(
      "searching"
    );
    expect(
      look.mock.calls.every(
        ([p]) =>
          Math.hypot(p.x - f.guard.location.x, p.z - f.guard.location.z) < 12
      )
    ).toBe(true);
    clearProtection(f.input.agent_id!, "owner");
    look.mockClear();
    advance(5);
    expect(look).not.toHaveBeenCalled();
  } finally {
    look.mockRestore();
    blocked.mockRestore();
  }
});

test("a native tracking registration expires without further camera control", async () => {
  const f = await behaviorFixture();
  const look = spyOn(f.guard, "lookAtLocation");
  f.config.expires_at = Date.now() - 1;
  advance(1);
  expect(look).not.toHaveBeenCalled();
  look.mockRestore();
});

test("chosen engagement reacquires from observed aim without attacking unseen targets", async () => {
  const f = await behaviorFixture();
  f.input.position = { ...f.enemy.getHeadLocation() };
  f.guard.rotation.y = 180;
  const move = spyOn(f.guard, "moveRelative");
  call(f.input);
  advance(1);
  expect(f.enemy.health).toBe(20);
  expect(move).not.toHaveBeenCalled();
  expect(f.status().action?.evidence["visibility_failure"]).toBe(
    "DEFENSE_ATTACKER_NOT_VISIBLE"
  );
  advance(10);
  expect(f.enemy.health).toBeLessThan(20);
  expect(f.status().action?.evidence["visibility_reacquisitions"]).toBe(1);
  move.mockRestore();
});

test("engagement reacquisition uses cached aim and stops when hidden motion cannot be reacquired", async () => {
  const f = await behaviorFixture();
  const observed = { ...f.enemy.getHeadLocation() };
  f.input.position = observed;
  f.enemy.location = { x: 24, y: -60, z: 16 };
  const aim = spyOn(f.guard, "lookAtLocation"),
    move = spyOn(f.guard, "moveRelative");
  call(f.input);
  advance(22);
  expect(f.enemy.health).toBe(20);
  expect(move).not.toHaveBeenCalled();
  expect(f.status().action?.reason).toBe("DEFENSE_ATTACKER_NOT_VISIBLE");
  expect(aim.mock.calls.length).toBeGreaterThan(0);
  expect(
    aim.mock.calls
      .slice(0, 20)
      .every(
        ([p]) => p.x === observed.x && p.y === observed.y && p.z === observed.z
      )
  ).toBe(true);
  aim.mockRestore();
  move.mockRestore();
});

test("revocation during native combat reacquisition stops all further attacks", async () => {
  const f = await behaviorFixture();
  f.input.position = { ...f.enemy.getHeadLocation() };
  f.guard.rotation.y = 180;
  call(f.input);
  advance(1);
  const { clearProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  clearProtection(f.input.agent_id!);
  advance(5);
  expect(f.enemy.health).toBe(20);
  expect(f.status().action?.reason).toBe("DEFENSE_NOT_AUTHORIZED");
});

test("native defense distinguishes an occluded ward from a hidden attacker", async () => {
  const f = await behaviorFixture();
  const { checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  const blocked = spyOn(dimension, "getBlockFromRay").mockImplementation(
    (...args: unknown[]) => {
      const direction = args[1] as { x: number };
      return Math.abs(direction.x) < 0.01
        ? ({
            block: {
              location: { x: 24, y: -59, z: 21 },
              typeId: "minecraft:stone",
            },
            faceLocation: { x: 0, y: 0, z: 0 },
          } as never)
        : undefined;
    }
  );
  try {
    expect(() =>
      checkDefense(
        f.input.agent_id!,
        "owner",
        f.input.guard!.defense,
        f.enemy.id
      )
    ).toThrow("DEFENSE_PLAYER_OCCLUDED");
  } finally {
    blocked.mockRestore();
  }
});

test("native self-defense evidence renews independently of expired ward damage", async () => {
  const f = await behaviorFixture();
  const { protectionView, checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 10001);
  try {
    hurtCallbacks.forEach((fn) =>
      fn({
        hurtEntity: f.guard,
        damage: 3,
        damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
      })
    );
    const v = protectionView(f.input.agent_id!, "owner")!;
    expect(v.observed_damage).toBe(2);
    expect(v.observed_self_damage).toBe(3);
    expect(v.events).toHaveLength(1);
    expect(v.events[0]?.victim_id).toBe(f.guard.id);
    const guard = {
      ...f.input.guard!.defense!,
      event_id: v.events[0]!.event_id,
    };
    expect(() =>
      checkDefense(f.input.agent_id!, "owner", guard, f.enemy.id)
    ).not.toThrow();
    expect(() =>
      checkDefense(
        f.input.agent_id!,
        "owner",
        f.input.guard!.defense,
        f.enemy.id
      )
    ).toThrow("AGGRESSION_EXPIRED");
    f.config.allow_player_retaliation = false;
    expect(() =>
      checkDefense(f.input.agent_id!, "owner", guard, f.enemy.id)
    ).toThrow("DEFENSE_TARGET_EXCLUDED");
    f.config.allow_player_retaliation = true;
    expect(() =>
      checkDefense(f.input.agent_id!, "wrong-owner", guard, f.enemy.id)
    ).toThrow("DEFENSE_NOT_AUTHORIZED");
    f.config.expires_at = Date.now() - 1;
    expect(() =>
      checkDefense(f.input.agent_id!, "owner", guard, f.enemy.id)
    ).toThrow("DEFENSE_NOT_AUTHORIZED");
  } finally {
    clock.mockRestore();
  }
});

test("unseen self attackers and environmental damage never authorize retaliation", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  f.enemy.location.z = 18;
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.guard,
      damage: 2,
      damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
    })
  );
  hurtCallbacks.forEach((fn) =>
    fn({ hurtEntity: f.guard, damage: 1, damageSource: { cause: "fall" } })
  );
  const v = protectionView(f.input.agent_id!, "owner")!;
  expect(v.observed_self_damage).toBe(3);
  expect(v.events.slice(-2).every((e) => !e.attacker_id)).toBe(true);
  expect(v.observed_damage).toBe(2);
});

async function escapeFixture(consume = false) {
  const f = await behaviorFixture();
  f.input.behavior = {
    kind: "escape",
    registration: f.config.registration,
    escape_direction: "backward",
  };
  delete f.input.entity_id;
  delete f.input.guard!.defense;
  if (consume) {
    const { observeItem } = await import("../behavior-pack/src/agent-items.js");
    const item = f.items.get(10)!;
    item.typeId = "minecraft:bread";
    f.input.guard!.item!.fingerprint = observeItem(
      item as unknown as Parameters<typeof observeItem>[0],
      10
    ).fingerprint!;
  } else delete f.input.guard!.item;
  Object.assign(f.guard, {
    moveRelative: (_strafe: number, forward: number) => {
      f.guard.location.z += forward * 0.05;
    },
  });
  return f;
}

test("native escape then consume is one guarded action and does not attack", async () => {
  const f = await escapeFixture(true);
  const use = mock(() => true),
    attack = mock(() => false);
  Object.assign(f.guard, { useItemInSlot: use, attackEntity: attack });
  call(f.input);
  advance(19);
  expect(use).not.toHaveBeenCalled();
  expect(f.guard.location.z).toBeLessThan(20);
  advance(2);
  expect(use).toHaveBeenCalledTimes(1);
  f.items.delete(0);
  advance(1);
  expect(f.status().action?.state).toBe("completed");
  expect(f.status().action?.evidence["outcome"]).toBe("consumed");
  expect(
    Number(f.status().action?.evidence["escape_distance"])
  ).toBeGreaterThan(0.25);
  expect(attack).not.toHaveBeenCalled();
  use.mockRestore();
  attack.mockRestore();
});

for (const mode of ["ground", "leash", "revoked", "no-progress"] as const) {
  test(`native escape stops on ${mode} without consuming or attacking`, async () => {
    const f = await escapeFixture(true);
    const use = mock(() => true),
      attack = mock(() => false);
    Object.assign(f.guard, { useItemInSlot: use, attackEntity: attack });
    const original = f.guard.location.z;
    let restoreGround = () => {};
    if (mode === "leash") f.ward.location.z = 30;
    if (mode === "no-progress")
      Object.assign(f.guard, { moveRelative: () => {} });
    call(f.input);
    if (mode === "ground") {
      const blocked = spyOn(dimension, "getBlock").mockReturnValue(
        undefined as never
      );
      restoreGround = () => blocked.mockRestore();
    }
    if (mode === "revoked") {
      const { clearProtection } =
        await import("../behavior-pack/src/agent-protection.js");
      clearProtection(f.input.agent_id!);
    }
    try {
      advance(22);
      expect(f.status().action?.state).toBe("failed");
      expect(use).not.toHaveBeenCalled();
      expect(attack).not.toHaveBeenCalled();
      expect(f.guard.location.z).toBe(original);
    } finally {
      restoreGround();
      use.mockRestore();
      attack.mockRestore();
    }
  });
}

test("self-defense still excludes the ward and another registered guardian", async () => {
  const f = await behaviorFixture();
  const { registerProtection, protectionView, checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  const ally = new FakePlayer("Ally");
  ally.location = { x: 24.5, y: -60, z: 22 };
  players.push(ally);
  registerProtection(
    "ally",
    "ally-owner",
    ally as unknown as Parameters<typeof registerProtection>[2],
    { ...f.config, registration: "ally-r" },
    () => true
  );
  for (const source of [f.ward, ally]) {
    hurtCallbacks.forEach((fn) =>
      fn({
        hurtEntity: f.guard,
        damage: 1,
        damageSource: { damagingEntity: source, cause: "entityAttack" },
      })
    );
    const event = protectionView(f.input.agent_id!, "owner")!.events.slice(
      -1
    )[0]!;
    expect(() =>
      checkDefense(
        f.input.agent_id!,
        "owner",
        {
          registration: f.config.registration,
          event_id: event.event_id,
          attacker_id: source.id,
        },
        source.id
      )
    ).toThrow("DEFENSE_TARGET_EXCLUDED");
  }
});

test("airborne knockback alone does not count as a completed escape", async () => {
  const f = await escapeFixture(true);
  const use = mock(() => true);
  Object.assign(f.guard, { isOnGround: false, useItemInSlot: use });
  call(f.input);
  advance(10);
  f.guard.location.z -= 1;
  advance(11);
  expect(f.status().action?.reason).toBe("NO_ESCAPE_PROGRESS");
  expect(f.status().action?.evidence["escape_completed"]).toBeUndefined();
  expect(use).not.toHaveBeenCalled();
});

for (const side of ["left", "right"] as const) {
  test(`native ${side} defensive melee moves between guarded strikes and retry does not repeat`, async () => {
    const f = await behaviorFixture();
    f.input.behavior!.maneuver = `sidestep_${side}`;
    f.enemy.lookAtLocation(f.guard.getHeadLocation());
    const moves: number[] = [];
    Object.assign(f.guard, {
      isOnGround: true,
      moveRelative: (strafe: number) => moves.push(strafe),
    });
    call(f.input);
    advance(3);
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.every((n) => n === (side === "left" ? -1 : 1))).toBe(true);
    expect(f.status().action?.evidence["strikes"]).toBe(0);
    f.guard.health -= 2;
    advance(40);
    const a = f.status().action!;
    expect(a.state).toBe("completed");
    expect(a.evidence["maneuver"]).toBe(`sidestep_${side}`);
    expect(a.evidence["defensive_steps"]).toBe(moves.length);
    expect(a.evidence["strikes"]).toBeGreaterThan(1);
    expect(a.evidence["observed_health_lost"]).toBe(2);
    const hp = f.enemy.health;
    call(f.input);
    advance(20);
    expect(f.enemy.health).toBe(hp);
  });
  test(`native escape ${side} samples and moves in the same direction`, async () => {
    const f = await escapeFixture();
    f.input.behavior!.escape_direction = side;
    const samples: number[] = [],
      moves: number[] = [];
    const getBlock = dimension.getBlock;
    const ground = spyOn(dimension, "getBlock").mockImplementation((p) => {
      samples.push(p.x);
      return getBlock(p);
    });
    Object.assign(f.guard, {
      moveRelative: (strafe: number) => moves.push(strafe),
    });
    try {
      call(f.input);
      advance(2);
      expect(moves.length).toBeGreaterThan(0);
      expect(moves.every((n) => n === (side === "left" ? -1 : 1))).toBe(true);
      expect(
        samples.some((x) =>
          side === "left" ? x < f.guard.location.x : x > f.guard.location.x
        )
      ).toBe(true);
    } finally {
      ground.mockRestore();
    }
  });
}
for (const mode of [
  "ground",
  "leash",
  "revocation",
  "airborne",
  "inventory",
  "stop",
  "occlusion",
  "death",
] as const) {
  test(`defensive melee does not move or strike through ${mode}`, async () => {
    const f = await behaviorFixture();
    f.input.behavior!.maneuver = "sidestep_left";
    f.enemy.lookAtLocation(f.guard.getHeadLocation());
    const moves = mock(() => {});
    Object.assign(f.guard, {
      moveRelative: moves,
      isOnGround: mode !== "airborne",
    });
    call(f.input);
    let restore = () => {};
    if (mode === "ground") {
      const ground = spyOn(dimension, "getBlock").mockReturnValue(
        undefined as never
      );
      restore = () => ground.mockRestore();
    }
    if (mode === "leash") f.ward.location.x = 34;
    if (mode === "revocation") {
      const { clearProtection } =
        await import("../behavior-pack/src/agent-protection.js");
      clearProtection(f.input.agent_id!);
    }
    if (mode === "inventory") f.items.delete(0);
    if (mode === "stop")
      call({ action: "stop", agent_id: f.input.agent_id!, request_id: "stop" });
    if (mode === "occlusion") f.enemy.location.z = 19;
    if (mode === "death") f.guard.health = 0;
    try {
      advance(3);
      expect(moves).not.toHaveBeenCalled();
      expect(f.enemy.health).toBe(20);
      if (mode === "stop")
        expect(
          data(
            call({
              action: "status",
              agent_id: f.input.agent_id!,
              action_id: f.input.request_id!,
            })
          ).action?.state
        ).toBe("cancelled");
      else expect(f.status().action?.evidence["strikes"]).toBe(0);
      if (mode === "ground")
        expect(f.status().action?.evidence["defensive_blocked"]).toBe(true);
      if (mode === "airborne")
        expect(f.status().action?.evidence["defensive_steps"]).toBe(0);
    } finally {
      restore();
      moves.mockRestore();
    }
  });
}

test("defensive step rejects a prospective leash crossing even while current position is allowed", async () => {
  const f = await behaviorFixture();
  f.input.behavior!.maneuver = "sidestep_left";
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  // Ward remains in the current view. The left step takes the protector beyond
  // a 4.1-block leash, although its current four-block separation is allowed.
  f.enemy.location = { x: 24, y: -60, z: 22 };
  f.ward.location = { x: 26, y: -60, z: 23.4 };
  f.config.max_chase_distance = 4.1;
  const move = mock(() => {});
  Object.assign(f.guard, { moveRelative: move });
  call(f.input);
  advance(2);
  expect(move).not.toHaveBeenCalled();
  expect(f.status().action?.reason).toBe("ESCAPE_LEASH_EXCEEDED");
  expect(f.enemy.health).toBe(20);
  move.mockRestore();
});

for (const yaw of [0, 90, 180, -90]) {
  for (const strafe of [-1, 1]) {
    test(`ground safety samples the actual strafe direction at yaw ${yaw}, input ${strafe}`, async () => {
      const { safeMove } =
        await import("../behavior-pack/src/agent-observation.js");
      const p = new FakePlayer("Geometry");
      p.rotation.y = yaw;
      const dx = Math.cos((yaw * Math.PI) / 180) * strafe;
      const dz = Math.sin((yaw * Math.PI) / 180) * strafe;
      const getBlock = dimension.getBlock;
      const block = spyOn(dimension, "getBlock").mockImplementation((pos) => {
        const b = getBlock(pos);
        if ((pos.x - p.location.x) * dx + (pos.z - p.location.z) * dz > 0.1)
          return {
            ...b,
            isAir: false,
            isSolid: true,
            typeId: "minecraft:stone",
          };
        return b;
      });
      try {
        const actor = p as unknown as Parameters<typeof safeMove>[0];
        expect(safeMove(actor, 0, strafe)).toBe(false);
        expect(safeMove(actor, 0, -strafe)).toBe(true);
      } finally {
        block.mockRestore();
      }
    });
  }
}

async function threatFixture() {
  const f = await behaviorFixture();
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  const api = await import("../behavior-pack/src/agent-protection.js");
  return {
    ...f,
    threats: () => api.incomingThreats(f.input.agent_id!, "owner"),
  };
}
test("native threat estimates require observed aggression and expire when evidence expires", async () => {
  const f = await threatFixture();
  advance(1);
  expect(
    f
      .threats()
      .threats.some(
        (t) => t.threatened_actor === "guardian" && t.kind === "melee_approach"
      )
  ).toBe(true);
  f.enemy.lookAtLocation({ x: 24.5, y: -58.4, z: 30 });
  advance(1);
  expect(
    f.threats().threats.some((t) => t.threatened_actor === "guardian")
  ).toBe(false);
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 11000);
  try {
    advance(1);
    expect(f.threats().threats).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});
test("pre-armed guardian stays still without a threat, then reacts without any attack", async () => {
  const f = await threatFixture();
  f.input.behavior = {
    kind: "guard",
    registration: f.config.registration,
    maneuver: "backstep",
  };
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  delete f.input.entity_id;
  f.enemy.lookAtLocation({ x: 24.5, y: -58.4, z: 30 });
  const moves = mock(() => {}),
    attack = mock(() => true);
  Object.assign(f.guard, { moveRelative: moves, attackEntity: attack });
  call(f.input);
  advance(5);
  expect(moves).not.toHaveBeenCalled();
  expect(f.status().action?.state).toBe("running");
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  advance(6);
  expect(moves.mock.calls.length).toBeGreaterThan(0);
  expect(moves.mock.calls.length).toBeLessThanOrEqual(4);
  expect(f.status().action?.evidence["threat_triggers"]).toBe(1);
  expect(f.status().action?.evidence["last_threat"]).toMatchObject({
    prediction: "estimated",
    kind: "melee_approach",
  });
  expect(f.status().action?.state).toBe("completed");
  expect(attack).not.toHaveBeenCalled();
  moves.mockRestore();
  attack.mockRestore();
});
test("neutral facing entity is not a melee warning and hidden sources are not forecast", async () => {
  const f = await threatFixture();
  const neutral = new FakePlayer("Neutral");
  neutral.location = { x: 24, y: -60, z: 22 };
  neutral.lookAtLocation(f.guard.getHeadLocation());
  const nearby = spyOn(dimension, "getEntities").mockReturnValue([
    neutral,
  ] as never);
  f.enemy.location.z = 18;
  advance(1);
  try {
    expect(f.threats().threats).toHaveLength(0);
  } finally {
    nearby.mockRestore();
  }
});

test("visible incoming projectile produces forecast without any aggression event", async () => {
  const f = await threatFixture();
  const { registerProtection, protectionView, checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  registerProtection(
    f.input.agent_id!,
    "owner",
    f.guard as never,
    f.config,
    () => true
  );
  const arrow = new FakePlayer("Arrow");
  arrow.typeId = "minecraft:arrow";
  arrow.location = { x: 24, y: -59, z: 28 };
  arrow.velocity = { x: 0, y: 0, z: -1 };
  Object.assign(arrow, {
    getComponent: (id: string) =>
      id === "minecraft:projectile" ? {} : undefined,
  });
  const nearby = spyOn(dimension, "getEntities").mockReturnValue([
    arrow,
  ] as never);
  try {
    advance(1);
    expect(
      f
        .threats()
        .threats.some(
          (t) =>
            t.kind === "projectile_path" && t.threatened_actor === "guardian"
        )
    ).toBe(true);
    expect(protectionView(f.input.agent_id!, "owner")!.events).toHaveLength(0);
    expect(() =>
      checkDefense(
        f.input.agent_id!,
        "owner",
        f.input.guard!.defense,
        f.enemy.id
      )
    ).toThrow("AGGRESSION_EXPIRED");
    arrow.velocity.z = 1;
    advance(1);
    expect(f.threats().threats).toHaveLength(0);
    arrow.velocity.z = -1;
    arrow.location.z = 18;
    advance(1);
    expect(f.threats().threats).toHaveLength(0);
  } finally {
    nearby.mockRestore();
  }
});
for (const mode of ["blocked", "revoked", "cancelled", "airborne"] as const) {
  test(`pre-armed response cannot bypass ${mode}`, async () => {
    const f = await threatFixture();
    f.input.behavior = {
      kind: "guard",
      registration: f.config.registration,
      maneuver: "backstep",
    };
    delete f.input.guard!.defense;
    delete f.input.guard!.item;
    delete f.input.entity_id;
    const move = mock(() => {}),
      attack = mock(() => true);
    Object.assign(f.guard, {
      moveRelative: move,
      attackEntity: attack,
      isOnGround: mode !== "airborne",
    });
    call(f.input);
    let restore = () => {};
    if (mode === "blocked") {
      const block = spyOn(dimension, "getBlock").mockReturnValue(
        undefined as never
      );
      restore = () => block.mockRestore();
    }
    if (mode === "revoked") {
      const { clearProtection } =
        await import("../behavior-pack/src/agent-protection.js");
      clearProtection(f.input.agent_id!);
    }
    if (mode === "cancelled")
      call({ action: "stop", agent_id: f.input.agent_id!, request_id: "stop" });
    try {
      advance(6);
      expect(move).not.toHaveBeenCalled();
      expect(attack).not.toHaveBeenCalled();
    } finally {
      restore();
      move.mockRestore();
      attack.mockRestore();
    }
  });
}

test("passive guard interrupts promptly when the ward takes damage without choosing retaliation", async () => {
  const f = await threatFixture();
  f.input.behavior = {
    kind: "guard",
    registration: f.config.registration,
    maneuver: "backstep",
  };
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  delete f.input.entity_id;
  f.enemy.lookAtLocation({ x: 24.5, y: -58.4, z: 30 });
  const move = mock(() => {}),
    attack = mock(() => true);
  Object.assign(f.guard, { moveRelative: move, attackEntity: attack });
  call(f.input);
  advance(2);
  expect(f.status().action?.state).toBe("running");
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.ward,
      damage: 2,
      damageSource: { cause: "fall" },
    })
  );
  advance(1);
  expect(f.status().action?.state).toBe("completed");
  expect(f.status().action?.evidence["outcome"]).toBe(
    "threat_watch_interrupted"
  );
  expect(move).not.toHaveBeenCalled();
  expect(attack).not.toHaveBeenCalled();
});

test("native regroup reduces an exceeded leash without authorizing combat or movement away", async () => {
  const f = await behaviorFixture();
  f.ward.location.z = 34;
  const { checkProtectionStep, checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  expect(() =>
    checkProtectionStep(
      f.input.agent_id!,
      "owner",
      f.config.registration,
      { ...f.guard.location, z: 21 },
      undefined,
      true
    )
  ).not.toThrow();
  expect(() =>
    checkProtectionStep(
      f.input.agent_id!,
      "owner",
      f.config.registration,
      { ...f.guard.location, z: 19 },
      undefined,
      true
    )
  ).toThrow();
  expect(() =>
    checkProtectionStep(f.input.agent_id!, "owner", f.config.registration, {
      ...f.guard.location,
      z: 21,
    })
  ).toThrow("ESCAPE_LEASH_EXCEEDED");
  expect(() =>
    checkDefense(f.input.agent_id!, "owner", f.input.guard!.defense, f.enemy.id)
  ).toThrow("DEFENSE_LEASH_EXCEEDED");
  f.input.behavior = {
    kind: "regroup",
    registration: f.config.registration,
    follow_distance: 3,
  };
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  delete f.input.entity_id;
  const moves = mock(() => {}),
    attack = mock(() => true);
  Object.assign(f.guard, { moveRelative: moves, attackEntity: attack });
  call(f.input);
  advance(5);
  expect(moves).toHaveBeenCalledWith(0, 1, 1);
  expect(attack).not.toHaveBeenCalled();
  f.ward.location.z = 10;
  advance(1);
  expect(f.status().action?.reason).toBe("TARGET_NOT_VISIBLE");
});
test("regroup still rejects blocked ground and cancellation stops movement", async () => {
  const f = await behaviorFixture();
  f.ward.location.z = 34;
  f.input.behavior = { kind: "regroup", registration: f.config.registration };
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  delete f.input.entity_id;
  const moves = mock(() => {});
  Object.assign(f.guard, { moveRelative: moves });
  const block = spyOn(dimension, "getBlock").mockReturnValue(
    undefined as never
  );
  try {
    call(f.input);
    advance(5);
    expect(moves).not.toHaveBeenCalled();
    expect(f.status().action?.reason).toBe("NO_SAFE_STEP");
  } finally {
    block.mockRestore();
  }
  f.input.request_id = "regroup-retry";
  call(f.input);
  advance(4);
  const count = moves.mock.calls.length;
  call({
    action: "stop",
    agent_id: f.input.agent_id!,
    request_id: "stop-regroup",
  });
  advance(5);
  expect(moves.mock.calls.length).toBe(count);
});
test("bow cancels its charge before release when a fresh visible melee approach appears", async () => {
  const f = await behaviorFixture("bow");
  f.enemy.lookAtLocation({ x: 24.5, y: -58.4, z: 30 });
  const use = mock(() => true),
    stop = mock(() => {});
  Object.assign(f.guard, { useItemInSlot: use, stopUsingItem: stop });
  call(f.input);
  advance(3);
  expect(use).toHaveBeenCalled();
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  advance(1);
  const a = f.status().action!;
  expect(a.state).toBe("completed");
  expect(a.evidence["outcome"]).toBe("bow_interrupted_by_melee");
  expect(a.evidence["cancelled_before_release"]).toBe(true);
  expect(a.evidence["shots_released"]).toBe(0);
  expect(stop).toHaveBeenCalled();
});
test("visible observation exposes health and motion but never hidden entity details", async () => {
  const f = await behaviorFixture();
  const { observeAgent } =
    await import("../behavior-pack/src/agent-observation.js");
  f.enemy.health = 3;
  f.enemy.velocity = { x: 0, y: 0, z: -0.1 };
  Object.assign(f.enemy, {
    getAABB: () => ({
      center: f.enemy.getHeadLocation(),
      extent: { x: 0.3, y: 0.9, z: 0.3 },
    }),
  });
  const nearby = spyOn(dimension, "getEntities").mockReturnValue([
    f.enemy,
  ] as never);
  try {
    const first = observeAgent(f.guard as never, f.status());
    expect(first.visible[0]).toMatchObject({
      entity_id: f.enemy.id,
      health: 3,
      velocity: { x: 0, y: 0, z: -0.1 },
    });
    f.enemy.location.z = 10;
    expect(observeAgent(f.guard as never, f.status()).visible).toHaveLength(0);
  } finally {
    nearby.mockRestore();
  }
});
