import { describe, expect, test } from "bun:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { agentSchema, gameplayAgentSchema } from "../src/agent/schema.js";
import { jobSchema, gameplayJobSchema } from "../src/jobs/schema.js";
import { goalToolSchema } from "../src/controller/goals.js";
import { observeSchema } from "../src/tools/core/observe.js";
import { persistentDataSchema } from "../src/tools/core/persistent-data.js";
import { nativeObjectSchema } from "../src/tools/base/tool.js";

const point = { x: 1, y: 64, z: 2 };
const key = { job_id: "123_job", generation: "world-generation" };
const follow = {
  action: "start",
  agent: "A",
  request_id: "request",
  goal: { type: "follow", entity_id: "visible" },
};
const protect = { ...follow, goal: { type: "protect", player: "Human" } };
const goal_id = "c07a5cc7-e4b1-4356-9f5e-359b32b80f74";
const agentValid = [
  { action: "list" },
  { action: "create", name: "A" },
  { action: "navigate", agent: "A", position: point },
  { action: "move", agent_id: "id", forward: 1, duration_ms: 100 },
  { action: "turn", agent: "A", yaw: 10, pitch: 20 },
  {
    action: "use",
    agent: "A",
    item_use: "bow",
    entity_id: "target",
    duration_ms: 1200,
  },
  {
    action: "batch",
    agent: "A",
    steps: [
      { action: "move", forward: 1, duration_ms: 100 },
      { action: "place", position: point, face: "Up" },
    ],
  },
];
const agentInvalid = [
  {},
  { action: "create" },
  { action: "navigate", agent: "A" },
  { action: "turn", agent: "A" },
  { action: "turn", agent: "A", position: point, yaw: 10 },
  { action: "stop", agent: "A", agent_id: "id" },
  { action: "join", agent: "A", name: "B" },
  { action: "attack", agent: "A", behavior: { kind: "engage" } },
  { action: "use", agent: "A", item_use: "bow", duration_ms: 100 },
  { action: "mine", agent: "A", position: { ...point, x: 0.5 } },
  {
    action: "batch",
    agent: "A",
    steps: [{ action: "jump" }, { action: "place", position: point }],
  },
  {
    action: "batch",
    agent: "A",
    steps: [{ action: "turn", yaw: 90, agent: "B" }],
  },
];
const jobValid = [
  { action: "capabilities" },
  { action: "create", ...key, kind: "agent", agent: "A" },
  {
    action: "append",
    ...key,
    sequence: 0,
    operations: [
      {
        type: "agent",
        input: { action: "move", forward: 1, duration_ms: 100 },
      },
    ],
  },
  { action: "results", ...key, after: -1 },
];
const jobInvalid = [
  { action: "create" },
  { action: "create", ...key, kind: "agent" },
  { action: "create", ...key, kind: "agent", agent: "A", agent_id: "id" },
  { action: "append", ...key, sequence: 0 },
  {
    action: "append",
    ...key,
    sequence: 0,
    operations: [
      { type: "agent", input: { action: "place", position: point } },
    ],
  },
  {
    action: "append",
    ...key,
    sequence: 0,
    operations: [{ type: "agent", input: { action: "jump", agent: "B" } }],
  },
  { action: "status", ...key, operations: [] },
];
const commandJob = { action: "create", ...key, kind: "commands" };
const commandAppend = {
  action: "append",
  ...key,
  sequence: 0,
  operations: [{ type: "set", position: point, block: "stone" }],
};

const contracts: Array<{
  name: string;
  schema: Parameters<typeof nativeObjectSchema>[0];
  valid: Record<string, unknown>[];
  invalid: Record<string, unknown>[];
}> = [
  {
    name: "admin agent",
    schema: agentSchema,
    valid: [...agentValid, { action: "create", name: "A", spawn: point }],
    invalid: agentInvalid,
  },
  {
    name: "gameplay agent",
    schema: gameplayAgentSchema,
    valid: agentValid,
    invalid: [
      ...agentInvalid,
      { action: "create", name: "A", spawn: point },
      { action: "remove", agent: "A" },
    ],
  },
  {
    name: "admin jobs",
    schema: jobSchema,
    valid: [...jobValid, commandJob, commandAppend],
    invalid: [
      ...jobInvalid,
      {
        action: "append",
        ...key,
        sequence: 0,
        operations: [{ type: "set", block: "stone" }],
      },
    ],
  },
  {
    name: "gameplay jobs",
    schema: gameplayJobSchema,
    valid: jobValid,
    invalid: [...jobInvalid, commandJob, commandAppend],
  },
  {
    name: "goal",
    schema: goalToolSchema,
    valid: [
      { action: "list" },
      follow,
      protect,
      {
        ...follow,
        goal: { type: "farm", position: point },
        behavior: { allow_block_breaking: true },
      },
      { ...follow, goal: { type: "hunt", players: ["Human"] } },
      {
        ...protect,
        goal: { ...protect.goal, persistent: true },
        limits: { duration_ms: 86400000 },
      },
      { action: "wait", goal_id },
      { action: "update", goal_id, behavior: {} },
    ],
    invalid: [
      { action: "start" },
      { ...follow, request_id: undefined },
      { ...follow, agent_id: "id" },
      { ...follow, goal: { type: "follow" } },
      { ...follow, goal: { type: "farm", position: point } },
      { ...protect, goal: { type: "protect" } },
      { ...protect, goal: { ...protect.goal, player_entity_id: "id" } },
      { ...protect, goal: { ...protect.goal, hidden: true } },
      { ...protect, goal: { ...protect.goal, resupply: point } },
      {
        ...protect,
        goal: {
          ...protect.goal,
          navigation: { recovery: "walk_then_teleport" },
        },
      },
      { ...protect, behavior: { threat_response: "retreat" } },
      { ...protect, decision: "rules" },
      { ...protect, limits: { duration_ms: 86400000 } },
      {
        ...protect,
        goal: { type: "protect", player_entity_id: "id", persistent: true },
      },
      { action: "wait" },
      { action: "update", goal_id },
      { action: "list", goal_id },
    ],
  },
  {
    name: "observe",
    schema: observeSchema,
    valid: [{ agent: "A" }, { agent_id: "id", image: false }],
    invalid: [
      {},
      { agent: "A", agent_id: "id" },
      { agent: "A", x: 1 },
      { agent: "A", quality: "ultra" },
    ],
  },
  {
    name: "persistent data",
    schema: persistentDataSchema,
    valid: [
      { op: "get", scope: "world", key: "key" },
      { op: "list_keys", scope: "player", player: "Human" },
      ...[42, true, "text", { items: [1, null, false] }, [1, 2]].map(
        (value) => ({ op: "set", scope: "world", key: "key", value })
      ),
    ],
    invalid: [
      { op: "get", scope: "world" },
      { op: "set", scope: "world", key: "key" },
      { op: "get", scope: "player", key: "key" },
      { op: "get", scope: "world", key: "key", player: "Human" },
      { op: "list_keys", scope: "world", key: "ignored" },
      { op: "unknown", scope: "world" },
    ],
  },
];
for (const contract of contracts)
  describe(`${contract.name} canonical contract`, () => {
    const json = nativeObjectSchema(contract.schema)[
      "~standard"
    ].jsonSchema.input({ target: "draft-2020-12" });
    const validate = new AjvJsonSchemaValidator().getValidator(json);
    test("advertises an object-root schema", () =>
      expect(json.type).toBe("object"));
    test.each(contract.valid)(
      "discovery and execution accept valid case %#",
      (value) => {
        expect(contract.schema.safeParse(value).success).toBe(true);
        expect(validate(value).valid).toBe(true);
      }
    );
    test.each(contract.invalid)(
      "discovery and execution reject malformed case %#",
      (value) => {
        expect(contract.schema.safeParse(value).success).toBe(false);
        expect(validate(value).valid).toBe(false);
      }
    );
  });
