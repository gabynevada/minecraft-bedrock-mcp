import { modernRequest } from "./helpers/mcp-wire.js";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { MinecraftPackMCPServer } from "../src/server-pack.js";
import { McpHttpServer } from "../src/transport/mcp-http.js";
import { McpTestClient } from "./helpers/mcp-client.js";
const base = "http://127.0.0.1:9943";
const credentials = {
  team: { token: "team-token" },
  other: { token: "other-token" },
};
let server: MinecraftPackMCPServer;
let admin: McpTestClient;
let agent: McpTestClient;
async function request(path: string, token: string, method = "POST") {
  const wire = modernRequest("tools/list");
  return fetch(base + path, {
    method,
    headers: { ...wire.headers, Authorization: `Bearer ${token}` },
    ...(method === "POST" ? { body: wire.body } : {}),
  });
}
beforeAll(async () => {
  server = new MinecraftPackMCPServer();
  await server.start(
    0, // This suite never connects a pack; let the OS choose an unused port.
    9943,
    "admin-token",
    undefined,
    undefined,
    undefined,
    credentials,
    { agent_test_pip: { token: "pip-token" } }
  );
  admin = new McpTestClient(base, "admin-token");
  agent = new McpTestClient(base, "team-token", "admin", "/mcp/agent");
  await admin.connect();
  await agent.connect();
});
afterAll(async () => {
  await admin.close();
  await agent.close();
  await server.stopForTest();
});

test("restricted discovery exposes only gameplay and observation with no spawn/lifecycle escape", async () => {
  const all = await admin.listTools();
  expect(all).toHaveLength(23);
  expect(all).toContain("embodied_agent");
  const limited = await agent.listToolDefinitions();
  expect(limited.map((t) => t.name).sort()).toEqual([
    "agent",
    "agent_goal",
    "jobs",
    "observe",
  ]);
  const tool = limited.find((t) => t.name === "agent")!;
  expect(JSON.stringify(tool.inputSchema)).not.toContain('"spawn"');
  expect(JSON.stringify(tool.inputSchema)).not.toContain('"leave"');
  expect(JSON.stringify(tool.inputSchema)).not.toContain('"remove"');
});
test("hidden tools cannot be called directly or via admin wrappers", async () => {
  expect(
    (await agent.callTool("embodied_agent", { action: "list" })).isError
  ).toBe(true);
  for (const name of [
    "execute_command",
    "sequence",
    "batch",
    "look",
    "player",
    "blocks",
    "scan",
    "persistent_data",
    "build_shape",
  ]) {
    expect(
      (await agent.callTool(name, { command: "say escaped" })).isError
    ).toBe(true);
  }
});
test("embodied lifecycle validates permissions before provisioning on the admin endpoint", async () => {
  const list = await admin.callTool("embodied_agent", { action: "list" });
  expect(list.raw.result?.["structuredContent"]).toMatchObject({
    success: true,
    data: { agents: [] },
  });
  const result = await admin.callTool("embodied_agent", {
    action: "create",
    name: "Pip",
    objective: "shelter",
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain("Shelter requires allow_building");
});
test("restricted endpoint rejects camera overrides, lifecycle, spawn and nested batches before world access", async () => {
  for (const args of [
    { action: "create", name: "A", spawn: { x: 1, y: 2, z: 3 } },
    { action: "remove", agent: "A" },
    { action: "leave", agent: "A" },
    { action: "create", name: "A", gamemode: "creative" },
    { action: "create", name: "A", access: { role: "admin" } },
    { action: "batch", agent: "A", steps: [{ action: "batch", steps: [] }] },
    {
      action: "batch",
      agent: "A",
      steps: [{ action: "turn", yaw: 0, agent: "B" }],
    },
    {
      action: "batch",
      agent: "A",
      steps: [{ action: "execute_command", command: "say bad" }],
    },
  ]) {
    const result = await agent.callTool("agent", args);
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("WORLD_UNAVAILABLE");
  }
  for (const args of [
    {},
    { agent: "A", x: 0, y: 0, z: 0 },
    { player_name: "Human" },
    { agent: "A", yaw: 90 },
    { agent: "A", distance: 128 },
    { agent: "A", agent_id: "id" },
  ]) {
    const result = await agent.callTool("observe", args);
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("WORLD_UNAVAILABLE");
  }
});
test("credentials cannot cross endpoints", async () => {
  for (const [path, token] of [
    ["/mcp", "team-token"],
    ["/mcp/agent", "admin-token"],
    ["/mcp/agent", "wrong"],
  ]) {
    const r = await request(path!, token!);
    expect(r.status).toBe(401);
    await r.text();
  }
});
test("authentication applies to every HTTP method", async () => {
  for (const method of ["POST", "GET", "DELETE"]) {
    const r = await request("/mcp/agent", "admin-token", method);
    expect(r.status).toBe(401);
    await r.text();
  }
});
test("ambiguous or empty credential configuration fails closed", () => {
  for (const creds of [
    { a: { token: "same" } },
    { a: { token: "" } },
    { a: { token: "other" }, b: { token: "other" } },
  ]) {
    expect(
      () =>
        new McpHttpServer({
          port: 9999,
          token: "same",
          agentCredentials: creds,
          registerTools: () => {},
        })
    ).toThrow();
  }
});

test("native contracts reject malformed goals and jobs on both roles", async () => {
  for (const client of [admin, agent]) {
    expect(
      (await client.callTool("agent", { action: "release" })).isError
    ).toBe(false);
    expect(
      (await client.callTool("agent_goal", { action: "list" })).isError
    ).toBe(false);
    for (const [name, args] of [
      ["agent", { action: "navigate", agent: "A" }],
      [
        "agent",
        {
          action: "batch",
          agent: "A",
          steps: [
            { action: "jump" },
            { action: "place", position: { x: 0, y: 64, z: 0 } },
          ],
        },
      ],
      [
        "agent_goal",
        {
          action: "start",
          agent: "A",
          request_id: "request",
          goal: { type: "follow" },
        },
      ],
      ["agent_goal", { action: "wait" }],
      ["jobs", { action: "create", kind: "agent", agent: "A" }],
      [
        "jobs",
        {
          action: "append",
          job_id: "id",
          generation: "g",
          sequence: 0,
          operations: [
            { type: "agent", input: { action: "move", forward: 1 } },
          ],
        },
      ],
    ] as const) {
      const response = await client.callTool(name, args);
      expect(response.isError).toBe(true);
      expect(response.text).not.toContain("WORLD_UNAVAILABLE");
    }
  }
  const restricted = await agent.listToolDefinitions();
  const jobs = restricted.find((t) => t.name === "jobs")!;
  expect(JSON.stringify(jobs.inputSchema)).not.toContain('"commands"');
  expect(JSON.stringify(jobs.inputSchema)).not.toContain('"fill"');
  expect(
    (
      await agent.callTool("jobs", {
        action: "create",
        job_id: "id",
        generation: "g",
        kind: "commands",
      })
    ).isError
  ).toBe(true);
});

test("gameplay can read goal help while admin capability resources remain hidden", async () => {
  const help = await agent.readResource("minecraft://help/agent-goal");
  expect(JSON.stringify(help)).toContain("Protect");
  const templates = await agent.listResourceTemplates();
  expect(JSON.stringify(templates)).not.toContain("minecraft://blocks/");
  for (const uri of [
    "minecraft://blocks/stone",
    "minecraft://block-catalog/stone/0",
    "minecraft://diagnostics/tools",
  ]) {
    expect((await agent.readResource(uri)).error).toBeDefined();
  }
});

test("player mode has an isolated physical catalog and only scoped result resources", async () => {
  const c = new McpTestClient(base, "pip-token", "other", "/mcp/player");
  await c.connect();
  expect((await c.callTool("embodied_agent", { action: "list" })).isError).toBe(
    true
  );
  const definitions = await c.listToolDefinitions();
  expect(definitions.map((t) => t.name).sort()).toEqual([
    "act",
    "attack",
    "block",
    "chat",
    "craft",
    "equip",
    "interact",
    "inventory",
    "jump",
    "look",
    "mine",
    "move",
    "observe",
    "place",
    "release",
    "respawn",
    "shoot",
    "status",
    "stop",
    "use",
    "wait",
  ]);
  expect(JSON.stringify(definitions.map((t) => t.inputSchema))).not.toMatch(
    /"(agent|agent_id|entity_id|spawn|guard|position|player_name|command|access|navigate)"/
  );
  const templates = JSON.stringify(await c.listResourceTemplates());
  expect(templates).toContain("minecraft://results/");
  expect(templates).not.toContain("minecraft://operations/");
  for (const uri of [
    "minecraft://help/agent-goal",
    "minecraft://diagnostics/tools",
    "minecraft://blocks/stone",
    "minecraft://operations/1",
  ]) {
    expect((await c.readResource(uri)).error).toBeDefined();
  }
  for (const name of [
    "agent",
    "agent_goal",
    "jobs",
    "player",
    "execute_command",
    "world",
    "scan",
    "sequence",
    "batch",
    "camera",
    "blocks",
    "block_query",
  ]) {
    expect((await c.callTool(name)).isError).toBe(true);
  }
  for (const [name, args] of [
    ["observe", { x: 0, y: 0, z: 0 }],
    ["observe", { agent_id: "agent_other_user" }],
    ["look", { player_name: "Other" }],
    ["look", { yaw: 181 }],
    ["move", { position: { x: 1, y: 2, z: 3 } }],
    ["mine", { guard: {} }],
    ["place", { face: "Up" }],
    ["interact", { entity_id: "1" }],
    ["attack", { entity_id: "other" }],
    ["attack", { player_name: "Other" }],
    ["shoot", { position: { x: 1, y: 2, z: 3 } }],
    ["shoot", { yaw: 90 }],
    ["block", { duration_ms: 5001 }],
    ["block", { duration_ms: -1 }],
    ["act", { steps: [{ action: "attack", entity_id: "other" }] }],
    ["act", { steps: [{ action: "shoot", agent: "other" }] }],
    [
      "act",
      { steps: [{ action: "jump" }, { action: "move", agent: "Other" }] },
    ],
    ["act", { steps: [{ action: "navigate" }] }],
    ["act", { steps: Array(7).fill({ action: "jump" }) }],
    ["act", { steps: [{ action: "act", steps: [] }] }],
    ["craft", { recipe: "diamond_block" }],
    ["chat", { message: " /say hi" }],
    ["chat", { message: "hi\nimpersonation" }],
  ] as const) {
    const r = await c.callTool(name, args);
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/AGENT_DISABLED|WORLD_UNAVAILABLE/);
  }
  for (const [name, args] of [
    ["move", { forward: 1 }],
    ["attack", {}],
    ["block", {}],
    ["shoot", {}],
    [
      "act",
      {
        steps: [{ action: "block" }, { action: "attack" }, { action: "shoot" }],
      },
    ],
    ["look", { pitch: 30 }],
    [
      "act",
      {
        steps: [
          { action: "look", yaw: 90 },
          { action: "move", forward: 1 },
        ],
      },
    ],
  ] as const)
    expect((await c.callTool(name, args)).text).toMatch(
      /AGENT_DISABLED|WORLD_UNAVAILABLE/
    );
  await c.callTool("release");
  await c.close();
});

test("player credentials cannot cross endpoints, collide or bind by name", async () => {
  for (const [path, token] of [
    ["/mcp", "pip-token"],
    ["/mcp/agent", "pip-token"],
    ["/mcp/player", "team-token"],
    ["/mcp/player", "admin-token"],
  ] as const) {
    const r = await request(path, token);
    expect(r.status).toBe(401);
    await r.text();
  }
  for (const playerCredentials of [
    { Pip: { token: "player" } },
    { agent_test_pip: { token: "admin-token" } },
    { agent_test_pip: { token: "team-token" } },
    { agent_test_pip: { token: "same" }, agent_test_buddy: { token: "same" } },
    { agent_test_pip: { token: " " } },
  ]) {
    expect(
      () =>
        new McpHttpServer({
          port: 9999,
          token: "admin-token",
          agentCredentials: credentials,
          playerCredentials,
          registerTools: () => {},
        })
    ).toThrow();
  }
});
