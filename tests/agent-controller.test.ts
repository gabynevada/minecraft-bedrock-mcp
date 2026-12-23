/** Execute the real pack controller against a deterministic native API boundary. */
import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import type {
  AgentTask,
  AgentInput,
  AgentSnapshot,
  HuntConfig,
  HuntView,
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
type Spawn = { player: FakePlayer; initialSpawn: boolean };
const spawnCallbacks: ((event: Spawn) => void)[] = [];
type Die = {
  deadEntity: FakePlayer;
  damageSource: { damagingEntity?: FakePlayer; cause: string };
};
const dieCallbacks: ((event: Die) => void)[] = [];
class FakePlayer {
  rotation = { x: 0, y: 0 };
  nameTag: string;
  isValid = true;
  id: string;
  selectedSlotIndex = 0;
  typeId = "minecraft:player";
  health = 20;
  gameMode = "survival";
  getGameMode() {
    return this.gameMode;
  }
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
  isInWater = false;
  isSneaking = false;
  families: string[] = [];
  matches(options: { families?: string[] }) {
    return (options.families ?? []).every((f) => this.families.includes(f));
  }
  teleport(
    location: { x: number; y: number; z: number },
    options?: { facingLocation?: { x: number; y: number; z: number } }
  ) {
    this.location = { ...location };
    if (options?.facingLocation) this.lookAtLocation(options.facingLocation);
  }
  // No native path unless a test provides one.
  navigateToLocation(_goal: { x: number; y: number; z: number }) {
    return { isFullPath: false, getPath: () => [] as unknown[] };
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
const fakeWorld = {
  afterEvents: {
    entityHurt: {
      subscribe: (fn: (event: Hurt) => void) => hurtCallbacks.push(fn),
    },
    playerSpawn: {
      subscribe: (fn: (event: Spawn) => void) => spawnCallbacks.push(fn),
    },
    entityDie: {
      subscribe: (fn: (event: Die) => void) => dieCallbacks.push(fn),
    },
  },
  getEntity: (id: string) => players.find((p) => p.id === id && p.isValid),
  getDynamicPropertyIds: () => [...properties.keys()],
  getDynamicProperty: (k: string) => properties.get(k),
  setDynamicProperty: (k: string, v: string | number | boolean | undefined) =>
    v === undefined ? properties.delete(k) : properties.set(k, v),
  getAllPlayers: () => players.filter((p) => p.isValid),
  getDimension: () => dimension,
};
await mock.module("@minecraft/server", () => ({
  world: fakeWorld,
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
  LookDuration: { Continuous: "Continuous" },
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
  delegateOwner?: string,
  observationProfile?: AgentTask["observation_profile"]
) {
  return controller.handleAgent(
    {
      type: "agentOp",
      id: "task",
      identity: input.agent_id ?? input.agent ?? "",
      owner,
      ...(delegateOwner ? { delegate_owner: delegateOwner } : {}),
      ...(observationProfile
        ? { observation_profile: observationProfile }
        : {}),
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
  // Unseen and beyond notice range.
  enemy.location.z = 5;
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
    // Lapses when the next test resets the world, freeing capacity.
    () => players.includes(guard)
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
    if (change === "leash") {
      // Out of strike reach and beyond the leash: no pursuit.
      f.ward.location.z = 40;
      f.enemy.location.z = 25.5;
    }
    if (change === "death") f.guard.health = 0;
    if (change === "stop")
      call({
        action: "stop",
        agent_id: f.input.agent_id!,
        request_id: "stop-behavior",
      });
    // A leash break first walks back toward the ward for up to two seconds.
    advance(change === "leash" ? 45 : 25);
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
  // No attacker around to face instead.
  f.enemy.isValid = false;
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

test("felt and noticed hits attribute a nearby striker; distant, occluded and environmental hits never do", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  const hit = (cause = "entityAttack") =>
    hurtCallbacks.forEach((fn) =>
      fn({
        hurtEntity: f.guard,
        damage: 2,
        damageSource: { damagingEntity: f.enemy, cause },
      })
    );
  // Behind the guardian: never witnessed, only felt or noticed.
  f.enemy.location = { x: 24, y: -60, z: 18 };
  hit();
  f.enemy.location.z = 10;
  hit();
  f.enemy.location.z = 18;
  hit("projectile");
  const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
    {} as never
  );
  try {
    hit();
  } finally {
    blocked.mockRestore();
  }
  hurtCallbacks.forEach((fn) =>
    fn({ hurtEntity: f.guard, damage: 1, damageSource: { cause: "fall" } })
  );
  const v = protectionView(f.input.agent_id!, "owner")!;
  expect(v.observed_self_damage).toBe(9);
  expect(v.events.slice(-5).map((e) => e.attacker_id ?? null)).toEqual([
    f.enemy.id,
    null,
    f.enemy.id,
    null,
    null,
  ]);
  expect(v.observed_damage).toBe(2);
});

test("idle tracking turns toward a felt hit, keeps facing the known striker, then resumes the ward", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  advance(1);
  expect(Math.abs(f.guard.rotation.y)).toBeLessThan(10);
  f.enemy.location = { x: 24, y: -60, z: 18 };
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.guard,
      damage: 2,
      damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
    })
  );
  advance(1);
  expect(Math.abs(f.guard.rotation.y)).toBeGreaterThan(170);
  f.enemy.location.x = 25;
  advance(1);
  expect(f.guard.rotation.y).toBeCloseTo(-153.43, 1);
  // A known attacker stays faced long after the hit, with brief glances back
  // at the ward.
  advance(100);
  const facing: boolean[] = [];
  for (let i = 0; i < 30; i++) {
    advance(1);
    facing.push(f.guard.rotation.y < -120);
  }
  expect(facing.filter(Boolean).length).toBeGreaterThanOrEqual(24);
  expect(facing.some((up) => !up)).toBe(true);
  // Once the attacker is gone, the ward is reacquired.
  f.enemy.isValid = false;
  advance(70);
  const tracking = protectionView(f.input.agent_id!, "owner")!.tracking!;
  expect(tracking.state).toBe("tracking");
  expect(tracking.reacquisitions).toBeGreaterThan(0);
});

test("repeated fresh hits cannot starve idle glances at the ward", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  advance(1);
  const initial = protectionView(f.input.agent_id!, "owner")!.tracking!
    .last_seen_tick;
  f.enemy.location = { x: 24, y: -60, z: 18 };
  for (let i = 0; i < 100; i++) {
    if (i % 10 === 0)
      hurtCallbacks.forEach((fn) =>
        fn({
          hurtEntity: f.guard,
          damage: 1,
          damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
        })
      );
    advance(1);
  }
  const tracking = protectionView(f.input.agent_id!, "owner")!.tracking!;
  expect(tracking.last_seen_tick).toBeGreaterThan(initial + 60);
  expect(f.enemy.health).toBe(20);
});

test("a hit from beyond notice range never turns the guardian", async () => {
  const f = await behaviorFixture();
  advance(1);
  f.enemy.location = { x: 24, y: -60, z: 10 };
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.guard,
      damage: 2,
      damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
    })
  );
  advance(1);
  expect(Math.abs(f.guard.rotation.y)).toBeLessThan(10);
});

test("defense tolerates a briefly unseen ward; only self-defense tolerates an occluded one", async () => {
  const f = await behaviorFixture();
  const { protectionView, checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.guard,
      damage: 2,
      damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
    })
  );
  const self = {
    ...f.input.guard!.defense!,
    event_id: protectionView(f.input.agent_id!, "owner")!.events.slice(-1)[0]!
      .event_id,
  };
  // Block only the ray straight south to the ward; the enemy is off-axis.
  const blocked = spyOn(dimension, "getBlockFromRay").mockImplementation(
    (...args: unknown[]) =>
      Math.abs((args[1] as { x: number }).x) < 0.01 ? ({} as never) : undefined
  );
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const check = (evidence: typeof self) => () =>
    checkDefense(f.input.agent_id!, "owner", evidence, f.enemy.id);
  try {
    expect(check(self)).not.toThrow();
    expect(check(f.input.guard!.defense!)).toThrow("DEFENSE_PLAYER_OCCLUDED");
    clock.mockReturnValue(now + 3000);
    expect(check(self)).not.toThrow();
    // Unseen for 3 s behind the guardian, but not behind a wall: defending
    // the ward still works.
    f.ward.location = { x: 24, y: -60, z: 16 };
    blocked.mockRestore();
    expect(check(f.input.guard!.defense!)).not.toThrow();
    clock.mockReturnValue(now + 5001);
    expect(check(self)).toThrow("DEFENSE_PLAYER_NOT_RECENTLY_SEEN");
    expect(check(f.input.guard!.defense!)).toThrow(
      "DEFENSE_PLAYER_NOT_RECENTLY_SEEN"
    );
    // Beyond the leash, self-defense reaches only attackers within strike reach.
    clock.mockReturnValue(now);
    blocked.mockRestore();
    check(self)();
    f.ward.location.z = 34;
    expect(check(self)).not.toThrow();
    f.enemy.location.z = 26;
    expect(check(self)).toThrow("DEFENSE_LEASH_EXCEEDED");
  } finally {
    clock.mockRestore();
    blocked.mockRestore();
  }
});

test("escort ends as soon as a new attack is attributed", async () => {
  const f = await behaviorFixture();
  f.input.behavior = {
    kind: "escort",
    registration: f.config.registration,
    follow_distance: 3,
  };
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  delete f.input.entity_id;
  Object.assign(f.guard, { moveRelative: mock(() => {}) });
  call(f.input);
  advance(4);
  expect(f.status().action?.state).toBe("running");
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.ward,
      damage: 2,
      damageSource: { damagingEntity: f.enemy, cause: "entityAttack" },
    })
  );
  advance(1);
  expect(f.status().action?.state).toBe("completed");
  expect(f.status().action?.evidence["outcome"]).toBe(
    "escort_interrupted_by_attack"
  );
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
    if (mode === "leash") {
      f.ward.location.x = 34;
      f.enemy.location.z = 25.5;
    }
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
      if (mode === "leash")
        // Every step closes on the ward, which lies to the east-southeast of
        // this south-facing guard (world delta = strafe east, forward south).
        expect(
          (moves.mock.calls as unknown as [number, number][]).every(
            ([strafe, forward]) => 10 * strafe + 4 * forward > 0
          )
        ).toBe(true);
      else expect(moves).not.toHaveBeenCalled();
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

test("a dodge that would cross the leash is skipped and the fight continues", async () => {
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
  advance(5);
  expect(move).not.toHaveBeenCalled();
  expect(f.status().action?.state).toBe("running");
  expect(f.status().action?.evidence["defensive_blocked"]).toBe(true);
  expect(f.enemy.health).toBeLessThan(20);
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
  // Outside the leash a plain step may move closer, never further out.
  expect(() =>
    checkProtectionStep(f.input.agent_id!, "owner", f.config.registration, {
      ...f.guard.location,
      z: 21,
    })
  ).not.toThrow();
  expect(() =>
    checkProtectionStep(f.input.agent_id!, "owner", f.config.registration, {
      ...f.guard.location,
      z: 19,
    })
  ).toThrow("ESCAPE_LEASH_EXCEEDED");
  // An attacker within reach may be fought; one further out may not be chased.
  expect(() =>
    checkDefense(f.input.agent_id!, "owner", f.input.guard!.defense, f.enemy.id)
  ).not.toThrow();
  f.enemy.location.z = 26;
  expect(() =>
    checkDefense(f.input.agent_id!, "owner", f.input.guard!.defense, f.enemy.id)
  ).toThrow("DEFENSE_LEASH_EXCEEDED");
  f.enemy.location.z = 22;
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
    // Three empty plans, ten ticks apart, before the route is abandoned.
    advance(25);
    expect(moves).not.toHaveBeenCalled();
    expect(f.status().action?.reason).toBe("NO_SAFE_PATH");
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

test("a long engagement glances back at the ward without striking during the glance", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  // Witness the ward to the north, then fight the enemy to the south.
  // Glances come after 2.5 s without seeing the ward.
  f.guard.rotation = { x: 0, y: 180 };
  f.ward.location = { x: 24, y: -60, z: 16 };
  advance(1);
  const seenAt = protectionView(f.input.agent_id!, "owner")!.tracking!
    .last_seen_tick;
  f.input.position = { ...f.enemy.getHeadLocation() };
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    call(f.input);
    // Turned to the enemy, the ward goes unseen for 1.5 s.
    advance(5);
    clock.mockReturnValue(now + 3000);
    advance(15);
    const glancing = f.enemy.health;
    advance(1);
    expect(f.status().action?.evidence["ward_glances"]).toBe(1);
    expect(f.enemy.health).toBe(glancing);
    expect(
      protectionView(f.input.agent_id!, "owner")!.tracking!.last_seen_tick
    ).toBeGreaterThan(seenAt);
    advance(30);
    expect(f.status().action?.evidence["ward_glances"]).toBe(1);
    expect(f.enemy.health).toBeLessThan(glancing);
  } finally {
    clock.mockRestore();
  }
});

test("engage_hostiles records witnessed hostile mobs near the ward once, never neutral, named or unseen ones", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  const mob = (type: string, z: number, name = "") => {
    const e = new FakePlayer(type);
    e.typeId = `minecraft:${type}`;
    e.families = ["monster"];
    e.nameTag = name;
    e.location = { x: 24.5, y: -60, z };
    players.push(e);
    return e;
  };
  const zombie = mob("zombie", 23),
    enderman = mob("enderman", 23),
    named = mob("zombie", 23, "Bob"),
    hidden = mob("zombie", 16);
  const entities = spyOn(dimension, "getEntities").mockReturnValue([
    zombie,
    enderman,
    named,
    hidden,
  ] as never);
  try {
    advance(5);
    expect(
      protectionView(f.input.agent_id!, "owner")!.events.filter(
        (e) => e.cause === "hostile_approach"
      )
    ).toHaveLength(0);
    Object.assign(f.config, { engage_hostiles: true, hostile_radius: 8 });
    advance(5);
    advance(5);
    const sightings = protectionView(f.input.agent_id!, "owner")!.events.filter(
      (e) => e.cause === "hostile_approach"
    );
    expect(sightings).toHaveLength(1);
    expect(sightings[0]).toMatchObject({
      attacker_id: zombie.id,
      victim_id: f.ward.id,
      damage: 0,
    });
  } finally {
    entities.mockRestore();
  }
});

test("persistent registration never teleports an unseen ward; offline and plain registrations fail", async () => {
  const { registerProtection, clearProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  const guard = new FakePlayer("RejoinGuard"),
    ward = new FakePlayer("RejoinWard");
  ward.location = { x: 60, y: -60, z: 60 };
  players.push(guard, ward);
  const native = guard as unknown as Parameters<typeof registerProtection>[2];
  const config = {
    registration: "rejoin",
    player: "RejoinWard",
    max_chase_distance: 10,
    aggression_ttl_ms: 10000,
    allow_player_retaliation: false,
    expires_at: Date.now() + 10000,
  };
  expect(() =>
    registerProtection("rejoin", "owner", native, config, () => true)
  ).toThrow("PROTECTED_PLAYER_NOT_VISIBLE");
  expect(() =>
    registerProtection(
      "rejoin",
      "owner",
      native,
      { ...config, player: "Nobody", rejoin: true },
      () => true
    )
  ).toThrow("PROTECTED_PLAYER_OFFLINE");
  const view = registerProtection(
    "rejoin",
    "owner",
    native,
    { ...config, rejoin: true },
    () => true
  );
  expect(view.player_entity_id).toBe(ward.id);
  expect(guard.location).toEqual({ x: 24, y: -60, z: 20 });
  expect(view.tracking).toBeUndefined();
  clearProtection("rejoin");
});

test("search walks to where the ward was last witnessed and stops on reacquiring it", async () => {
  const f = await behaviorFixture();
  f.input.behavior = {
    kind: "search",
    registration: f.config.registration,
    follow_distance: 3,
  };
  delete f.input.entity_id;
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  const route = spyOn(f.guard, "navigateToLocation").mockReturnValue({
    isFullPath: true,
    getPath: () => [{}, {}],
  });
  const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
    {} as never
  );
  try {
    f.ward.location = { x: 24, y: -60, z: 40 };
    call(f.input);
    advance(2);
    expect(route).toHaveBeenCalled();
    // The last witnessed point, never the hidden live position.
    expect(route.mock.calls[0]![0]).toEqual({ x: 24, y: -60, z: 24 });
    blocked.mockRestore();
    advance(2);
    expect(f.status().action?.evidence["outcome"]).toBe("ward_reacquired");
  } finally {
    blocked.mockRestore();
    route.mockRestore();
  }
});

test("a distant escort routes with native pathfinding toward the witnessed ward", async () => {
  const f = await behaviorFixture();
  f.ward.location.z = 34;
  f.input.behavior = {
    kind: "escort",
    registration: f.config.registration,
    follow_distance: 3,
  };
  delete f.input.entity_id;
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  const route = spyOn(f.guard, "navigateToLocation").mockReturnValue({
    isFullPath: true,
    getPath: () => [{}, {}],
  });
  try {
    call(f.input);
    advance(4);
    // The first leg covers ten of the fourteen blocks to the ward.
    expect(route.mock.calls[0]![0]).toEqual({ x: 24, y: -60, z: 30 });
    expect(f.status().action?.evidence["full_path"]).toBe(true);
    expect(f.status().action?.state).toBe("running");
  } finally {
    route.mockRestore();
  }
});

test("resupply moves a guardian kit from a chest, equipping empty armor slots and leaving the rest", async () => {
  const f = await behaviorFixture();
  const stack = (typeId: string, amount = 1, potion?: string) => ({
    typeId,
    amount,
    getComponent: (id: string) =>
      id === "minecraft:potion" && potion
        ? {
            potionEffectType: { id: potion },
            potionDeliveryType: { id: "Consume" },
          }
        : undefined,
    getLore: () => [],
    getDynamicPropertyIds: () => [],
  });
  const chestItems = new Map<number, ReturnType<typeof stack>>([
    [0, stack("minecraft:iron_helmet")],
    [1, stack("minecraft:diamond_sword")],
    [2, stack("minecraft:potion", 1, "minecraft:healing")],
    [3, stack("minecraft:potion", 1, "minecraft:healing")],
    [4, stack("minecraft:arrow", 64)],
    [5, stack("minecraft:bread", 32)],
    [6, stack("minecraft:shield")],
  ]);
  const inventory = f.guard.getComponent(
    "minecraft:inventory" as never
  ) as unknown as {
    container: { size: number; getItem(slot: number): unknown };
  };
  const bag = inventory.container;
  Object.assign(bag, {
    setItem: (slot: number, item?: unknown) =>
      item ? f.items.set(slot, item as never) : f.items.delete(slot),
  });
  const chest = {
    size: 27,
    getItem: (slot: number) => chestItems.get(slot),
    setItem: (slot: number, item?: ReturnType<typeof stack>) =>
      item ? chestItems.set(slot, item) : chestItems.delete(slot),
    transferItem: (slot: number, to: typeof bag & { setItem: Function }) => {
      const item = chestItems.get(slot);
      const free = Array.from({ length: to.size }, (_, i) => i).find(
        (i) => !to.getItem(i)
      );
      if (!item || free === undefined) return item;
      to.setItem(free, item);
      chestItems.delete(slot);
      return undefined;
    },
  };
  const worn = new Map<string, unknown>();
  const original = f.guard.getComponent.bind(f.guard);
  Object.assign(f.guard, {
    getComponent: (id: string) =>
      id === "minecraft:equippable"
        ? {
            getEquipment: (slot: string) => worn.get(slot),
            setEquipment: (slot: string, item: unknown) => {
              worn.set(slot, item);
              return true;
            },
          }
        : original(id),
  });
  const block = spyOn(dimension, "getBlock").mockImplementation(((p: {
    x: number;
    y: number;
    z: number;
  }) =>
    p.x === 25 && p.y === -60 && p.z === 21
      ? { getComponent: () => ({ container: chest }) }
      : {
          isValid: true,
          isAir: p.y >= -60,
          isLiquid: false,
          isSolid: p.y < -60,
          typeId: p.y >= -60 ? "minecraft:air" : "minecraft:grass_block",
          permutation: { getAllStates: () => ({}) },
        }) as never);
  try {
    call({
      action: "behavior",
      agent_id: f.input.agent_id!,
      request_id: "resupply",
      position: { x: 25, y: -60, z: 21 },
      behavior: { kind: "resupply", registration: "" },
    });
    advance(1);
    const action = f.status().action!;
    expect(action.state).toBe("completed");
    expect(worn.get("Head")).toMatchObject({ typeId: "minecraft:iron_helmet" });
    expect(worn.get("Offhand")).toMatchObject({ typeId: "minecraft:shield" });
    // Already armed with an iron sword: the diamond sword stays in the chest.
    expect([...chestItems.values()].map((i) => i.typeId)).toEqual([
      "minecraft:diamond_sword",
    ]);
    expect(action.evidence["taken"]).toEqual([
      "minecraft:iron_helmet",
      "minecraft:potion",
      "minecraft:potion",
      "minecraft:arrow",
      "minecraft:bread",
      "minecraft:shield",
    ]);
  } finally {
    block.mockRestore();
  }
});

test("live gear is checkpointed so a restart restores it, and death voids the checkpoint", async () => {
  const created = data(
    call({ action: "create", name: "Keeper", request_id: "create" })
  );
  const key = `mcp_agents:${created.agent_id}`;
  const record = () => JSON.parse(String(properties.get(key)));
  advance(200);
  expect(record().checkpoint).toEqual({ selected: 0, slots: {} });
  await reload();
  let status = data(call({ action: "status", agent_id: created.agent_id! }));
  expect(status.equipment_state).toBe("saved");
  expect(status.recovery_error).toBe(
    "Equipment restored from the last live checkpoint"
  );

  const other = data(
    call({ action: "create", name: "Fallen", request_id: "create-2" })
  );
  const otherKey = `mcp_agents:${other.agent_id}`;
  advance(200);
  expect(JSON.parse(String(properties.get(otherKey))).checkpoint).toBeDefined();
  players.find((p) => p.name === "Fallen")!.health = 0;
  advance(1);
  expect(
    JSON.parse(String(properties.get(otherKey))).checkpoint
  ).toBeUndefined();
  await reload();
  status = data(call({ action: "status", agent_id: other.agent_id! }));
  expect(status.equipment_state).toBe("none");
});

test("resupply routes to open ground beside a distant chest, never into the chest block", async () => {
  const f = await behaviorFixture();
  const route = spyOn(f.guard, "navigateToLocation").mockReturnValue({
    isFullPath: true,
    getPath: () => [{}, {}],
  });
  try {
    call({
      action: "behavior",
      agent_id: f.input.agent_id!,
      request_id: "resupply-far",
      position: { x: 34, y: -60, z: 20 },
      behavior: { kind: "resupply", registration: "" },
    });
    advance(1);
    expect(f.status().action?.state).toBe("running");
    // Nearest open side of the chest at x=34, facing the guard at x=24.
    expect(route.mock.calls[0]![0]).toEqual({ x: 33.5, y: -60, z: 20.5 });
  } finally {
    route.mockRestore();
  }
});

test("knocked past the leash, the guardian keeps fighting an attacker within reach", async () => {
  const f = await behaviorFixture();
  // The ward is 11.5 blocks away: just outside the 10-block leash.
  f.ward.location = { x: 24, y: -60, z: 31.5 };
  f.input.position = { ...f.enemy.getHeadLocation() };
  const move = mock(() => {});
  Object.assign(f.guard, { moveRelative: move });
  call(f.input);
  advance(10);
  expect(f.status().action?.state).toBe("running");
  expect(f.enemy.health).toBeLessThan(20);
  expect(move).not.toHaveBeenCalled();
});

test("beyond the leash, a distant attacker is not chased: the guardian walks back first", async () => {
  const f = await behaviorFixture();
  f.ward.location = { x: 24, y: -60, z: 31.5 };
  f.enemy.location = { x: 24.5, y: -60, z: 25.5 };
  f.input.position = { ...f.enemy.getHeadLocation() };
  const moves: [number, number][] = [];
  Object.assign(f.guard, {
    moveRelative: (strafe: number, forward: number) => {
      moves.push([strafe, forward]);
      f.guard.location.z += forward * 0.3;
    },
  });
  call(f.input);
  advance(1);
  expect(f.status().action?.evidence["stage"]).toBe("return_to_leash");
  expect(f.enemy.health).toBe(20);
  // Facing the enemy to the south, the ward is straight ahead.
  expect(moves[0]![1]).toBeCloseTo(1, 1);
  advance(30);
  expect(f.status().action?.evidence["leash_returns"]).toBe(1);
  expect(f.enemy.health).toBeLessThan(20);
});

test("a guardian that cannot return inside the leash stops a distant fight", async () => {
  const f = await behaviorFixture();
  f.ward.location = { x: 24, y: -60, z: 31.5 };
  f.enemy.location = { x: 24.5, y: -60, z: 25.5 };
  call(f.input);
  advance(45);
  expect(f.status().action?.reason).toBe("DEFENSE_LEASH_EXCEEDED");
  expect(f.enemy.health).toBe(20);
});

function giveShield(guard: FakePlayer) {
  const original = guard.getComponent.bind(guard);
  Object.assign(guard, {
    getComponent: (id: string): unknown =>
      id === "minecraft:equippable"
        ? {
            getEquipment: (slot: string) =>
              slot === "Offhand" ? { typeId: "minecraft:shield" } : undefined,
            setEquipment: (): boolean => true,
          }
        : original(id),
  });
}

test("a melee fight holds the shield up between strikes and drops it only to strike", async () => {
  const f = await behaviorFixture();
  giveShield(f.guard);
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  const atStrike: boolean[] = [];
  const attack = (
    f.guard as unknown as { attackEntity(e: FakePlayer): boolean }
  ).attackEntity.bind(f.guard);
  Object.assign(f.guard, {
    attackEntity: (e: FakePlayer) => {
      atStrike.push(f.guard.isSneaking);
      return attack(e);
    },
  });
  call(f.input);
  const raised: boolean[] = [];
  for (let i = 0; i < 25; i++) {
    advance(1);
    raised.push(f.guard.isSneaking);
  }
  expect(atStrike.length).toBeGreaterThan(0);
  expect(atStrike.every((up) => !up)).toBe(true);
  expect(raised.some((up) => up)).toBe(true);
  expect(f.status().action?.evidence["shield_raises"]).toBeGreaterThan(0);
});

test("without a shield the guardian never crouches to block", async () => {
  const f = await behaviorFixture();
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  call(f.input);
  for (let i = 0; i < 15; i++) {
    advance(1);
    expect(f.guard.isSneaking).toBe(false);
  }
});

test("shield hold creates no attacks and reports separation without claiming knockback", async () => {
  const f = await behaviorFixture();
  giveShield(f.guard);
  f.input.behavior = { kind: "brace", registration: f.config.registration };
  delete f.input.guard!.item;
  delete f.input.guard!.defense;
  call(f.input);
  advance(6);
  expect(f.guard.isSneaking).toBe(true);
  expect(f.enemy.health).toBe(20);
  expect(f.status().action?.evidence["shield_hold_ticks"]).toBe(6);
  f.enemy.location.z += 2;
  advance(1);
  expect(f.status().action).toMatchObject({
    state: "completed",
    evidence: { outcome: "shield_spacing_observed", strikes: 0 },
  });
  expect(f.guard.isSneaking).toBe(false);
  expect(f.enemy.health).toBe(20);
});

test("shield hold expires after one second even without separation", async () => {
  const f = await behaviorFixture();
  giveShield(f.guard);
  f.input.behavior = { kind: "brace", registration: f.config.registration };
  delete f.input.guard!.item;
  delete f.input.guard!.defense;
  call(f.input);
  advance(20);
  expect(f.status().action).toMatchObject({
    state: "completed",
    evidence: {
      outcome: "shield_hold_complete",
      strikes: 0,
      shield_hold_ticks: 20,
    },
  });
  expect(f.guard.isSneaking).toBe(false);
  expect(f.enemy.health).toBe(20);
});

for (const removed of [true, false])
  test(`shield hold stops on ${removed ? "equipment loss" : "cancellation"}`, async () => {
    const f = await behaviorFixture();
    giveShield(f.guard);
    f.input.behavior = { kind: "brace", registration: f.config.registration };
    delete f.input.guard!.item;
    delete f.input.guard!.defense;
    call(f.input);
    advance(2);
    if (removed) {
      const original = f.guard.getComponent.bind(f.guard);
      Object.assign(f.guard, {
        getComponent: (id: string): unknown =>
          id === "minecraft:equippable"
            ? { getEquipment: () => undefined }
            : original(id),
      });
      advance(1);
      expect(f.status().action?.reason).toBe("SHIELD_REQUIRED");
    } else
      call({
        action: "stop",
        agent_id: f.input.agent_id!,
        request_id: "stop-brace",
      });
    expect(f.guard.isSneaking).toBe(false);
  });

test("engagement sprints on checked ground and stops sprinting before a strike", async () => {
  const f = await behaviorFixture();
  f.enemy.location.z = 27;
  call(f.input);
  advance(2);
  expect((f.guard as unknown as { isSprinting: boolean }).isSprinting).toBe(
    true
  );
  expect(f.status().action?.evidence["sprint_ticks"]).toBeGreaterThan(0);
  f.enemy.location = { ...f.guard.location, z: f.guard.location.z + 2 };
  advance(2);
  expect((f.guard as unknown as { isSprinting: boolean }).isSprinting).toBe(
    false
  );
  expect(f.enemy.health).toBeLessThan(20);
});

for (const far of [true, false])
  test(`new ward attacker ${far ? "interrupts distant pursuit" : "preserves in-reach finish"}`, async () => {
    const f = await behaviorFixture();
    f.enemy.location.z = far ? 27 : 22;
    const other = new FakePlayer(`Other${far}`);
    other.location = { x: 25, y: -60, z: 23 };
    players.push(other);
    call(f.input);
    advance(8);
    hurtCallbacks.forEach((fn) =>
      fn({
        hurtEntity: f.ward,
        damage: 2,
        damageSource: { damagingEntity: other, cause: "entityAttack" },
      })
    );
    advance(1);
    if (far) {
      expect(f.status().action).toMatchObject({
        state: "completed",
        evidence: {
          outcome: "ward_attacker_changed",
          reconsider_for_attacker: other.id,
        },
      });
      expect((f.guard as unknown as { isSprinting: boolean }).isSprinting).toBe(
        false
      );
    } else expect(f.status().action?.state).toBe("running");
    expect(other.health).toBe(20);
  });

test("golden apple consumption records native recovery effects separately from health", async () => {
  const f = await behaviorFixture();
  const { observeItem } = await import("../behavior-pack/src/agent-items.js");
  const apple = f.items.get(10)!;
  apple.typeId = "minecraft:golden_apple";
  apple.amount = 2;
  const observed = observeItem(
    apple as unknown as Parameters<typeof observeItem>[0],
    10
  );
  expect(observed.capability).toBe("regeneration");
  f.guard.health = 8;
  f.input.behavior = { kind: "recover", registration: f.config.registration };
  delete f.input.guard!.defense;
  delete f.input.entity_id;
  f.input.guard!.item!.fingerprint = observed.fingerprint!;
  call(f.input);
  advance(2);
  apple.amount--;
  advance(1);
  expect(f.status().action?.state).toBe("running");
  Object.assign(f.guard, {
    getEffects: () => [
      { typeId: "minecraft:absorption", amplifier: 0, duration: 2400 },
      { typeId: "minecraft:regeneration", amplifier: 1, duration: 100 },
    ],
  });
  advance(1);
  expect(f.status().action).toMatchObject({
    state: "completed",
    evidence: {
      verification: "consumed",
      recovery_effects_verified: true,
      after: { health: 8, count: 1 },
    },
  });
});

test("an idle guardian raises its shield at an imminent hit and lowers it when protection ends", async () => {
  const f = await behaviorFixture();
  const { clearProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  giveShield(f.guard);
  advance(1);
  expect(f.guard.isSneaking).toBe(false);
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  advance(1);
  expect(f.guard.isSneaking).toBe(true);
  clearProtection(f.input.agent_id!, "owner");
  expect(f.guard.isSneaking).toBe(false);
});

test("a gear checkpoint leaves out an offhand shield instead of dropping all gear", () => {
  const created = data(
    call({ action: "create", name: "Shielded", request_id: "create" })
  );
  // An unsupported shield would otherwise void the whole snapshot.
  giveShield(players.find((p) => p.name === "Shielded")!);
  advance(200);
  expect(
    JSON.parse(String(properties.get(`mcp_agents:${created.agent_id}`)))
      .checkpoint
  ).toEqual({ selected: 0, slots: {} });
});

function escortInput(f: Awaited<ReturnType<typeof behaviorFixture>>) {
  f.input.behavior = {
    kind: "escort",
    registration: f.config.registration,
    follow_distance: 3,
  };
  delete f.input.entity_id;
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  Object.assign(f.guard, { moveRelative: mock(() => {}) });
}

test("an escort ends on any new hit, even one with no identifiable attacker", async () => {
  const f = await behaviorFixture();
  escortInput(f);
  call(f.input);
  advance(4);
  expect(f.status().action?.state).toBe("running");
  hurtCallbacks.forEach((fn) =>
    fn({ hurtEntity: f.ward, damage: 2, damageSource: { cause: "projectile" } })
  );
  advance(1);
  expect(f.status().action?.evidence["outcome"]).toBe(
    "escort_interrupted_by_attack"
  );
});

test("an escort ends on a newly imminent threat, but not on one it started with", async () => {
  const f = await behaviorFixture();
  escortInput(f);
  // The confirmed attacker already faces the guardian at the start.
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  call(f.input);
  advance(4);
  expect(f.status().action?.state).toBe("running");
  f.input.request_id = "escort-2";
  // Facing east, away from both the guardian and the ward.
  f.enemy.lookAtLocation({ x: 40, y: -58.4, z: 22 });
  call({ action: "stop", agent_id: f.input.agent_id!, request_id: "stop" });
  call(f.input);
  advance(2);
  expect(f.status().action?.state).toBe("running");
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  advance(1);
  expect(f.status().action?.evidence["outcome"]).toBe(
    "escort_interrupted_by_threat"
  );
});

test("a search ends as soon as either actor is hit", async () => {
  const f = await behaviorFixture();
  f.input.behavior = {
    kind: "search",
    registration: f.config.registration,
    follow_distance: 3,
  };
  delete f.input.entity_id;
  delete f.input.guard!.defense;
  delete f.input.guard!.item;
  const route = spyOn(f.guard, "navigateToLocation").mockReturnValue({
    isFullPath: true,
    getPath: () => [{}, {}],
  });
  const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
    {} as never
  );
  try {
    f.ward.location = { x: 24, y: -60, z: 40 };
    call(f.input);
    advance(2);
    expect(f.status().action?.state).toBe("running");
    hurtCallbacks.forEach((fn) =>
      fn({ hurtEntity: f.guard, damage: 2, damageSource: { cause: "fall" } })
    );
    advance(1);
    expect(f.status().action?.evidence["outcome"]).toBe(
      "search_interrupted_by_attack"
    );
  } finally {
    blocked.mockRestore();
    route.mockRestore();
  }
});

test("registration waits for explicit recovery and turns toward a close visible ward without teleporting", async () => {
  const { registerProtection, clearProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  const guard = new FakePlayer("SettleGuard"),
    ward = new FakePlayer("SettleWard");
  players.push(guard, ward);
  const native = guard as unknown as Parameters<typeof registerProtection>[2];
  const config = {
    registration: "settle",
    player: "SettleWard",
    max_chase_distance: 10,
    aggression_ttl_ms: 10000,
    allow_player_retaliation: false,
    expires_at: Date.now() + 10000,
    rejoin: true,
  };
  // Far away and just joined: wait, no teleport yet.
  ward.location = { x: 80, y: -60, z: 80 };
  expect(() =>
    registerProtection(
      "settle",
      "owner",
      native,
      { ...config, player: "Nobody" },
      () => true
    )
  ).toThrow("PROTECTED_PLAYER_OFFLINE");
  spawnCallbacks.forEach((fn) => fn({ player: ward, initialSpawn: true }));
  registerProtection("settle", "owner", native, config, () => true);
  expect(guard.location).toEqual({ x: 24, y: -60, z: 20 });
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 5001);
  try {
    registerProtection(
      "settle",
      "owner",
      native,
      { ...config, expires_at: Date.now() + 10000 },
      () => true
    );
    expect(guard.location).toEqual({ x: 24, y: -60, z: 20 });
  } finally {
    clock.mockRestore();
  }
  clearProtection("settle");
  // Close behind the guardian and in plain view: turn, never teleport.
  guard.location = { x: 24, y: -60, z: 20 };
  guard.rotation = { x: 0, y: 0 };
  ward.location = { x: 24, y: -60, z: 10 };
  registerProtection("settle", "owner", native, config, () => true);
  expect(guard.location).toEqual({ x: 24, y: -60, z: 20 });
  expect(Math.abs(guard.rotation.y)).toBeGreaterThan(170);
  clearProtection("settle");
});

test("resupply survives an empty first plan after a fresh spawn and routes long trips in legs", async () => {
  const f = await behaviorFixture();
  let plans = 0;
  const route = spyOn(f.guard, "navigateToLocation").mockImplementation(
    () =>
      (++plans === 1
        ? { isFullPath: false, getPath: () => [] }
        : { isFullPath: true, getPath: () => [{}, {}] }) as never
  );
  try {
    call({
      action: "behavior",
      agent_id: f.input.agent_id!,
      request_id: "resupply-fresh",
      position: { x: 54, y: -60, z: 20 },
      behavior: { kind: "resupply", registration: "" },
    });
    advance(1);
    expect(f.status().action?.state).toBe("running");
    advance(20);
    expect(f.status().action?.state).toBe("running");
    expect(f.status().action?.evidence["failed_plans"]).toBe(1);
    // A 30-block trip plans a ten-block leg first, toward the chest's west side.
    const leg = route.mock.calls[1]![0];
    expect(leg.x).toBeCloseTo(34, 1);
    expect(leg.z).toBeCloseTo(20.17, 1);
  } finally {
    route.mockRestore();
  }
});

test("a melee fight against a flying attacker holds position and strikes only as it swoops into reach", async () => {
  const f = await behaviorFixture();
  giveShield(f.guard);
  // Hovering four blocks up and out of reach.
  f.enemy.location = { x: 24.5, y: -56, z: 22 };
  Object.assign(f.enemy, { isOnGround: false });
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  f.input.position = { ...f.enemy.getHeadLocation() };
  const moves = mock(() => {});
  Object.assign(f.guard, { moveRelative: moves });
  call(f.input);
  advance(10);
  expect(f.status().action?.evidence["stage"]).toBe("await_swoop");
  expect(moves).not.toHaveBeenCalled();
  expect(f.enemy.health).toBe(20);
  // It swoops down into reach, tracked all the way.
  for (let y = -56.5; y >= -60; y -= 0.5) {
    f.enemy.location = { x: 24.5, y, z: 22 };
    advance(1);
  }
  advance(12);
  expect(f.enemy.health).toBeLessThan(20);
});

test("a nearby hit on the ward is noticed outside the view, turning the guardian, but never through a wall", async () => {
  const f = await behaviorFixture();
  const { protectionView } =
    await import("../behavior-pack/src/agent-protection.js");
  const striker = new FakePlayer("Striker");
  // Beside the ward, 63 degrees off a guardian facing the ward to the south.
  striker.location = { x: 19.5, y: -60, z: 22.3 };
  players.push(striker);
  advance(1);
  const strike = () =>
    hurtCallbacks.forEach((fn) =>
      fn({
        hurtEntity: f.ward,
        damage: 3,
        damageSource: { damagingEntity: striker, cause: "entityAttack" },
      })
    );
  const blocked = spyOn(dimension, "getBlockFromRay").mockImplementation(
    (...args: unknown[]) =>
      (args[1] as { x: number }).x < -0.5 ? ({} as never) : undefined
  );
  try {
    strike();
    expect(
      protectionView(f.input.agent_id!, "owner")!.events.slice(-1)[0]
        ?.attacker_id
    ).toBeUndefined();
  } finally {
    blocked.mockRestore();
  }
  strike();
  expect(
    protectionView(f.input.agent_id!, "owner")!.events.slice(-1)[0]?.attacker_id
  ).toBe(striker.id);
  advance(1);
  // Now facing the striker to the west-southwest.
  expect(f.guard.rotation.y).toBeGreaterThan(45);
});

test("a known attacker that backs off stays faced, unless it is a player and retaliation is off", async () => {
  const f = await behaviorFixture();
  // It struck the ward, then stepped back beside the guardian's view.
  f.enemy.location = { x: 21, y: -60, z: 25 };
  advance(1);
  const sample = () => {
    const yaws: number[] = [];
    for (let i = 0; i < 30; i++) {
      advance(1);
      yaws.push(f.guard.rotation.y);
    }
    return yaws;
  };
  // Facing the attacker to the south-west (about 31 degrees) most of the time.
  let yaws = sample();
  expect(yaws.filter((y) => y > 20 && y < 45).length).toBeGreaterThanOrEqual(
    24
  );
  f.config.allow_player_retaliation = false;
  yaws = sample();
  expect(yaws.every((y) => Math.abs(y) < 5)).toBe(true);
});

async function huntFixture(config: Partial<HuntConfig> = {}) {
  const hunt = await import("../behavior-pack/src/agent-hunt.js");
  const created = data(
    call({ action: "create", name: "Hunter", request_id: "create-hunter" })
  );
  const hunter = players[0]!,
    prey = new FakePlayer("Prey"),
    bystander = new FakePlayer("Bystander");
  // The hunter faces +z: both stand in plain view.
  prey.location = { x: 24, y: -60, z: 24 };
  bystander.location = { x: 25, y: -60, z: 23 };
  players.push(prey, bystander);
  const inventory = { size: 36, getItem: () => undefined, swapItems: () => {} };
  const original = hunter.getComponent.bind(hunter);
  Object.assign(hunter, {
    getComponent: (id: string) =>
      id === "minecraft:inventory" ? { container: inventory } : original(id),
  });
  const cfg: HuntConfig = {
    registration: "hunt-r",
    players: ["Prey"],
    tracking: "sight",
    hunting_from: Date.now() - 1,
    respawn_grace_ms: 30000,
    until: "all_killed",
    allow_retaliation: "mobs",
    aggression_ttl_ms: 10000,
    expires_at: Date.now() + 20000,
    announce: false,
    ...config,
  };
  const agent = created.agent_id!;
  hunt.registerHunt(
    agent,
    "owner",
    hunter as unknown as Parameters<typeof hunt.registerHunt>[2],
    cfg,
    () => players.includes(hunter)
  );
  const guard = (quarry_id: string) => ({
    registration: cfg.registration,
    quarry_id,
  });
  return {
    ...hunt,
    agent,
    hunter,
    prey,
    bystander,
    cfg,
    guard,
    view: () => hunt.huntView(agent, "owner")!,
    check: (target: FakePlayer, quarry = target) => {
      try {
        hunt.checkHunt(agent, "owner", guard(quarry.id), target.id);
        return "ok";
      } catch (e) {
        return (e as Error).message;
      }
    },
  };
}
test("a hunt authorizes only a visible, huntable quarry inside the arena", async () => {
  const f = await huntFixture({
    arena: { center: { x: 24, y: -60, z: 22 }, radius: 8 },
  });
  expect(f.check(f.prey)).toBe("ok");
  // A bystander is never a quarry, whatever the guard claims.
  expect(f.check(f.bystander)).toBe("HUNT_TARGET_EXCLUDED");
  expect(f.check(f.bystander, f.prey)).toBe("HUNT_NOT_AUTHORIZED");
  f.prey.location = { x: 24, y: -60, z: 16 };
  expect(f.check(f.prey)).toBe("HUNT_TARGET_NOT_VISIBLE");
  f.prey.location = { x: 24, y: -60, z: 40 };
  expect(f.check(f.prey)).toBe("QUARRY_OUT_OF_BOUNDS");
  f.prey.location = { x: 24, y: -60, z: 24 };
  f.hunter.location = { x: 24, y: -60, z: 12 };
  expect(f.check(f.prey)).toBe("ARENA_EXCEEDED");
  f.clearHunt(f.agent);
  expect(f.check(f.prey)).toBe("HUNT_NOT_AUTHORIZED");
});
test("the head start forbids pursuit and strikes and keeps the hunter's eyes down", async () => {
  const f = await huntFixture({ hunting_from: Date.now() + 60000 });
  expect(f.check(f.prey)).toBe("HUNT_HEAD_START");
  advance(1);
  expect(f.hunter.getRotation().x).toBeGreaterThan(80);
  expect(f.view().quarry[0]!.last_seen).toBeUndefined();
});
test("kills count only for the hunter's own hit; any death earns respawn grace", async () => {
  const f = await huntFixture();
  const die = (by?: FakePlayer) => {
    f.prey.health = 0;
    dieCallbacks.forEach((fn) =>
      fn({
        deadEntity: f.prey,
        damageSource: {
          ...(by ? { damagingEntity: by } : {}),
          cause: by ? "entityAttack" : "fall",
        },
      })
    );
  };
  die(f.bystander);
  expect(f.view().quarry[0]).toMatchObject({ state: "respawning", kills: 0 });
  expect(f.view().kills).toEqual([]);
  f.prey.health = 20;
  expect(f.view().quarry[0]!.state).toBe("grace");
  expect(f.check(f.prey)).toBe("QUARRY_GRACE");
  // Striking the hunter forfeits the grace.
  hurtCallbacks.forEach((fn) =>
    fn({
      hurtEntity: f.hunter,
      damage: 2,
      damageSource: { damagingEntity: f.prey, cause: "entityAttack" },
    })
  );
  expect(f.check(f.prey)).toBe("ok");
  die(f.hunter);
  expect(f.view().quarry[0]).toMatchObject({ state: "killed", kills: 1 });
  expect(f.view().kills).toMatchObject([
    { quarry_id: f.prey.id, name: "Prey", cause: "entityAttack" },
  ]);
  f.prey.health = 20;
  expect(f.check(f.prey)).toBe("QUARRY_KILLED");
});
test("an endless hunt keeps a killed quarry in play after its grace", async () => {
  const f = await huntFixture({ until: "limit", respawn_grace_ms: 0 });
  f.prey.health = 0;
  dieCallbacks.forEach((fn) =>
    fn({
      deadEntity: f.prey,
      damageSource: { damagingEntity: f.hunter, cause: "entityAttack" },
    })
  );
  expect(f.view().quarry[0]).toMatchObject({ state: "respawning", kills: 1 });
  f.prey.health = 20;
  expect(f.check(f.prey)).toBe("ok");
});
test("a quarry is found by name again after relogging", async () => {
  const f = await huntFixture();
  const old = f.prey.id;
  f.prey.disconnect();
  expect(f.view().quarry[0]!.state).toBe("offline");
  const back = new FakePlayer("Prey");
  back.location = { x: 24, y: -60, z: 24 };
  players.push(back);
  expect(f.view().quarry[0]).toMatchObject({
    state: "hunting",
    entity_id: back.id,
  });
  expect(back.id).not.toBe(old);
  expect(f.check(back)).toBe("ok");
});
test("restricted principals hunt only their own characters, never themselves", async () => {
  const hunt = (input: AgentInput, players: string[]) =>
    controller.handleAgent({
      type: "agentOp",
      id: "hunt",
      identity: input.agent!,
      owner: "owner",
      access: team,
      generation: controller.agentGeneration,
      expires: Date.now() + 10000,
      op: "hunt",
      hunt: {
        registration: "r",
        players,
        tracking: "sight",
        hunting_from: Date.now(),
        respawn_grace_ms: 0,
        until: "all_killed",
        allow_retaliation: "mobs",
        aggression_ttl_ms: 10000,
        expires_at: Date.now() + 20000,
      },
      profile: {
        mode: "manual",
        name: "Default",
        spawn: { x: 24, y: -60, z: 20 },
        dimension: "overworld",
        gamemode: "survival",
      },
      input,
    });
  call(
    { action: "create", name: "Stalker", request_id: "s" },
    "owner",
    "command",
    team
  );
  call(
    { action: "create", name: "Duelist", request_id: "d" },
    "x",
    "command",
    team
  );
  players.push(new FakePlayer("Neighbor"));
  const stalker = { action: "status" as const, agent: "Stalker" };
  expect(hunt(stalker, ["Neighbor"]).statusMessage).toBe(
    "HUNT_TARGET_FORBIDDEN"
  );
  expect(hunt(stalker, ["Stalker"]).statusMessage).toBe("HUNT_SELF");
  const ok = hunt(stalker, ["Duelist"]);
  expect(ok.statusCode).toBe(0);
  expect((ok.data as HuntView).quarry[0]).toMatchObject({
    name: "Duelist",
    state: "hunting",
  });
  expect(
    (
      call({ action: "status", agent: "Stalker" }, "owner", "observe", team)
        .data as { hunt?: HuntView }
    ).hunt?.registration
  ).toBe("r");
});
test("native pursuit sprints after a hunt-guarded quarry and stops in reach", async () => {
  const f = await huntFixture();
  const pursue = (target: FakePlayer, id: string): AgentInput => ({
    action: "behavior",
    agent_id: f.agent,
    request_id: id,
    entity_id: target.id,
    behavior: { kind: "pursue", registration: f.cfg.registration },
    guard: {
      generation: controller.agentGeneration,
      agent_id: f.agent,
      tick,
      max_age_ticks: 40,
      hunt: f.guard(f.prey.id),
    },
  });
  const status = () =>
    data(call({ action: "status", agent_id: f.agent })).action!;
  expect(call(pursue(f.bystander, "wrong")).statusCode).not.toBe(0);
  call(pursue(f.prey, "chase"));
  advance(2);
  expect((f.hunter as unknown as { isSprinting?: boolean }).isSprinting).toBe(
    true
  );
  f.prey.location = { x: 24, y: -60, z: 22 };
  advance(2);
  expect(status()).toMatchObject({
    state: "completed",
    evidence: { outcome: "quarry_in_reach" },
  });
  expect((f.hunter as unknown as { isSprinting?: boolean }).isSprinting).toBe(
    false
  );
});
test("native engagement strikes a hunted quarry and rechecks the hunt every tick", async () => {
  const f = await huntFixture();
  f.prey.location = { x: 24, y: -60, z: 22 };
  Object.assign(f.hunter, {
    getEntitiesFromViewDirection: () => [{ entity: f.prey }],
    attackEntity: (p: FakePlayer) => {
      p.health -= 3;
      return true;
    },
  });
  call({
    action: "behavior",
    agent_id: f.agent,
    request_id: "strike",
    entity_id: f.prey.id,
    behavior: {
      kind: "engage",
      style: "melee",
      registration: f.cfg.registration,
    },
    guard: {
      generation: controller.agentGeneration,
      agent_id: f.agent,
      tick,
      max_age_ticks: 40,
      hunt: f.guard(f.prey.id),
    },
  });
  advance(12);
  expect(f.prey.health).toBeLessThan(20);
  const hp = f.prey.health;
  f.clearHunt(f.agent);
  advance(20);
  expect(f.prey.health).toBe(hp);
  expect(
    data(call({ action: "status", agent_id: f.agent })).action
  ).toMatchObject({ state: "failed", reason: "HUNT_NOT_AUTHORIZED" });
});

test("continuous escort receipts renew one movement owner without stopping or resetting progress", async () => {
  const f = await behaviorFixture();
  escortInput(f);
  f.input.behavior!.continuous = true;
  f.ward.location.z = 30;
  const stops = spyOn(f.guard, "stopMoving");
  const moves = spyOn(f.guard, "moveRelative");
  try {
    const accepted = data(call(f.input));
    expect(accepted.action?.state).toBe("completed");
    expect(accepted.action?.evidence["outcome"]).toBe("escort_intent_accepted");
    advance(10);
    const first = f.status().navigation!;
    expect(first.state).toBe("walking");
    expect(moves).toHaveBeenCalled();
    const stopped = stops.mock.calls.length;
    f.input.request_id = "renew";
    f.input.guard!.tick = tick;
    call(f.input);
    expect(stops.mock.calls.length).toBe(stopped);
    expect(f.status().navigation!.expires_tick).toBe(tick + 80);
    expect(f.status().navigation!.stalled_ticks).toBe(first.stalled_ticks);
    const deadline = f.status().navigation!.expires_tick;
    advance(5);
    call(f.input); // An identical retry cannot extend the intent's lifetime.
    expect(f.status().navigation!.expires_tick).toBe(deadline);
    expect(
      call({ ...f.input, request_id: "other-owner" }, "other").statusCode
    ).toBe(-1);
    advance(76);
    expect(f.status().navigation!.state).toBe("expired");
    const moved = moves.mock.calls.length;
    advance(5);
    expect(moves.mock.calls.length).toBe(moved);
  } finally {
    moves.mockRestore();
    stops.mockRestore();
  }
});

for (const reason of [
  "stop",
  "cancel",
  "hit",
  "revoke",
  "expiry",
  "invalid",
] as const)
  test(`continuous escort stops for ${reason} and never resumes itself`, async () => {
    const f = await behaviorFixture();
    escortInput(f);
    f.input.behavior!.continuous = true;
    f.ward.location.z = 30;
    const moves = spyOn(f.guard, "moveRelative");
    try {
      call(f.input);
      advance(3);
      if (reason === "stop")
        call({
          action: "stop",
          agent_id: f.input.agent_id!,
          request_id: "stop-escort",
        });
      if (reason === "cancel")
        call(
          {
            action: "status",
            agent_id: f.input.agent_id!,
            action_id: f.input.request_id!,
          },
          "owner",
          "cancel"
        );
      if (reason === "invalid") f.guard.isValid = false;
      if (reason === "hit")
        hurtCallbacks.forEach((fn) =>
          fn({
            hurtEntity: f.guard,
            damage: 1,
            damageSource: { cause: "fall" },
          })
        );
      if (reason === "revoke")
        (
          await import("../behavior-pack/src/agent-protection.js")
        ).clearProtection(f.input.agent_id!, "owner");
      if (reason === "expiry") f.config.expires_at = Date.now() - 1;
      advance(1);
      expect(f.status().navigation?.state).toBe("interrupted");
      const count = moves.mock.calls.length;
      advance(10);
      expect(moves.mock.calls.length).toBe(count);
    } finally {
      moves.mockRestore();
    }
  });

test("escort cannot arrive directly below a player on another floor", async () => {
  const f = await behaviorFixture();
  escortInput(f);
  f.ward.location = { ...f.guard.location, y: f.guard.location.y + 5 };
  f.guard.lookAtLocation(f.ward.getHeadLocation());
  call(f.input);
  advance(2);
  expect(f.status().action?.evidence["outcome"]).not.toBe(
    "escort_distance_reached"
  );
  call({
    action: "stop",
    agent_id: f.input.agent_id!,
    request_id: "stop-height",
  });
  f.input.request_id = "continuous-height";
  f.input.guard!.tick = tick;
  f.input.behavior!.continuous = true;
  call(f.input);
  advance(2);
  expect(f.status().navigation?.state).not.toBe("holding");
});

test("persistent recovery requires confirmed failure or sustained extreme separation and preserves cooldown", async () => {
  const { registerProtection, recoverEscort } =
    await import("../behavior-pack/src/agent-protection.js");
  const f = await behaviorFixture();
  const agent = f.input.agent_id!;
  const config = {
    ...f.config,
    rejoin: true,
    navigation_recovery: "walk_then_teleport" as const,
  };
  registerProtection(agent, "owner", f.guard as never, config, () => true);
  const view: import("../src/agent/protocol.js").NavigationView = {
    state: "searching",
    replans: 0,
    failed_plans: 0,
    stalled_ticks: 0,
    useful_distance: 0,
    recovery_attempts: 0,
    teleports: 0,
  };
  f.ward.location.z = 28;
  const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
    {} as never
  );
  try {
    advance(180);
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(
      false
    );
    expect(view.teleports).toBe(0);
    // The recovery lookup may see hidden coordinates only to decide separation.
    f.ward.location.z = 100;
    blocked.mockRestore();
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(
      false
    );
    advance(59);
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(
      false
    );
    advance(1);
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(true);
    expect(view.last_teleport?.reason).toBe("EXTREME_SEPARATION");
    expect(
      Math.hypot(
        f.guard.location.x - f.ward.location.x,
        f.guard.location.z - f.ward.location.z
      )
    ).toBeLessThan(4);
    // A new registration cannot erase the cooldown or bypass the never policy.
    config.registration = "retry-registration";
    registerProtection(agent, "owner", f.guard as never, config, () => true);
    view.stalled_ticks = 120;
    view.recovery_attempts = 2;
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(
      false
    );
    advance(300);
    registerProtection(
      agent,
      "owner",
      f.guard as never,
      { ...config, navigation_recovery: "never" },
      () => true
    );
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(
      false
    );
    registerProtection(agent, "owner", f.guard as never, config, () => true);
    expect(recoverEscort(agent, "owner", config.registration, view)).toBe(true);
    expect(view.last_teleport?.reason).toBe("NAVIGATION_FAILED");
  } finally {
    blocked.mockRestore();
  }
});

test("navigation does not count repeated side-to-side shuffling as useful progress", async () => {
  const { GroundNavigator } =
    await import("../behavior-pack/src/agent-navigation.js");
  const p = new FakePlayer("Shuffle");
  const nav = new GroundNavigator(p as never);
  for (let i = 0; i <= 150; i++) {
    p.location.x = 24 + (i % 2 ? 0.2 : 0);
    nav.move({ x: 24, y: -60, z: 30 }, i, { distance: 3 });
  }
  expect(nav.view.stalled_ticks).toBeGreaterThanOrEqual(120);
  expect(nav.view.state).toBe("blocked");
  expect(nav.view.reason).toBe("NAVIGATION_STUCK");
});

test("an occluded stair waypoint is retained until its elevation is reached", async () => {
  const { trackProtection, escortDestination } =
    await import("../behavior-pack/src/agent-protection.js");
  const f = await behaviorFixture();
  const agent = f.input.agent_id!;
  f.ward.location = { x: 24, y: -58.5, z: 24 };
  f.guard.lookAtLocation(f.ward.getHeadLocation());
  trackProtection(agent, "owner", false);
  const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
    {} as never
  );
  try {
    f.guard.location = { x: 24, y: -59.5, z: 23.5 };
    expect(escortDestination(agent, "owner", f.config.registration)).toEqual({
      x: 24,
      y: -58.5,
      z: 24,
    });
    // A hidden player's later location is never substituted for the sighting.
    f.ward.location = { x: 24, y: -54, z: 30 };
    expect(escortDestination(agent, "owner", f.config.registration)).toEqual({
      x: 24,
      y: -58.5,
      z: 24,
    });
    f.guard.location = { x: 24, y: -58.5, z: 24 };
    expect(
      escortDestination(agent, "owner", f.config.registration)
    ).toBeUndefined();
  } finally {
    blocked.mockRestore();
  }
});

test("following a ward back through visited terrain remains useful progress", async () => {
  const { GroundNavigator } =
    await import("../behavior-pack/src/agent-navigation.js");
  const p = new FakePlayer("ReturnWalk");
  const nav = new GroundNavigator(p as never);
  for (let i = 0; i < 400; i++) {
    p.location.x = i < 200 ? 24 + i / 5 : 64 - (i - 200) / 5;
    nav.move({ ...p.location, x: p.location.x + (i < 200 ? 5 : -5) }, i, {
      distance: 3,
    });
  }
  expect(nav.view.useful_distance).toBeGreaterThan(65);
  expect(nav.view.stalled_ticks).toBeLessThan(10);
  expect(nav.view.state).not.toBe("blocked");
});

test("recovery reports an unsafe landing without teleporting and retries when safe", async () => {
  const { startEscort } = await import("../behavior-pack/src/agent-escort.js");
  const { registerProtection } =
    await import("../behavior-pack/src/agent-protection.js");
  const f = await behaviorFixture();
  const agent = f.input.agent_id!;
  registerProtection(
    agent,
    "owner",
    f.guard as never,
    {
      ...f.config,
      rejoin: true,
      navigation_recovery: "walk_then_teleport",
    },
    () => true
  );
  const escort = startEscort(f.guard as never, agent, "owner", {
    kind: "escort",
    registration: f.config.registration,
    continuous: true,
  });
  f.ward.location.z = 100;
  escort.check();
  advance(60);
  escort.renew();
  const original = dimension.getBlock;
  const hazard = spyOn(dimension, "getBlock").mockImplementation((at) => ({
    ...original(at),
    typeId: at.y < -60 ? "minecraft:magma" : "minecraft:air",
  }));
  try {
    escort.check();
    expect(escort.view.teleports).toBe(0);
    expect(escort.view.reason).toBe("REJOIN_NO_SAFE_SPOT");
    hazard.mockRestore();
    escort.check();
    expect(escort.view.teleports).toBe(1);
    expect(escort.view.reason).toBeUndefined();
  } finally {
    hazard.mockRestore();
    escort.cancel("TEST_COMPLETE");
  }
});

// Native performance regressions exercise the real pack at its API boundary.
test("observation profiles avoid omitted world queries and retain the full default", async () => {
  const { observeAgent } =
    await import("../behavior-pack/src/agent-observation.js");
  const p = new FakePlayer("Observer");
  const snapshot = {} as AgentSnapshot;
  const rays = spyOn(dimension, "getBlockFromRay");
  const blocks = spyOn(dimension, "getBlock");
  const entities = spyOn(dimension, "getEntities");
  const components = spyOn(p, "getComponent");
  try {
    const escort = observeAgent(p as never, snapshot, "escort");
    expect(rays).not.toHaveBeenCalled();
    expect(blocks).not.toHaveBeenCalled();
    expect(entities).not.toHaveBeenCalled();
    expect(
      components.mock.calls.some(([name]) => name === "minecraft:inventory")
    ).toBe(false);
    expect(escort.sampling.omitted).toEqual([
      "blocks",
      "visible",
      "inventory",
      "movement",
    ]);
    expect(escort.movement.forward).toBe(false);
    const combat = observeAgent(p as never, snapshot, "combat");
    expect(rays).not.toHaveBeenCalled();
    expect(blocks.mock.calls.length).toBe(48);
    expect(entities).toHaveBeenCalledTimes(1);
    expect(combat.sampling.omitted).toEqual(["blocks"]);
    const full = observeAgent(p as never, snapshot);
    expect(rays).toHaveBeenCalledTimes(45);
    expect(full.sampling.rays).toBe(45);
    expect(full.sampling.omitted).toEqual([]);
  } finally {
    rays.mockRestore();
    blocks.mockRestore();
    entities.mockRestore();
    components.mockRestore();
  }
});

test("grounded first-person walking samples only short forward rays from the eyes and never changes the crosshair", async () => {
  const { observeAgent } =
    await import("../behavior-pack/src/agent-observation.js");
  const p = Object.assign(new FakePlayer("Observer"), {
    isOnGround: true,
    getEntitiesFromViewDirection: () => [],
  });
  const observe = () =>
    observeAgent(p as never, {} as AgentSnapshot, "full", true);
  const rays = spyOn(dimension, "getBlockFromRay");
  const blocks = spyOn(dimension, "getBlock");
  try {
    const view = observe();
    expect(view.sampling.rays).toBe(54);
    expect(view.crosshair).toBeUndefined();
    expect(blocks).not.toHaveBeenCalled();
    expect(rays).toHaveBeenCalledTimes(54);
    for (const [eye, direction] of rays.mock.calls.slice(45) as unknown as [
      unknown,
      { x: number; y: number; z: number },
    ][]) {
      expect(eye).toEqual(p.getHeadLocation());
      expect(direction.y).toBeLessThan(0);
      expect(direction.z).toBeGreaterThan(0);
      expect(Math.abs(direction.x / direction.z)).toBeLessThan(0.3);
    }
    // A higher ray budget for diagonal voxel crossings cannot extend
    // the periphery beyond the next few blocks or replace the center ray.
    let z = 21;
    rays.mockImplementation((...args: unknown[]) => {
      if ((args[2] as { maxDistance: number }).maxDistance !== 8) return;
      return {
        block: {
          ...dimension.getBlock({ x: 24, y: -61, z }),
          location: { x: 24, y: -61, z },
        },
        face: "Up",
        faceLocation: { x: 0.1, y: 0, z: 0.1 },
      } as never;
    });
    const near = observe();
    expect(near.blocks).toHaveLength(1);
    expect(near.blocks[0]?.support).toEqual({ height: 1, solid: true });
    expect(near.crosshair).toBeUndefined();
    z = 25;
    expect(observe().blocks).toHaveLength(0);
    p.rotation.x = -30;
    expect(observe().sampling.rays).toBe(45);
    p.rotation.x = 35;
    expect(observe().sampling.rays).toBe(45);
    p.rotation.x = 0;
    p.isOnGround = false;
    expect(observe().sampling.rays).toBe(45);
  } finally {
    blocks.mockRestore();
    rays.mockRestore();
  }
});

test("a first-person sighting prefers the visible head and falls back to the body when the head leaves the view", async () => {
  const { observeAgent } =
    await import("../behavior-pack/src/agent-observation.js");
  const p = Object.assign(new FakePlayer("Observer"), {
    getEntitiesFromViewDirection: () => [],
  });
  const other = Object.assign(new FakePlayer("Kai"), {
    getEffect: () => undefined,
    location: { x: 24, y: -60, z: 24 },
    getAABB: () => ({
      center: { x: 24, y: -59.1, z: 24 },
      extent: { x: 0.3, y: 0.9, z: 0.3 },
    }),
  });
  const nearby = spyOn(dimension, "getEntities").mockReturnValue([
    other,
  ] as never);
  const observe = () =>
    observeAgent(p as never, {} as AgentSnapshot, "full", true);
  try {
    p.rotation.x = 15;
    expect(observe().visible[0]?.pitch).toBeCloseTo(-15);
    p.rotation.x = 30;
    expect(observe().visible[0]?.pitch).toBeCloseTo(-20.07, 1);
    const blocked = spyOn(dimension, "getBlockFromRay").mockReturnValue(
      {} as never
    );
    try {
      expect(
        observeAgent(p as never, {} as AgentSnapshot, "combat", true).visible
      ).toHaveLength(0);
    } finally {
      blocked.mockRestore();
    }
  } finally {
    nearby.mockRestore();
  }
});

test("threat estimation rejects irrelevant candidates before visibility rays", async () => {
  const { estimateThreats } =
    await import("../behavior-pack/src/agent-perception.js");
  const observer = new FakePlayer("Observer");
  const candidates = Array.from({ length: 48 }, (_, i) => {
    const candidate = new FakePlayer(`Bystander-${i}`);
    candidate.location.z = 24;
    return candidate;
  });
  const nearby = spyOn(dimension, "getEntities").mockReturnValue(
    candidates as never
  );
  const rays = spyOn(dimension, "getBlockFromRay");
  try {
    expect(
      estimateThreats(
        observer as never,
        [{ entity: observer as never, role: "guardian" }],
        [],
        new Set(),
        tick
      )
    ).toEqual([]);
    expect(rays).not.toHaveBeenCalled();
    estimateThreats(
      observer as never,
      [{ entity: observer as never, role: "guardian" }],
      [candidates[0]!.id],
      new Set(),
      tick
    );
    expect(rays.mock.calls.length).toBeGreaterThan(0);
  } finally {
    nearby.mockRestore();
    rays.mockRestore();
  }
});

test("perception frame reuses stable sightings but invalidates changed poses and fresh authorization", async () => {
  const { witnessed, withPerceptionFrame } =
    await import("../behavior-pack/src/agent-perception.js");
  const observer = new FakePlayer("Observer"),
    target = new FakePlayer("Target");
  target.location.z = 24;
  const rays = spyOn(dimension, "getBlockFromRay");
  try {
    withPerceptionFrame(() => {
      expect(witnessed(observer as never, target as never)).toBe(true);
      expect(witnessed(observer as never, target as never)).toBe(true);
      expect(rays).toHaveBeenCalledTimes(1);
      target.location.z++;
      expect(witnessed(observer as never, target as never)).toBe(true);
      expect(rays).toHaveBeenCalledTimes(2);
      observer.rotation.y = 180;
      expect(witnessed(observer as never, target as never)).toBe(false);
      observer.rotation.y = 0;
      expect(witnessed(observer as never, target as never)).toBe(true);
      rays.mockReturnValue({} as never);
      expect(witnessed(observer as never, target as never, true)).toBe(false);
      expect(witnessed(observer as never, target as never)).toBe(false);
    });
    rays.mockReturnValue(undefined);
    expect(witnessed(observer as never, target as never)).toBe(true);
    expect(() =>
      withPerceptionFrame(() => {
        throw new Error("frame abort");
      })
    ).toThrow("frame abort");
    rays.mockReturnValue({} as never);
    expect(witnessed(observer as never, target as never)).toBe(false);
  } finally {
    rays.mockRestore();
  }
});

test("hunt name lookup is shared only within a synchronous frame", async () => {
  const { playersNamed, withPerceptionFrame } =
    await import("../behavior-pack/src/agent-perception.js");
  const quarry = new FakePlayer("Quarry");
  players.push(quarry);
  const reads = spyOn(fakeWorld, "getAllPlayers");
  try {
    withPerceptionFrame(() => {
      for (let i = 0; i < 16; i++)
        expect(playersNamed("Quarry")[0]?.id).toBe(quarry.id);
      expect(reads).toHaveBeenCalledTimes(1);
      quarry.isValid = false;
      expect(playersNamed("Quarry")).toEqual([]);
    });
    const rejoined = new FakePlayer("Quarry");
    players.push(rejoined);
    expect(playersNamed("Quarry")[0]?.id).toBe(rejoined.id);
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    reads.mockRestore();
  }
});

test("many blocked navigators bound aggregate replans and serve all callers", async () => {
  const { GroundNavigator } =
    await import("../behavior-pack/src/agent-navigation.js");
  const navigators = Array.from(
    { length: 16 },
    (_, i) => new GroundNavigator(new FakePlayer(`Nav-${i}`) as never)
  );
  const goal = { x: 24, y: -58, z: 40 }; // Height change requires native planning.
  for (let now = 1000; now < 1008; now++) {
    const before = navigators.reduce((n, nav) => n + nav.view.replans, 0);
    for (const nav of navigators) nav.move(goal, now, { distance: 1 });
    const after = navigators.reduce((n, nav) => n + nav.view.replans, 0);
    expect(after - before).toBeLessThanOrEqual(6);
  }
  expect(navigators.every((nav) => nav.view.replans > 0)).toBe(true);
  for (const nav of navigators) nav.stop();
});

test("defense authorization rejects new occlusion after cached same-frame sight", async () => {
  const f = await behaviorFixture();
  const { witnessed, withPerceptionFrame } =
    await import("../behavior-pack/src/agent-perception.js");
  const { checkDefense } =
    await import("../behavior-pack/src/agent-protection.js");
  const rays = spyOn(dimension, "getBlockFromRay");
  try {
    withPerceptionFrame(() => {
      expect(witnessed(f.guard as never, f.enemy as never)).toBe(true);
      checkDefense(
        f.input.agent_id!,
        "owner",
        f.input.guard!.defense,
        f.enemy.id
      );
      rays.mockReturnValue({} as never);
      expect(() =>
        checkDefense(
          f.input.agent_id!,
          "owner",
          f.input.guard!.defense,
          f.enemy.id
        )
      ).toThrow("DEFENSE_ATTACKER_NOT_VISIBLE");
    });
  } finally {
    rays.mockRestore();
  }
});

test("hunt authorization rejects new occlusion after cached same-frame sight", async () => {
  const f = await huntFixture();
  const { witnessed, withPerceptionFrame } =
    await import("../behavior-pack/src/agent-perception.js");
  const rays = spyOn(dimension, "getBlockFromRay");
  try {
    withPerceptionFrame(() => {
      expect(witnessed(f.hunter as never, f.prey as never)).toBe(true);
      expect(f.check(f.prey)).toBe("ok");
      rays.mockReturnValue({} as never);
      expect(f.check(f.prey)).toBe("HUNT_TARGET_NOT_VISIBLE");
    });
  } finally {
    rays.mockRestore();
  }
});

test("ordinary protect melee shield gap reconsideration is automatic", async () => {
  const f = await behaviorFixture();
  giveShield(f.guard);
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  call(f.input);
  advance(3);
  expect(f.guard.isSneaking).toBe(true);
  const before = f.enemy.health;
  f.enemy.location.z += 2;
  advance(1);
  const action = f.status().action!;
  expect(action.state).toBe("completed");
  {
    expect(action.evidence["outcome"]).toBe("shield_gap_reconsider");
    expect(action.evidence["shield_gap"]).toMatchObject({
      source_id: f.enemy.id,
    });
    expect(Number(action.evidence["completed_tick"])).toBeGreaterThan(
      Number(action.evidence["started_tick"])
    );
    expect(f.enemy.health).toBe(before);
  }
});

test("melee follow-up never attributes a gap without an equipped raised shield", async () => {
  const f = await behaviorFixture();
  f.enemy.lookAtLocation(f.guard.getHeadLocation());
  call(f.input);
  advance(3);
  f.enemy.location.z += 2;
  advance(1);
  expect(f.status().action?.state).toBe("running");
  expect(f.status().action?.evidence["shield_gap"]).toBeUndefined();
});

test("player binding survives a rename and rejects retargeting, automation and non-survival control inside the pack", () => {
  const id = data(
    call({ action: "create", name: "Pip", request_id: "a" })
  ).agent_id!;
  const other = data(
    call({ action: "create", name: "Other", request_id: "b" })
  ).agent_id!;
  call({ action: "rename", agent_id: id, name: "NewName", request_id: "c" });
  call({ action: "status", agent_id: id }, "owner", "release");
  const access = {
    role: "agent" as const,
    playerId: id,
    principal: "player:" + id,
  };
  const send = (input: AgentInput, op: AgentTask["op"] = "command") =>
    call({ agent_id: id, ...input }, "client", op, access);
  expect(data(send({ action: "status" })).name).toBe("NewName");
  for (const input of [
    { action: "status", agent_id: other },
    { action: "list" },
    { action: "create", name: "Extra" },
    { action: "remove" },
    { action: "join" },
    { action: "rename", name: "Another" },
    { action: "navigate", position: { x: 12, y: 40, z: 22 } },
    { action: "mine", position: { x: 1, y: 0, z: 0 } },
    { action: "turn", entity_id: "1" },
    { action: "attack", entity_id: "1" },
    { action: "attack", position: { x: 1, y: 0, z: 1 } },
    { action: "shoot", entity_id: "1" },
    { action: "block", duration_ms: 100000 },
    {
      action: "batch",
      steps: [{ action: "jump" }, { action: "shoot", agent_id: other }],
    },
    {
      action: "batch",
      steps: [{ action: "jump" }, { action: "place", agent_id: other }],
    },
    {
      action: "batch",
      steps: [{ action: "batch", steps: [{ action: "mine" }] }],
    },
    { action: "craft", recipe: "diamond" },
    { action: "chat", message: "/command" },
  ] as AgentInput[]) {
    expect(send(input).statusMessage).toBe("PLAYER_ACTION_FORBIDDEN");
  }
  for (const op of ["hunt", "protect", "delegate"] as const)
    expect(send({ action: "status" }, op).statusCode).toBe(-1);
  expect(
    call({ action: "status", agent_id: id }, "client", "command", access, true)
      .statusCode
  ).toBe(-1);
  expect(
    send({ action: "turn", yaw: 20, pitch: 15, request_id: "look" }).statusCode
  ).toBe(0);
  advance(4);
  expect(
    send({
      action: "batch",
      request_id: "again",
      steps: [
        { action: "turn", yaw: 10, pitch: 5 },
        { action: "turn", yaw: 5, pitch: 10 },
      ],
    }).statusCode
  ).toBe(0);
  advance(12);
  expect(players[0]!.rotation.y).toBeCloseTo(35);
  expect(players[0]!.rotation.x).toBeCloseTo(30);
  players[0]!.gameMode = "creative";
  expect(send({ action: "status" }, "observe").statusMessage).toBe(
    "PLAYER_MODE_UNAVAILABLE"
  );
  expect(send({ action: "jump", request_id: "jump" }).statusMessage).toBe(
    "PLAYER_MODE_UNAVAILABLE"
  );
});

test("sight rays budget oblique crossings and ignore a surface beyond the target", async () => {
  const { pointInSight } =
    await import("../behavior-pack/src/entity-visual.js");
  let range = 0;
  let x = 2;
  const dim = {
    getBlockFromRay(
      _p: unknown,
      _d: unknown,
      options: { maxDistance: number }
    ) {
      range = options.maxDistance;
      return {
        block: { location: { x, y: 0, z: x } },
        faceLocation: { x: 0, y: 0.5, z: 0 },
      };
    },
  } as unknown as Parameters<typeof pointInSight>[0];
  const eye = { x: 0, y: 0.5, z: 0 };
  const target = { x: 3, y: 0.5, z: 3 };
  expect(pointInSight(dim, eye, target)).toBe(false);
  expect(range).toBeGreaterThanOrEqual(6);
  x = 4;
  expect(pointInSight(dim, eye, target)).toBe(true);
});

function playerControls(id: string) {
  call({ action: "status", agent_id: id }, "owner", "release");
  const access = {
    role: "agent" as const,
    playerId: id,
    principal: "player:" + id,
  };
  let n = 0;
  return (input: AgentInput, op: AgentTask["op"] = "command") =>
    call(
      {
        agent_id: id,
        ...(input.action === "status" ? {} : { request_id: "manual-" + ++n }),
        ...input,
      },
      "client",
      op,
      access
    );
}

test("completed motion receipts optionally sample the live bound player, even on replay", () => {
  const id = data(
    call({ action: "create", name: "Pip", request_id: "create" })
  ).agent_id!;
  const send = playerControls(id);
  const p = players[0]!;
  Object.assign(p, { getEntitiesFromViewDirection: () => [] });
  const access = {
    role: "agent" as const,
    playerId: id,
    principal: "player:" + id,
  };
  const motion = (input: AgentInput) =>
    call(
      { agent_id: id, ...input },
      "client",
      "command",
      access,
      false,
      undefined,
      "full"
    );
  const turn: AgentInput = {
    action: "turn",
    yaw: 30,
    pitch: 15,
    request_id: "check",
  };
  const status: AgentInput = { action: "status", action_id: "check" };
  const pending = motion(turn);
  expect(data(pending).action?.state).toBe("running");
  expect(pending.data).not.toHaveProperty("observation");
  advance(5);
  expect(send(status).data).not.toHaveProperty("observation");
  expect(motion({ action: "status" }).data).not.toHaveProperty("observation");
  expect(motion(status).data).toMatchObject({
    action: { state: "completed" },
    observation: { self: { agent_id: id }, senses: [], sampling: { rays: 45 } },
  });
  const walk = send({
    action: "move",
    forward: 1,
    strafe: 0,
    gait: "walk",
    duration_ms: 500,
    request_id: "walk",
  });
  expect(data(walk).action?.state).toBe("running");
  p.health = 12;
  expect(motion(turn).data).toMatchObject({
    action: { action_id: "check", state: "completed" },
    observation: {
      self: { health: 12, action: { action_id: "walk", state: "running" } },
    },
  });
  expect(p.rotation.y).toBeCloseTo(30);
  const rays = spyOn(dimension, "getBlockFromRay").mockImplementation(() => {
    throw new Error("no sample");
  });
  try {
    const result = motion(status);
    expect(result.statusCode).toBe(0);
    expect(data(result).action?.state).toBe("completed");
    expect(result.data).not.toHaveProperty("observation");
  } finally {
    rays.mockRestore();
  }
});

test("completed wait receipts sample the current inbox with or without a view", () => {
  const id = data(
    call({ action: "create", name: "Pip", request_id: "create" })
  ).agent_id!;
  const send = playerControls(id);
  const p = players[0]!;
  Object.assign(p, { getEntitiesFromViewDirection: () => [] });
  const access = {
    role: "agent" as const,
    playerId: id,
    principal: "player:" + id,
  };
  const status: AgentInput = { action: "status", action_id: "listen" };
  const full = () =>
    call(
      { ...status, agent_id: id },
      "client",
      "command",
      access,
      false,
      undefined,
      "full"
    );
  send({ action: "wait", duration_ms: 1000, after: 0, request_id: "listen" });
  expect(full().data).not.toHaveProperty("observation");
  expect(send(status).data).not.toHaveProperty("wait_events");
  for (const hurt of hurtCallbacks)
    hurt({ hurtEntity: p, damage: 2, damageSource: { cause: "entityAttack" } });
  advance(2);
  const event = { id: 1, kind: "damage", cause: "entityAttack", amount: 2 };
  const receipt = send(status).data;
  expect(receipt).toMatchObject({
    action: { state: "completed", evidence: { wake: "event", after: 0 } },
    wait_events: [event],
  });
  expect(receipt).not.toHaveProperty("observation");
  expect(full().data).toMatchObject({
    observation: { senses: [event], sampling: { rays: 45 } },
  });
  const rays = spyOn(dimension, "getBlockFromRay").mockImplementation(() => {
    throw new Error("no view");
  });
  try {
    const missed = full();
    expect(missed.statusCode).toBe(0);
    expect(missed.data).toMatchObject({ wait_events: [event] });
    expect(missed.data).not.toHaveProperty("observation");
  } finally {
    rays.mockRestore();
  }
});

test("player attack resolves the current visible crosshair and never automatically turns", () => {
  const id = data(
    call({ action: "create", name: "Pip", request_id: "create" })
  ).agent_id!;
  const send = playerControls(id);
  const p = players[0]!;
  const e = new FakePlayer("Other");
  let hidden = true,
    range = 2;
  const hits: string[] = [];
  Object.assign(e, { getEffect: () => (hidden ? {} : undefined) });
  Object.assign(p, {
    getEntitiesFromViewDirection: () => [{ entity: e, distance: range }],
    attackEntity: (target: FakePlayer) => {
      hits.push(target.id);
      return true;
    },
  });
  expect(send({ action: "attack" }).statusMessage).toBe("NO_TARGET");
  hidden = false;
  range = 3.1;
  expect(send({ action: "attack" }).statusMessage).toBe("NO_TARGET");
  range = 2;
  const wall = spyOn(dimension, "getBlockFromRay").mockReturnValue({} as never);
  try {
    expect(send({ action: "attack" }).statusMessage).toBe("NO_TARGET");
  } finally {
    wall.mockRestore();
  }
  expect(hits).toEqual([]);
  expect(send({ action: "attack", request_id: "once" }).statusCode).toBe(0);
  expect(send({ action: "attack", request_id: "once" }).statusCode).toBe(0);
  const guarded = { action: "attack", if_mob: "husk" } as const;
  for (const type of [
    "minecraft:player",
    "minecraft:cow",
    "minecraft:zombie",
    "custom:husk",
  ]) {
    e.typeId = type;
    expect(send(guarded).statusMessage).toBe("NO_TARGET");
  }
  expect(hits).toEqual([e.id]);
  e.typeId = "minecraft:husk";
  expect(send(guarded).statusCode).toBe(0);
  expect(hits).toEqual([e.id, e.id]);
  expect(p.getRotation()).toEqual({ x: 0, y: 0 });
});

test("player block requires a shield and releases sneak on stop and normal completion", () => {
  const id = data(
    call({ action: "create", name: "Pip", request_id: "create" })
  ).agent_id!;
  const send = playerControls(id);
  const p = players[0]!;
  const hold: AgentInput = { action: "block", duration_ms: 300 };
  expect(send(hold).statusMessage).toBe("SHIELD_REQUIRED");
  giveShield(p);
  expect(send(hold).statusCode).toBe(0);
  advance(2);
  expect(p.isSneaking).toBe(true);
  send({ action: "stop" });
  expect(p.isSneaking).toBe(false);
  send(hold);
  advance(6);
  expect(p.isSneaking).toBe(false);
  expect(data(send({ action: "status" })).action?.state).toBe("completed");
});

test("player damage wakes wait and discloses only personal harm", () => {
  const id = data(
    call({ action: "create", name: "Pip", request_id: "create" })
  ).agent_id!;
  const send = playerControls(id);
  const p = players[0]!;
  const hidden = new FakePlayer("Hidden");
  send({ action: "wait", duration_ms: 3000 });
  const hurt = (victim: FakePlayer) =>
    hurtCallbacks.forEach((fn) =>
      fn({
        hurtEntity: victim,
        damage: 2,
        damageSource: { damagingEntity: hidden, cause: "entityAttack" },
      })
    );
  hurt(hidden);
  advance(1);
  expect(data(send({ action: "status" })).action?.state).toBe("running");
  hurt(p);
  advance(1);
  expect(data(send({ action: "status" })).action?.evidence["wake"]).toBe(
    "event"
  );
  Object.assign(p, { getEntitiesFromViewDirection: () => [] });
  expect(send({ action: "status" }, "observe").data).toMatchObject({
    senses: [{ id: 1, kind: "damage", amount: 2, cause: "entityAttack" }],
  });
  expect(
    JSON.stringify(send({ action: "status" }, "observe").data)
  ).not.toContain(hidden.id);
  // Only Pip moves. The hint follows that displacement and current facing,
  // independent of the hidden source, and never persists in the inbox.
  const damage = () =>
    (send({ action: "status" }, "observe").data as { senses: unknown[] })
      .senses[0];
  const event = { id: 1, kind: "damage", amount: 2, cause: "entityAttack" };
  expect(damage()).toEqual(event);
  p.location.x += 0.5;
  expect(damage()).toEqual({ ...event, push_yaw: -90 });
  p.rotation.y = -45;
  expect(damage()).toEqual({ ...event, push_yaw: -45 });
  hidden.location.z += 8;
  expect(damage()).toEqual({ ...event, push_yaw: -45 });
  advance(9);
  expect(damage()).toEqual(event);
});

test("player shots preserve the current view, discard interrupted charges and deduplicate releases", async () => {
  const { guard, items, input } = await behaviorFixture("bow");
  const send = playerControls(input.agent_id!);
  const slot = 2;
  const bow = items.get(10)!;
  items.delete(10);
  items.set(slot, bow);
  guard.selectedSlotIndex = slot;
  let using = false,
    shots = 0;
  Object.assign(guard, {
    lookAtEntity: () => {
      throw new Error("unexpected target");
    },
    getEntitiesFromViewDirection: () => {
      throw new Error("unexpected target");
    },
    useItemInSlot: () => {
      using = true;
      return true;
    },
    stopUsingItem: () => {
      if (using && guard.selectedSlotIndex === slot) shots++;
      using = false;
    },
  });
  send({ action: "shoot" });
  advance(10);
  expect(using).toBe(true);
  send({ action: "stop" });
  expect(using).toBe(false);
  expect(shots).toBe(0);
  expect(guard.selectedSlotIndex).toBe(slot);
  send({ action: "shoot" });
  advance(8);
  items.delete(slot);
  advance(1);
  expect(data(send({ action: "status" })).action?.reason).toBe(
    "INVENTORY_CHANGED"
  );
  expect(shots).toBe(0);
  items.set(slot, bow);
  const shot: AgentInput = { action: "shoot", request_id: "once" };
  send(shot);
  advance(25);
  expect(data(send(shot)).action?.state).toBe("completed");
  expect(shots).toBe(1);
});
