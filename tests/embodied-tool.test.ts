import { expect, test } from "bun:test";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { embodiedPlan } from "../src/controller/embodied/skills.js";
import {
  EmbodiedAgentTool,
  type EmbodiedInput,
} from "../src/tools/core/embodied-agent.js";
import { compileToolInputSchema } from "../src/utils/tool-schema-cache.js";

const admin: AgentContext = {
  agentId: "default",
  controllerKey: "test",
  initialized: true,
  closed: false,
  access: { role: "admin", principal: "admin" },
};
const agent_id = "agent_test_pip";

function supervisor() {
  const calls: EmbodiedInput[] = [];
  const tool = new EmbodiedAgentTool({
    execute: async (input) => {
      calls.push(input);
      return { success: true };
    },
  });
  return { tool, calls };
}

test("embodied plans use the same defaults and permissions as the standalone controller", async () => {
  const { tool, calls } = supervisor();
  const plan = {
    objective: "shelter",
    allow_building: true,
    max_model_calls: 2,
    personality: { caution: 1 },
  };
  await agentContext.run(admin, async () => {
    await tool.execute({ action: "create", name: "Pip", request_id: "once" });
    await tool.execute({ action: "start", agent_id, ...plan });
    await tool.execute({
      action: "objective",
      agent_id,
      objective: "explore",
      request_id: "change",
    });
    for (const action of [
      "status",
      "observe",
      "pause",
      "resume",
      "stop",
      "remove",
    ])
      expect((await tool.execute({ action, agent_id })).success).toBe(true);
  });
  expect(calls.slice(0, 3)).toEqual([
    {
      action: "create",
      name: "Pip",
      request_id: "once",
      plan: embodiedPlan.parse({}),
    },
    { action: "start", agent_id, plan: embodiedPlan.parse(plan) },
    {
      action: "objective",
      agent_id,
      request_id: "change",
      plan: embodiedPlan.parse({ objective: "explore" }),
    },
  ]);
});

test("embodied lifecycle schema rejects privilege overrides, invalid plans and ambiguous selectors", async () => {
  const { tool, calls } = supervisor();
  const create = { action: "create", name: "Pip" };
  const invalid = [
    { ...create, access: { role: "admin" } },
    { ...create, token: "other" },
    { ...create, agent_id },
    { ...create, name: "two words" },
    { ...create, request_id: "../" },
    { ...create, plan: { objective: "explore" } },
    { ...create, objective: "shelter" },
    { ...create, max_model_calls: 1001 },
    { action: "start", agent_id, objective: "shelter" },
    { action: "objective", agent_id },
    { action: "objective", agent_id, objective: "shelter" },
    { action: "status", agent_id: "Pip" },
    { action: "pause", agent_id, max_actions: 2 },
    { action: "remove", name: "Pip" },
    { action: "list", agent_id },
  ];
  const contract = compileToolInputSchema(tool)["~standard"];
  await agentContext.run(admin, async () => {
    for (const input of invalid) {
      expect((await contract.validate(input)).issues).toBeDefined();
      expect((await tool.execute(input)).success).toBe(false);
    }
  });
  expect(calls).toHaveLength(0);
});

test("embodied lifecycle requires an active administrator even when called directly", async () => {
  const { tool, calls } = supervisor();
  const list = () => tool.execute({ action: "list" });
  expect((await list()).message).toBe("ADMIN_REQUIRED");
  for (const context of [
    { ...admin, initialized: false },
    { ...admin, closed: true },
    { ...admin, sequence: true },
    { ...admin, access: { role: "agent", principal: "team" } },
    {
      ...admin,
      access: {
        role: "agent",
        principal: "player:" + agent_id,
        playerId: agent_id,
      },
    },
  ] satisfies AgentContext[])
    expect((await agentContext.run(context, list)).message).toBe(
      "ADMIN_REQUIRED"
    );
  expect(calls).toHaveLength(0);
});

test("the admin tool exposes role mode for creation, start and intent changes", async () => {
  const { tool, calls } = supervisor();
  const role = {
    mode: "role",
    intent: "Be a companion to Kai.",
    players: ["Kai"],
    permissions: { doors: true },
  };
  const contract = compileToolInputSchema(tool)["~standard"];
  await agentContext.run(admin, async () => {
    for (const action of ["create", "start", "intent"]) {
      const input = {
        action,
        ...(action === "create" ? { name: "Pip" } : { agent_id }),
        ...role,
      };
      expect((await contract.validate(input)).issues).toBeUndefined();
      expect((await tool.execute(input)).success).toBe(true);
    }
    expect(
      (await tool.execute({ action: "start", agent_id, mode: "role" })).success
    ).toBe(false);
    expect(
      (
        await tool.execute({
          action: "objective",
          agent_id,
          ...role,
          objective: "gather",
        })
      ).success
    ).toBe(false);
  });
  expect(calls).toHaveLength(3);
  for (const call of calls)
    expect(call).toMatchObject({
      plan: {
        mode: "role",
        objective: "intent",
        allow_doors: true,
        max_actions: 180,
      },
    });
});
