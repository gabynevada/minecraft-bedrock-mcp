import { afterAll, beforeAll, expect, test } from "bun:test";
import { z } from "zod";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { McpHttpServer } from "../src/transport/mcp-http.js";
import { httpLifecycleFromEnv } from "../src/transport/mcp-http-config.js";
import { modernRequest } from "./helpers/mcp-wire.js";
const port = 9931;
const url = `http://localhost:${port}/mcp`;
let calls = 0;
const server = new McpHttpServer({
  port,
  token: "test-token",
  controllerIdleMs: 100,
  sweepIntervalMs: 20,
  allowedHosts: ["192.168.1.*", "minecraft-bedrock.localdomain"],
  registerTools(mcp, ctx) {
    mcp.registerTool(
      "echo",
      { inputSchema: z.object({ text: z.string() }) },
      ({ text }) => {
        calls++;
        return {
          content: [{ type: "text", text: `${text}:${ctx.controllerKey}` }],
        };
      }
    );
  },
});
beforeAll(() => server.start());
afterAll(() => server.stop());
async function request(
  method = "tools/list",
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {}
) {
  const wire = modernRequest(method, params);
  return fetch(url, {
    method: "POST",
    body: wire.body,
    headers: {
      ...wire.headers,
      Authorization: "Bearer test-token",
      ...headers,
    },
  });
}
test("direct discovery and tools/list require no initialize or session", async () => {
  for (const method of ["server/discover", "tools/list"]) {
    const r = await request(method);
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBeNull();
    expect(await r.text()).toContain(
      method === "tools/list" ? "echo" : "2026-07-28"
    );
  }
});
test("idle cleanup never makes the next tool call stale", async () => {
  const args = { name: "echo", arguments: { text: "after-idle" } };
  const first = await request("tools/call", args);
  const before = await first.text();
  await Bun.sleep(200);
  const next = await request("tools/call", args);
  expect(next.status).toBe(200);
  const after = await next.text();
  expect(after).toContain("after-idle");
  expect(after).not.toBe(before); // New application controller, same working MCP endpoint.
});
test("official v2 SDK discovers and calls tools after inactivity", async () => {
  const client = new Client(
    { name: "sdk-test", version: "2" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    }
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: "Bearer test-token" } },
    })
  );
  try {
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      "echo",
    ]);
    await Bun.sleep(200);
    const result = await client.callTool({
      name: "echo",
      arguments: { text: "sdk" },
    });
    expect(JSON.stringify(result)).toContain("sdk:");
  } finally {
    await client.close();
  }
});
test("legacy handshake fails with supported-version diagnostic", async () => {
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "old", version: "1" },
      },
    }),
  });
  expect(r.status).toBe(400);
  expect(await r.text()).toContain("2026-07-28");
});
test("GET and DELETE are rejected without affecting later calls", async () => {
  for (const method of ["GET", "DELETE"]) {
    const r = await fetch(url, {
      method,
      headers: { Authorization: "Bearer test-token" },
    });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("POST");
    await r.text();
  }
  const r = await request();
  expect(r.status).toBe(200);
  await r.text();
});
test("authentication and host/origin checks precede execution", async () => {
  const before = calls;
  for (const [headers, status] of [
    [{ Authorization: "Bearer wrong" }, 401],
    [{ Host: `untrusted.local:${port}` }, 403],
    [{ Origin: "https://evil.example" }, 403],
    [{ "X-MCP-Controller-Id": "invalid id" }, 400],
  ] as const) {
    const r = await request(
      "tools/call",
      { name: "echo", arguments: { text: "bad" } },
      headers
    );
    expect(r.status).toBe(status);
    await r.text();
  }
  expect(calls).toBe(before);
});
test("explicit hostname and LAN allowlists accept intended hosts", async () => {
  for (const host of [
    `minecraft-bedrock.localdomain:${port}`,
    `192.168.1.13:${port}`,
  ]) {
    const r = await request(
      "tools/list",
      {},
      { Host: host, Origin: `http://${host}` }
    );
    expect(r.status).toBe(200);
    await r.text();
  }
});
test("metadata mismatch and unknown version reject without executing tools", async () => {
  const before = calls;
  for (const headers of [
    { "Mcp-Method": "tools/list" },
    { "MCP-Protocol-Version": "1900-01-01" },
  ]) {
    const r = await request(
      "tools/call",
      { name: "echo", arguments: { text: "bad" } },
      headers
    );
    expect(r.status).toBe(400);
    await r.text();
  }
  expect(calls).toBe(before);
});
test("configuration validates bounds instead of disabling cleanup accidentally", () => {
  expect(httpLifecycleFromEnv({}).controllerIdleMs).toBe(60_000);
  expect(
    httpLifecycleFromEnv({ MCP_CONTROLLER_IDLE_MS: "120000" }).controllerIdleMs
  ).toBe(120_000);
  for (const value of ["-1", "0", "NaN", "1.5", "Infinity", "2147483648"])
    expect(() =>
      httpLifecycleFromEnv({ MCP_CONTROLLER_IDLE_MS: value })
    ).toThrow();
});

test("aborting an HTTP call reaches the tool signal and releases capacity", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let observed!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    observed = resolve;
  });
  const bounded = new McpHttpServer({
    port: 9933,
    token: "test-token",
    maxInFlight: 1,
    registerTools(mcp) {
      mcp.registerTool(
        "wait",
        { inputSchema: z.object({}) },
        async (_args, ctx) => {
          entered();
          await new Promise<void>((resolve) =>
            ctx.mcpReq.signal.addEventListener(
              "abort",
              () => {
                observed();
                resolve();
              },
              { once: true }
            )
          );
          return { content: [{ type: "text", text: "cancelled" }] };
        }
      );
    },
  });
  bounded.start();
  try {
    const wire = modernRequest("tools/call", { name: "wait" });
    const abort = new AbortController();
    const request = fetch("http://localhost:9933/mcp", {
      method: "POST",
      ...wire,
      headers: { ...wire.headers, Authorization: "Bearer test-token" },
      signal: abort.signal,
    }).catch(() => null);
    await started;
    const discover = modernRequest("server/discover");
    const call = () =>
      fetch("http://localhost:9933/mcp", {
        method: "POST",
        ...discover,
        headers: { ...discover.headers, Authorization: "Bearer test-token" },
      });
    const full = await call();
    expect(full.status).toBe(503);
    await full.text();
    abort.abort();
    await Promise.race([
      cancelled,
      Bun.sleep(2000).then(() => {
        throw new Error("Cancellation not delivered");
      }),
    ]);
    await request;
    await Bun.sleep(20);
    const recovered = await call();
    expect(recovered.status).toBe(200);
    await recovered.text();
  } finally {
    await bounded.stop();
  }
});

test("concurrent admission respects controller limit and cleanup restores capacity", async () => {
  const bounded = new McpHttpServer({
    port: 9934,
    token: "test-token",
    maxControllers: 1,
    controllerIdleMs: 50,
    sweepIntervalMs: 10,
    registerTools: () => {},
  });
  bounded.start();
  const call = (id: string) => {
    const wire = modernRequest("server/discover");
    return fetch("http://localhost:9934/mcp", {
      method: "POST",
      ...wire,
      headers: {
        ...wire.headers,
        Authorization: "Bearer test-token",
        "X-MCP-Controller-Id": id,
      },
    });
  };
  try {
    const responses = await Promise.all([call("a"), call("b"), call("c")]);
    expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 503, 503,
    ]);
    await Promise.all(responses.map((r) => r.text()));
    await Bun.sleep(100);
    const next = await call("d");
    expect(next.status).toBe(200);
    await next.text();
  } finally {
    await bounded.stop();
  }
});

for (const ending of ["complete", "cancel", "shutdown"] as const) {
  test(`streaming leases survive idle sweeps and release on ${ending}`, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let aborted!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    let opened = 0;
    let closed = 0;
    const streaming = new McpHttpServer({
      port: 9935,
      token: "test-token",
      maxInFlight: 1,
      maxControllers: 1,
      controllerIdleMs: 40,
      sweepIntervalMs: 10,
      keepAliveMs: 10,
      onControllerOpened: () => {
        opened++;
      },
      onControllerClosed: async () => {
        closed++;
      },
      registerTools(mcp) {
        mcp.registerTool(
          "stream",
          { inputSchema: z.object({}) },
          async (_args, ctx) => {
            ctx.mcpReq.signal.addEventListener(
              "abort",
              () => {
                aborted();
                release();
              },
              { once: true }
            );
            await ctx.mcpReq.notify({
              method: "notifications/progress",
              params: { progressToken: "stream", progress: 0, total: 1 },
            });
            await held;
            return { content: [{ type: "text", text: "finished" }] };
          }
        );
      },
    });
    const call = (method: string, params: Record<string, unknown> = {}) => {
      const wire = modernRequest(method, params);
      return fetch("http://localhost:9935/mcp", {
        method: "POST",
        signal: AbortSignal.timeout(3000),
        ...wire,
        headers: { ...wire.headers, Authorization: "Bearer test-token" },
      });
    };
    streaming.start();
    try {
      const response = await call("tools/call", { name: "stream" });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream"
      );
      const reader = response.body!.getReader();
      expect((await reader.read()).value!.length).toBeGreaterThan(0);
      await Bun.sleep(100);
      expect(opened).toBe(1);
      expect(closed).toBe(0);
      const full = await call("server/discover");
      expect(full.status).toBe(503);
      expect(full.headers.get("retry-after")).toBe("5");
      await full.text();

      if (ending === "complete") {
        release();
        let body = "";
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          body += decoder.decode(value, { stream: true });
        }
        expect(body).toContain("finished");
      } else {
        if (ending === "shutdown") await streaming.stop();
        else await reader.cancel();
        await Promise.race([
          cancelled,
          Bun.sleep(2000).then(() => {
            throw new Error("Streaming cancellation not delivered");
          }),
        ]);
      }
      if (ending !== "shutdown") {
        await Bun.sleep(20);
        const recovered = await call("server/discover");
        expect(recovered.status).toBe(200);
        await recovered.text();
        await Bun.sleep(100);
      }
      expect(closed).toBe(opened);
    } finally {
      release();
      await streaming.stop();
    }
  });
}
