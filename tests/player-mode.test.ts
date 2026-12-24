import { expect, test } from "bun:test";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { playerTools, playerView } from "../src/tools/core/player-mode.js";
import { AgentService } from "../src/agent/service.js";
import { playerPolicyError } from "../src/agent/protocol.js";
import type {
  AgentInput,
  AgentObservation,
  AgentTask,
} from "../src/agent/protocol.js";
const id = "agent_test_pip";
const context: AgentContext = {
  initialized: true,
  closed: false,
  controllerKey: "controller",
  agentId: "ignored",
  access: { role: "agent", principal: "player:" + id, playerId: id },
};
const point = { x: 1000, y: 1001, z: 1002 };
const self = {
  agent_id: id,
  name: "Pip",
  health: 18,
  lifecycle: "alive",
  position: point,
  action: {
    state: "completed",
    elapsed_ticks: 2,
    evidence: { final_position: point, hidden: "private" },
  },
};
const block = {
  position: { ...point, z: 1005 },
  face: "North",
  block: "minecraft:dirt",
  distance: 3,
  states: { private: true },
};
const observation = {
  camera: { eye: point, yaw: 0, pitch: 0 },
  self,
  blocks: [block],
  crosshair: { ...block, ...block.position },
  hunger: 12,
  movement: { backward: true },
  hunt: { private: true },
  protection: { private: true },
  visible: [
    {
      type: "minecraft:pig",
      entity_id: "private",
      health: 7,
      position: point,
      distance: 1.254,
      bearing: 20.132,
    },
  ],
  inventory: {
    selected_slot: 1,
    slots: [
      { type: "minecraft:stone", slot: 1, count: 4, fingerprint: "private" },
    ],
  },
  render: { view: { eye: point } },
  senses: [{ kind: "block_place", id: 8, direction: "back" }],
} as unknown as AgentObservation;

test("only personal state and relative sightings survive projection, even on failures", async () => {
  const calls: AgentInput[] = [];
  const catalog = playerTools({
    async execute(input) {
      calls.push(input);
      if (input.action === "mine")
        return {
          success: false,
          message: "OCCLUDED: private world coordinates",
          data: self,
        };
      return { success: true, data: self };
    },
    async observe(selector) {
      expect(selector).toEqual({ agent_id: id });
      return { success: true, message: "private", data: observation };
    },
    async selfState() {
      throw new Error("no camera");
    },
    async visibleEntities() {
      throw new Error("no camera");
    },
  });
  const invoke = (name: string, args: Record<string, unknown> = {}) =>
    catalog.find((t) => t.name === name)!.execute(args);
  expect((await invoke("observe")).success).toBe(false);
  await agentContext.run(context, async () => {
    const seen = await invoke("observe", { image: false });
    expect(seen.data).toMatchObject({
      name: "Pip",
      health: 18,
      hunger: 12,
      cursor: 8,
      crosshair: { block: "minecraft:dirt", distance: 3, in_range: true },
      visible: [{ type: "minecraft:pig", distance: 1.3, yaw: 20.1 }],
    });
    const inventory = await invoke("inventory");
    expect(seen.data).toMatchObject({ inventory: inventory.data });
    expect(inventory.data).toEqual({
      selected_slot: 1,
      slots: [{ type: "minecraft:stone", slot: 1, count: 4 }],
    });
    const action = await invoke("act", {
      steps: [{ action: "look", yaw: 30 }, { action: "mine" }],
    });
    expect(calls[0]).toMatchObject({
      action: "batch",
      agent_id: id,
      steps: [{ action: "turn", yaw: 30, pitch: 0 }, { action: "mine" }],
    });
    expect((await invoke("attack", { if_mob: "player" })).success).toBe(false);
    expect(
      (await invoke("attack", { if_mob: "husk", entity_id: "foreign" })).success
    ).toBe(false);
    expect((await invoke("attack", { if_mob: "husk" })).success).toBe(true);
    expect(calls[1]).toMatchObject({
      action: "attack",
      if_mob: "husk",
      agent_id: id,
    });
    const err = await invoke("mine");
    expect(err).toEqual({ success: false, message: "OCCLUDED" });
    for (const r of [seen, inventory, action, err, await invoke("status")]) {
      expect(JSON.stringify(r)).not.toMatch(
        /private|100[0125]|agent_test|position|fingerprint|evidence|camera|movement|entity_id|hunt|protection|render/
      );
    }
  });
});
test("the service blocks foreign selectors and privileged operations before dispatch and tracks failed first controls for release", async () => {
  const sent: AgentTask[] = [];
  const agents = new AgentService(
    {
      isConnected: true,
      agentGeneration: "generation",
      async enqueueTask(task) {
        sent.push(task as AgentTask);
        return {
          id: "1",
          statusCode: -1,
          statusMessage: "NO_TARGET",
          data: self,
        };
      },
    },
    { MCP_AGENT_MODE: "manual" }
  );
  agents.opened(context);
  await agentContext.run(context, async () => {
    expect(
      (await agents.observe({ agent_id: "agent_other_user" })).success
    ).toBe(false);
    expect(
      (
        await agents.execute({
          agent_id: id,
          action: "rename",
          name: "Different",
        })
      ).success
    ).toBe(false);
    expect(() => agents.jobActor({ agent_id: id })).toThrow(
      "PLAYER_ACTION_FORBIDDEN"
    );
    expect(sent).toHaveLength(0);
    await agents.execute({ agent_id: id, action: "mine" });
  });
  await agents.closed(context);
  expect(sent.map((t) => [t.op, t.identity])).toEqual([
    ["command", id],
    ["release", id],
  ]);
});

test("visible floor uses only sampled level top faces across the facing direction", () => {
  const frame: AgentObservation = {
    ...observation,
    on_ground: true,
    self: { ...observation.self, position: { x: 0.5, y: 1, z: 0.5 } },
    camera: {
      ...observation.camera,
      eye: { x: 0.5, y: 2.62, z: 0.5 },
      yaw: 90,
      pitch: 45,
    },
    blocks: [1, 2, 3].map((i) => ({
      ...block,
      face: "Up",
      support: { height: 1, solid: true },
      position: { x: -i, y: 0, z: 0 },
    })),
  };
  const floor = () => playerView(frame).visible_floor_ahead;
  expect(floor()).toEqual(["minecraft:dirt"]);
  const middle = frame.blocks[1]!;
  middle.support = { height: 0.5, solid: false };
  expect(floor()).toBeUndefined();
  expect(playerView(frame).blocks[1]?.step_height).toBe(-0.5);
  expect(playerView(frame).blocks[1]).not.toHaveProperty("support");
  middle.support = { height: 1, solid: false };
  expect(playerView(frame).blocks[1]?.step_height).toBe(0);
  expect(floor()).toBeUndefined();
  delete middle.support;
  expect(playerView(frame).blocks[1]?.step_height).toBeUndefined();
  expect(floor()).toBeUndefined();
  middle.support = { height: 1, solid: true };
  middle.block = "minecraft:magma";
  expect(floor()).toEqual(["minecraft:dirt", "minecraft:magma"]);
  middle.face = "North";
  expect(floor()).toBeUndefined();
  middle.face = "Up";
  middle.position.y--;
  expect(floor()).toBeUndefined();
  middle.position.y++;
  frame.on_ground = false;
  expect(floor()).toBeUndefined();
  frame.on_ground = true;
  frame.camera.yaw = 0;
  expect(floor()).toBeUndefined();
  frame.camera.yaw = 90;
  frame.blocks.splice(1, 1);
  expect(floor()).toBeUndefined();
});

test("motion sensing follows only the exact receipt and projects the bound player's view", async () => {
  const sent: AgentTask[] = [];
  const session = { ...context };
  const generation = "world";
  let sample = {
    ...observation,
    generation,
    self: { ...observation.self, generation },
  };
  const agents = new AgentService(
    {
      isConnected: true,
      agentGeneration: generation,
      supportsAgentEvents: true,
      async waitForAgentEvent() {},
      async enqueueTask(raw) {
        const task = raw as AgentTask;
        sent.push(task);
        const pending = task.input.action === "turn";
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "state",
          data: {
            ...self,
            generation,
            action: {
              ...self.action,
              action_id: "player-once",
              state: pending ? "running" : "completed",
            },
            observation: sample,
          },
        };
      },
    },
    { MCP_AGENT_MODE: "manual" }
  );
  agents.opened(session);
  try {
    await agentContext.run(session, async () => {
      const tools = playerTools(agents);
      const invoke = (name: string, fields: Record<string, unknown>) =>
        tools.find((t) => t.name === name)!.execute(fields);
      const result = await invoke("look", {
        yaw: 30,
        request_id: "once",
        observe_after: true,
      });
      expect(sent.map((t) => t.input.action)).toEqual(["turn", "status"]);
      expect(sent.map((t) => t.observation_profile)).toEqual(["full", "full"]);
      expect(sent[0]!.input).not.toHaveProperty("observe_after");
      expect(sent[1]!.input).toEqual({
        agent_id: id,
        action: "status",
        action_id: "player-once",
      });
      expect(result.data).toMatchObject({
        action: { state: "completed" },
        observation: playerView(sample),
      });
      expect(JSON.stringify(result)).not.toMatch(
        /private|100[0125]|agent_test|position|fingerprint|evidence|camera|entity_id/
      );
      expect((await invoke("move", { forward: 1 })).data).not.toHaveProperty(
        "observation"
      );
      expect(sent[sent.length - 1]?.observation_profile).toBeUndefined();
      expect((await invoke("attack", { observe_after: true })).success).toBe(
        false
      );
      for (const invalid of [
        { ...sample, generation: "old" },
        { ...sample, self: { ...sample.self, agent_id: "other" } },
        { ...sample, blocks: null } as unknown as typeof sample,
      ]) {
        sample = invalid;
        const receipt = await invoke("move", {
          forward: 1,
          observe_after: true,
        });
        expect(receipt.data).toMatchObject({ action: { state: "completed" } });
        expect(receipt.data).not.toHaveProperty("observation");
      }
    });
  } finally {
    await agents.closed(session);
  }
});

test("wait projects the inbox delta and optional view from the same receipt without another read", async () => {
  const sent: AgentTask[] = [];
  const session = { ...context };
  const generation = "world";
  const events: NonNullable<AgentObservation["senses"]> = [
    { kind: "chat", id: 8, from: "Sam", message: "Hi" },
    { kind: "damage", id: 9, amount: 1, cause: "entityAttack" },
  ];
  const sample = {
    ...observation,
    generation,
    self: { ...observation.self, generation },
    senses: events,
  };
  const agents = new AgentService(
    {
      isConnected: true,
      agentGeneration: generation,
      supportsAgentEvents: true,
      async waitForAgentEvent() {
        await Bun.sleep(10);
      },
      async enqueueTask(raw) {
        const task = raw as AgentTask;
        sent.push(task);
        const pending = task.input.action === "wait";
        const action = {
          ...self.action,
          action_id: "player-listen",
          state: pending ? "running" : "completed",
          evidence: { wake: "event", after: 8 },
        };
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "state",
          data: {
            ...self,
            generation,
            action,
            ...(pending
              ? {}
              : task.observation_profile === "full"
                ? { observation: sample }
                : { wait_events: events }),
          },
        };
      },
    },
    { MCP_AGENT_MODE: "manual" }
  );
  agents.opened(session);
  try {
    await agentContext.run(session, async () => {
      const wait = playerTools(agents).find((t) => t.name === "wait")!;
      for (const full of [false, true]) {
        sent.length = 0;
        const result = await wait.execute({
          request_id: "listen",
          duration_ms: 1000,
          observe_after: full,
        });
        expect(sent.map((t) => t.input.action)).toEqual(["wait", "status"]);
        expect(sent.map((t) => t.observation_profile)).toEqual(
          full ? ["full", "full"] : [undefined, undefined]
        );
        expect(sent[0]!.input).not.toHaveProperty("observe_after");
        expect(sent[1]!.input.action_id).toBe("player-listen");
        expect(result.data).toMatchObject({
          action: { state: "completed", wake: "event" },
          events: [events[1]],
          cursor: 9,
        });
        expect(JSON.stringify(result)).not.toMatch(
          /private|agent_test|position|evidence|camera|entity_id|generation|wait_events/
        );
        if (full) {
          expect(result.data).toMatchObject({
            observation: { events, cursor: 9, inventory: { selected_slot: 1 } },
          });
          expect(
            (result.data as { observation_after_ms: number })
              .observation_after_ms
          ).toBeGreaterThan(0);
        } else {
          expect(result.data).not.toHaveProperty("observation");
          expect(result.data).not.toHaveProperty("observation_after_ms");
        }
      }
    });
  } finally {
    await agents.closed(session);
  }
});

test("first-person door clearance stays local to one column and motion exposes no endpoints", () => {
  const door = {
    ...block,
    block: "minecraft:spruce_door",
    panel_clearance: 1.5,
    states: { open_bit: false },
  };
  const frame = structuredClone(observation);
  frame.blocks = [
    door,
    {
      ...door,
      face: "West",
      panel_clearance: 0.3125,
      position: { ...door.position, y: door.position.y + 1 },
      states: { upper_block_bit: true, open_bit: false },
    },
    { ...door, position: { ...door.position, x: door.position.x + 1 } },
  ];
  frame.self.action = {
    ...frame.self.action!,
    action: "move",
    evidence: {
      initial_position: point,
      final_position: { ...point, x: point.x + 1.5 },
    },
  };
  const seen = playerView(frame);
  expect(seen.blocks[0]).toMatchObject({
    panel_turn: 0,
    panel_clearance: 0.31,
    open: false,
  });
  expect(seen.blocks[1]).not.toHaveProperty("open");
  expect(seen.blocks[2]).toMatchObject({
    panel_turn: -90,
    panel_clearance: 1.5,
  });
  expect(seen.action?.moved).toBe(1.5);
  expect(JSON.stringify(seen)).not.toMatch(
    /position|evidence|upper_block_bit|open_bit/
  );
});

test("interaction guards cannot designate a player, mix targets or supply world coordinates", () => {
  const input: AgentInput = { agent_id: id, action: "interact" };
  for (const args of [
    {},
    { if_block: "minecraft:spruce_door", if_open: false },
    { if_entity: "villager_v2" },
  ]) {
    expect(playerPolicyError({ ...input, ...args }, id)).toBeUndefined();
  }
  for (const args of [
    { if_open: true },
    { if_entity: "player" },
    { if_entity: "cow", if_block: "minecraft:stone" },
    { if_block: "minecraft:lever", position: point },
    { if_entity: "cow", entity_id: "other" },
  ]) {
    expect(playerPolicyError({ ...input, ...args }, id)).toBe(
      "PLAYER_ACTION_FORBIDDEN"
    );
  }
});

test("chat counts its characters as the pack does", () => {
  const agents = {} as Parameters<typeof playerTools>[0];
  const chat = playerTools(agents).find((tool) => tool.name === "chat")!;
  for (const [message, accepted] of [
    ["a".repeat(160), true],
    ["🙂".repeat(80), true],
    ["a".repeat(161), false],
    ["🙂".repeat(81), false],
  ] as const) {
    expect(chat.nativeInputSchema.safeParse({ message }).success).toBe(
      accepted
    );
    const input = { action: "chat", agent_id: id, message } as const;
    expect(playerPolicyError(input, id) === undefined).toBe(accepted);
  }
});
