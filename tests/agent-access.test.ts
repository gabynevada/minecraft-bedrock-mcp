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
    9942,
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
