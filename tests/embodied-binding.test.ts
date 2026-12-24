import { expect, test } from "bun:test";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import type { AgentTask } from "../src/agent/protocol.js";
import { AgentService } from "../src/agent/service.js";
import { bindPlayer } from "../src/controller/embodied/binding.js";
import type { Command, Frame } from "../src/controller/embodied/transport.js";

const id = "agent_test_pip";
const turn: Command = { tool: "look", args: { yaw: 45, pitch: 0 } };

function setup(intercept?: (task: AgentTask) => Promise<void>) {
  const sent: AgentTask[] = [];
  const request = new AbortController();
  const world = new AbortController();
  const admin: AgentContext = {
    controllerKey: "admin-controller",
    initialized: true,
    closed: false,
    agentId: "default",
    access: { role: "admin", principal: "admin" },
    signal: request.signal,
    worldSignal: world.signal,
  };
  const service = new AgentService(
    {
      isConnected: true,
      agentGeneration: "world",
      async enqueueTask(raw) {
        const task = raw as AgentTask;
        sent.push(task);
        await intercept?.(task);
        const self = {
          agent_id: task.identity,
          generation: "world",
          name: "Pip",
          lifecycle: "alive",
          rotation: { x: 0 },
          health: 18,
          position: { x: 35, y: 40, z: 32 },
          action: { state: "completed", evidence: { hidden: true } },
        };
        const observation = {
          generation: "world",
          self,
          inventory: { selected_slot: 1, slots: [] },
          visible: [],
          blocks: [],
          protection: { hidden: true },
        };
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "ok",
          data: task.op === "observe" ? observation : { ...self, observation },
        };
      },
    },
    { MCP_AGENT_MODE: "manual" }
  );
  service.opened(admin);
  return { service, sent, admin, request, world };
}

test("hosted players delegate once, project first-person frames and release only their own lease", async () => {
  const { service, sent, admin, request } = setup();
  await agentContext.run(admin, async () => {
    const binding = bindPlayer(service, id);
    const { client } = binding;
    await expect(client.act(turn)).rejects.toThrow("PLAYER_OPERATION_FAILED");
    expect(sent).toHaveLength(0);
    expect(await binding.claim()).toEqual({ success: true });
    expect(await binding.claim()).toEqual({ success: true });
    request.abort();
    const frame = await client.observe(new AbortController().signal);
    expect(frame.view.name).toBe("Pip");
    expect(JSON.stringify(frame)).not.toMatch(
      /agent_id|position|hidden|protection|generation/
    );
    const frames: Frame[] = [];
    expect(await client.act(turn, (current) => frames.push(current))).toBe(
      "completed"
    );
    expect(frames).toEqual([frame]);
    for (const bad of [
      { tool: "execute_command", args: { command: "time set day" } },
      { tool: "look", args: { agent_id: "agent_test_other", yaw: 60 } },
    ])
      await expect(client.act(bad as unknown as Command)).rejects.toThrow(
        "PLAYER_OPERATION_FAILED"
      );
    await Promise.all([binding.close(), binding.close()]);
    await expect(client.act(turn)).rejects.toThrow("PLAYER_OPERATION_FAILED");
    expect(sent.map((t) => t.op)).toEqual([
      "delegate",
      "observe",
      "command",
      "release",
    ]);
    const target = sent[0]!.delegate_owner;
    expect(target).toBeTruthy();
    expect(target).not.toBe(admin.controllerKey);
    for (const task of sent.slice(1))
      expect(task).toMatchObject({
        owner: target,
        access: { role: "agent", principal: "player:" + id, playerId: id },
        identity: id,
        input: { agent_id: id },
        profile: { gamemode: "survival", dimension: "overworld" },
      });
    expect(sent[2]?.input).toMatchObject({
      action: "turn",
      request_id: expect.stringMatching(/^player-/),
    });
    expect(agentContext.getStore()).toBe(admin);
  });
});

test("read-only bindings can inspect a player without acquiring or releasing control", async () => {
  const { service, sent, admin, world } = setup();
  const binding = agentContext.run(admin, () => bindPlayer(service, id));
  expect((await binding.claim()).success).toBe(false);
  const read = () => binding.client.observe(new AbortController().signal);
  expect((await read()).view.health).toBe(18);
  world.abort();
  await expect(read()).rejects.toThrow("PLAYER_OPERATION_FAILED");
  await binding.close();
  expect(sent.map((t) => t.op)).toEqual(["observe"]);
});

test("lost handoffs and unknown mutations release the tracked player without replay", async () => {
  for (const failure of ["delegate", "command"]) {
    const { service, sent, admin } = setup(async (task) => {
      if (task.op === failure) throw new Error("private native error");
    });
    await agentContext.run(admin, async () => {
      const binding = bindPlayer(service, id);
      const result = await binding.claim();
      if (failure === "delegate")
        expect(result).toEqual({
          success: false,
          message: "HANDOFF_RESULT_UNKNOWN",
          outcome: "unknown",
          retryable: false,
        });
      else expect(result.success).toBe(true);
      await expect(binding.client.act(turn)).rejects.toThrow(
        failure === "delegate" ? "PLAYER_OPERATION_FAILED" : "RESULT_UNKNOWN"
      );
      await binding.close();
      expect(sent.map((t) => t.op)).toEqual(
        failure === "delegate"
          ? ["delegate", "release"]
          : ["delegate", "command", "release"]
      );
    });
  }
});

test("closing during delegation waits for its receipt and rejects a late claim", async () => {
  const gate = Promise.withResolvers<void>();
  const { service, sent, admin } = setup(async (task) => {
    if (task.op === "delegate") await gate.promise;
  });
  await agentContext.run(admin, async () => {
    const binding = bindPlayer(service, id);
    const pending = binding.claim();
    const closing = binding.close();
    await Promise.resolve();
    expect(sent.map((t) => t.op)).toEqual(["delegate"]);
    gate.resolve();
    expect(await pending).toEqual({
      success: false,
      message: "SESSION_CLOSED",
    });
    await closing;
    expect(sent.map((t) => t.op)).toEqual(["delegate", "release"]);
    await expect(binding.client.act(turn)).rejects.toThrow(
      "PLAYER_OPERATION_FAILED"
    );
  });
});

test("a player bound before a short drop is released on the new connection to the same world", async () => {
  const accepted: string[] = [];
  const { service, admin, world } = setup(async (task) => {
    // As the pack bridge does for a caller of an ended connection.
    if (agentContext.getStore()?.worldSignal?.aborted)
      throw new Error("World connection changed");
    accepted.push(task.op);
  });
  await agentContext.run(admin, async () => {
    const binding = bindPlayer(service, id);
    expect(await binding.claim()).toEqual({ success: true });
    world.abort();
    await expect(binding.client.act(turn)).rejects.toThrow(
      "PLAYER_OPERATION_FAILED"
    );
    await binding.close();
    expect(accepted).toEqual(["delegate", "release"]);
  });
});
