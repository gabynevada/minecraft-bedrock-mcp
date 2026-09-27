import { test, expect } from "bun:test";
import { z } from "zod";
import { McpHttpServer } from "../src/transport/mcp-http.js";
import { McpTestClient } from "./helpers/mcp-client.js";
import type { AgentContext } from "../src/agent/context.js";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
test("initialized session hooks, identity header, active requests and expiry", async () => {
  const opened: AgentContext[] = [],
    closed: AgentContext[] = [];
  const server = new McpHttpServer({
    port: 9947,
    token: "local-test",
    idleTimeoutMs: 150,
    sweepIntervalMs: 20,
    onInitialized: (c) => opened.push(c),
    onClosed: async (c) => {
      closed.push(c);
    },
    registerTools: (mcp, c) =>
      mcp.registerTool(
        "wait",
        { inputSchema: { ms: z.number() } },
        async ({ ms }) => {
          await sleep(ms);
          return { content: [{ type: "text", text: c.agentId }] };
        }
      ),
  });
  server.start();
  const client = new McpTestClient(
    "http://localhost:9947",
    "local-test",
    "builder"
  );
  try {
    await client.initialize();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.agentId).toBe("builder");
    expect(opened[0]?.initialized).toBe(true);
    const r = await client.callTool("wait", { ms: 350 });
    expect(r.text).toBe("builder");
    expect(closed).toHaveLength(0);
    await sleep(240);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.closed).toBe(true);
    await client.close();
    expect(closed).toHaveLength(1);
  } finally {
    await server.stop();
  }
});
test("session allocation alone and invalid identity do not trigger join hook", async () => {
  const opened: AgentContext[] = [],
    closed: AgentContext[] = [];
  const server = new McpHttpServer({
    port: 9948,
    token: "local-test",
    registerTools: () => {},
    onInitialized: (c) => opened.push(c),
    onClosed: async (c) => {
      closed.push(c);
    },
  });
  server.start();
  const request = (agentId: string) =>
    fetch("http://localhost:9948/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer local-test",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-MCP-Agent-Id": agentId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
  try {
    const bad = await request("invalid identity");
    expect(bad.status).toBe(400);
    await bad.text();
    const good = await request("valid");
    expect(good.status).toBe(200);
    await good.text();
    expect(opened).toHaveLength(0);
  } finally {
    await server.stop();
  }
  expect(closed).toHaveLength(0);
});
