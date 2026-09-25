/**
 * Integration tests for the Streamable HTTP MCP transport (Phase 5).
 *
 * These tests drive a real `McpHttpServer` on an ephemeral high port with a
 * trivial `registerTools` callback that registers ONE echo tool — no
 * Minecraft, no Docker, no PackBridge. They verify:
 *   - the auth gate (401 + WWW-Authenticate header, RFC 6750 plain bearer),
 *   - the initialize handshake (JSON or SSE framed),
 *   - per-session McpServer isolation with a shared backend counter,
 *   - explicit DELETE teardown and stale/unknown session rejection,
 *   - unknown-path 404.
 *
 * Everything is hermetic: localhost only, server always stopped in afterAll.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpHttpServer } from "../src/transport/mcp-http.js";

// Use a port that won't collide with a running server or pack-bridge tests.
const TEST_PORT = 9931;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const MCP_URL = `${BASE}/mcp`;
const TOKEN = "test-secret-token";

// Shared backend state: every per-session McpServer registers a tool that
// mutates this single counter, demonstrating the shared-world model
// (independent sessions, one shared backend).
let echoCallCount = 0;

function registerEchoTool(server: McpServer): void {
  server.registerTool(
    "echo",
    {
      title: "Echo",
      description: "Echo back the provided text.",
      inputSchema: { text: z.string().describe("Text to echo back") },
    },
    ({ text }: { text: string }) => {
      echoCallCount += 1;
      return {
        content: [
          { type: "text" as const, text: `echo:${text}#${echoCallCount}` },
        ],
      };
    }
  );
}

// ─── SSE / JSON response parsing ─────────────────────────────────────────────

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/**
 * The SDK's StreamableHTTPServerTransport answers a POST either with a plain
 * JSON body or with an SSE stream (`event: message\ndata: {...}\n\n`),
 * depending on the negotiated Accept header. Parse both robustly: pull the
 * first `data:` line's JSON if it looks like SSE, otherwise JSON.parse whole.
 */
function parseRpc(raw: string): JsonRpcResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as JsonRpcResponse;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const m = line.match(/^data:\s?(.*)$/);
    if (m && m[1]) {
      return JSON.parse(m[1]) as JsonRpcResponse;
    }
  }
  throw new Error(`Could not parse RPC response from: ${raw}`);
}

interface RpcOptions {
  token?: string | null;
  sessionId?: string;
  host?: string;
}

function headersFor(opts: RpcOptions): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: opts.host ?? `127.0.0.1:${TEST_PORT}`,
  };
  if (opts.token !== null) {
    h["Authorization"] = `Bearer ${opts.token ?? TOKEN}`;
  }
  if (opts.sessionId) h["Mcp-Session-Id"] = opts.sessionId;
  return h;
}

async function rpcPost(
  body: unknown,
  opts: RpcOptions = {}
): Promise<{ res: Response; rpc: JsonRpcResponse | null; sessionId?: string }> {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: headersFor(opts),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const sessionId = res.headers.get("mcp-session-id") ?? undefined;
  let rpc: JsonRpcResponse | null = null;
  if (text.length > 0) {
    try {
      rpc = parseRpc(text);
    } catch {
      rpc = null;
    }
  }
  return { res, rpc, ...(sessionId ? { sessionId } : {}) };
}

const INIT_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
};

/** Full initialize handshake → returns the new session id. */
async function initialize(): Promise<{
  sessionId: string;
  rpc: JsonRpcResponse;
}> {
  const { res, rpc, sessionId } = await rpcPost(INIT_BODY);
  expect(res.status).toBe(200);
  expect(rpc).not.toBeNull();
  expect(sessionId).toBeDefined();
  // Per spec the client must send `notifications/initialized` before use.
  await fetch(MCP_URL, {
    method: "POST",
    headers: headersFor({ sessionId: sessionId! }),
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  });
  return { sessionId: sessionId!, rpc: rpc! };
}

// ─── Setup ────────────────────────────────────────────────────────────────────

let server: McpHttpServer;

beforeAll(() => {
  server = new McpHttpServer({
    port: TEST_PORT,
    token: TOKEN,
    registerTools: registerEchoTool,
  });
  server.start();
});

afterAll(async () => {
  await server.stop();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("McpHttpServer Streamable HTTP transport", () => {
  test("401 without any Authorization header (WWW-Authenticate present)", async () => {
    const { res, rpc } = await rpcPost(INIT_BODY, { token: null });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).not.toBeNull();
    expect(wwwAuth!.startsWith("Bearer")).toBe(true);
    // No header sent → invalid_request.
    expect(wwwAuth).toContain('error="invalid_request"');
    expect(rpc?.error?.message).toBe("Unauthorized");
  });

  test("401 with a wrong bearer token (WWW-Authenticate present)", async () => {
    const { res } = await rpcPost(INIT_BODY, { token: "not-the-token" });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).not.toBeNull();
    expect(wwwAuth!.startsWith("Bearer")).toBe(true);
    // Header present but wrong → invalid_token.
    expect(wwwAuth).toContain('error="invalid_token"');
  });

  test("successful initialize with the correct token returns serverInfo", async () => {
    const { sessionId, rpc } = await initialize();
    expect(sessionId.length).toBeGreaterThan(0);
    expect(rpc.result).toBeDefined();
    const serverInfo = rpc.result?.["serverInfo"] as
      | { name?: string }
      | undefined;
    expect(serverInfo).toBeDefined();
    expect(serverInfo?.name).toBe("minecraft-bedrock-pack-mcp");
  });

  test("two concurrent sessions are distinct and share the backend counter", async () => {
    const a = await initialize();
    const b = await initialize();
    expect(a.sessionId).not.toBe(b.sessionId);

    const before = echoCallCount;

    const callA = await rpcPost(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "from-A" } },
      },
      { sessionId: a.sessionId }
    );
    const callB = await rpcPost(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "from-B" } },
      },
      { sessionId: b.sessionId }
    );

    expect(callA.res.status).toBe(200);
    expect(callB.res.status).toBe(200);

    const textA = (
      callA.rpc?.result?.["content"] as Array<{ text: string }> | undefined
    )?.[0]?.text;
    const textB = (
      callB.rpc?.result?.["content"] as Array<{ text: string }> | undefined
    )?.[0]?.text;

    // Each session routed to its own McpServer but the SAME shared tool body.
    expect(textA).toContain("echo:from-A");
    expect(textB).toContain("echo:from-B");
    // Both calls funnelled into the single shared counter.
    expect(echoCallCount).toBe(before + 2);
  });

  test("DELETE tears down a session; stale id is then rejected", async () => {
    const { sessionId } = await initialize();

    const del = await fetch(MCP_URL, {
      method: "DELETE",
      headers: headersFor({ sessionId }),
    });
    // 200 or 204 are both acceptable "success" for a DELETE.
    expect(del.status < 300).toBe(true);

    // A subsequent non-initialize POST with the stale id must be rejected.
    const stale = await rpcPost(
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/list",
        params: {},
      },
      { sessionId }
    );
    expect(stale.res.status).toBe(404);
    expect(stale.rpc?.error).toBeDefined();
  });

  test("unknown session id on a non-initialize POST is rejected", async () => {
    const { res, rpc } = await rpcPost(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/list",
        params: {},
      },
      { sessionId: "does-not-exist-0000" }
    );
    expect(res.status).toBe(404);
    expect(rpc?.error).toBeDefined();
  });

  test("unknown session id on an initialize POST is rejected", async () => {
    const { res, rpc } = await rpcPost(INIT_BODY, {
      sessionId: "stale-session-0000",
    });
    expect(res.status).toBe(404);
    expect(rpc?.error).toBeDefined();
  });

  test("unknown session id on a GET is rejected", async () => {
    const res = await fetch(MCP_URL, {
      method: "GET",
      headers: headersFor({ sessionId: "ghost-session-1234" }),
    });
    expect(res.status).toBe(404);
  });

  test("unknown path returns 404", async () => {
    const res = await fetch(`${BASE}/something-else`, {
      method: "GET",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(404);
  });
});

// ─── Idle-session reaper ──────────────────────────────────────────────────────
//
// A dedicated server on its own port with a tiny idle TTL so the reaper fires
// within the test. Verifies (a) an idle session is terminated (its id is then
// rejected with 404) and (b) an active session is kept alive (lastActivity is touched
// on every routed request, so it survives across several TTL windows).

const REAP_PORT = 9932;
const REAP_URL = `http://127.0.0.1:${REAP_PORT}/mcp`;
const REAP_IDLE_MS = 250;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

function reapHeaders(sessionId?: string): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: `127.0.0.1:${REAP_PORT}`,
    Authorization: `Bearer ${TOKEN}`,
  };
  if (sessionId) h["Mcp-Session-Id"] = sessionId;
  return h;
}

async function reapInit(): Promise<string> {
  const res = await fetch(REAP_URL, {
    method: "POST",
    headers: reapHeaders(),
    body: JSON.stringify(INIT_BODY),
  });
  expect(res.status).toBe(200);
  const sessionId = res.headers.get("mcp-session-id");
  expect(sessionId).not.toBeNull();
  await fetch(REAP_URL, {
    method: "POST",
    headers: reapHeaders(sessionId!),
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  });
  return sessionId!;
}

/** A cheap routed request used both to keep a session warm and to probe it. */
async function reapPing(sessionId: string): Promise<Response> {
  return fetch(REAP_URL, {
    method: "POST",
    headers: reapHeaders(sessionId),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
}

describe("McpHttpServer idle-session reaper", () => {
  let reapServer: McpHttpServer;

  beforeAll(() => {
    reapServer = new McpHttpServer({
      port: REAP_PORT,
      token: TOKEN,
      registerTools: registerEchoTool,
      idleTimeoutMs: REAP_IDLE_MS,
      sweepIntervalMs: 50,
    });
    reapServer.start();
  });

  afterAll(async () => {
    await reapServer.stop();
  });

  test("an idle session is reaped and its id is then rejected", async () => {
    const sessionId = await reapInit();

    // While warm, the session id is valid.
    const warm = await reapPing(sessionId);
    expect(warm.status).toBe(200);

    // Idle past the TTL plus a couple of sweep intervals.
    await sleep(REAP_IDLE_MS + 300);

    const stale = await reapPing(sessionId);
    const body = await stale.text();
    expect(stale.status).toBe(404);
    expect(body).toContain("Unknown or expired session id");
  });

  test("an actively used session is NOT reaped across TTL windows", async () => {
    const sessionId = await reapInit();

    // Keep it warm with traffic more frequent than the TTL, for longer than
    // the TTL — the reaper must never collect it while it stays active.
    for (let i = 0; i < 6; i++) {
      await sleep(Math.floor(REAP_IDLE_MS / 2));
      const ping = await reapPing(sessionId);
      expect(ping.status).toBe(200);
    }
  });
});

describe("McpHttpServer allowed host expansion", () => {
  let lanServer: McpHttpServer;

  beforeAll(() => {
    lanServer = new McpHttpServer({
      port: 9932,
      token: TOKEN,
      allowedHosts: ["192.168.1.*"],
      registerTools: registerEchoTool,
    });
    lanServer.start();
  });

  afterAll(async () => {
    await lanServer.stop();
  });

  test("accepts Host headers from a configured /24 wildcard", async () => {
    const res = await fetch("http://127.0.0.1:9932/mcp", {
      method: "POST",
      headers: {
        ...headersFor({ host: "192.168.1.13:9932" }),
        Authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify(INIT_BODY),
    });

    expect(res.status).toBe(200);
  });
});
