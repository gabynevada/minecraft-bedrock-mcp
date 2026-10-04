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
    credentials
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
  expect(all).toHaveLength(22);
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
