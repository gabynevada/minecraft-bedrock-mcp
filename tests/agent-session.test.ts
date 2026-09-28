import { modernRequest } from "./helpers/mcp-wire.js";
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
    controllerIdleMs: 150,
    sweepIntervalMs: 20,
    onControllerOpened: (c) => opened.push(c),
    onControllerClosed: async (c) => {
      closed.push(c);
    },
    registerTools: (mcp, c) =>
      mcp.registerTool(
        "wait",
        { inputSchema: z.object({ ms: z.number() }) },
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
    await client.connect();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.agentId).toBe("builder");
    expect(opened[0]?.initialized).toBe(true);
    const r = await client.callTool("wait", { ms: 350 });
    expect(r.text).toBe("builder");
    expect(closed).toHaveLength(0);
    await sleep(240);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.closed).toBe(true);
    const again = await client.callTool("wait", { ms: 1 });
    expect(again.text).toBe("builder");
    expect(opened).toHaveLength(2);
    await client.close();
  } finally {
    await server.stop();
  }
});
test("controller identity is scoped by authenticated principal", async () => {
  const opened: AgentContext[] = [];
  const server = new McpHttpServer({
    port: 9948,
    token: "admin",
    agentCredentials: {
      a: { token: "a" },
      b: { token: "b" },
    },
    onControllerOpened: (ctx) => opened.push(ctx),
    registerTools: () => {},
  });
  server.start();
  try {
    for (const token of ["a", "b", "a"]) {
      const wire = modernRequest("server/discover");
      const r = await fetch("http://localhost:9948/mcp/agent", {
        method: "POST",
        body: wire.body,
        headers: {
          ...wire.headers,
          Authorization: `Bearer ${token}`,
          "X-MCP-Controller-Id": "same",
        },
      });
      expect(r.status).toBe(200);
      await r.text();
    }
    expect(opened).toHaveLength(2);
    expect(opened[0]?.controllerKey).not.toBe(opened[1]?.controllerKey);
  } finally {
    await server.stop();
  }
});

test("explicit controller release frees admission capacity immediately", async () => {
  const closed: AgentContext[] = [];
  const server = new McpHttpServer({
    port: 9949,
    token: "local-test",
    maxControllers: 1,
    onControllerClosed: async (ctx) => {
      closed.push(ctx);
    },
    registerTools(mcp, ctx) {
      mcp.registerTool(
        "agent",
        { inputSchema: z.object({ action: z.literal("release") }) },
        async () => {
          await ctx.releaseController?.();
          return { content: [{ type: "text", text: "released" }] };
        }
      );
    },
  });
  server.start();
  try {
    for (let i = 0; i < 4; i++) {
      const client = new McpTestClient("http://localhost:9949", "local-test");
      await client.connect();
      await client.close();
    }
    expect(closed).toHaveLength(4);
  } finally {
    await server.stop();
  }
  expect(closed).toHaveLength(4);
});
