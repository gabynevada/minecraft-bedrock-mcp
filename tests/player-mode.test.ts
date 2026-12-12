import { expect, test } from "bun:test";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { playerTools } from "../src/tools/core/player-mode.js";
import { AgentService } from "../src/agent/service.js";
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
