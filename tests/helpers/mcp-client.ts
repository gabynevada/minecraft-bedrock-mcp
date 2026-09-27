/**
 * Minimal Streamable-HTTP MCP client for integration tests.
 *
 * Deliberately a thin raw-JSON-RPC client (same technique as
 * `tests/mcp-http.test.ts`) rather than the SDK client transport: it keeps the
 * test stack dependency-free and makes the wire exchange easy to assert on.
 *
 * Handles the bits the SDK normally hides: bearer auth, the initialize
 * handshake + `notifications/initialized`, the session-id header, and the
 * fact that StreamableHTTPServerTransport may answer with either a plain JSON
 * body or an SSE frame depending on negotiated Accept.
 */

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function parseRpc(raw: string): JsonRpcResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as JsonRpcResponse;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const m = line.match(/^data:\s?(.*)$/);
    if (m && m[1]) return JSON.parse(m[1]) as JsonRpcResponse;
  }
  throw new Error(`Could not parse RPC response from: ${raw}`);
}

export interface ToolCallOutcome {
  /** Concatenated text content of the tool response. */
  text: string;
  /** True when the MCP result is flagged isError (or the RPC itself failed). */
  isError: boolean;
  /** Image content blocks (base64 data + mime type), in order. */
  images: Array<{ data: string; mimeType: string }>;
  /** The raw JSON-RPC result for deeper assertions. */
  raw: JsonRpcResponse;
}

export class McpTestClient {
  private readonly url: string;
  private readonly token: string;
  private readonly host: string;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(
    baseUrl: string,
    token: string,
    private readonly agentId?: string,
    path = "/mcp"
  ) {
    const u = new URL(path, baseUrl);
    this.url = u.toString();
    this.token = token;
    this.host = u.host;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: this.host,
      Authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) h["Mcp-Session-Id"] = this.sessionId;
    if (this.agentId) h["X-MCP-Agent-Id"] = this.agentId;
    return h;
  }

  /** Initialize handshake; captures the session id. */
  async initialize(): Promise<void> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "integration-test-client", version: "1.0.0" },
        },
      }),
    });
    if (res.status !== 200) {
      throw new Error(
        `initialize failed: HTTP ${res.status} ${await res.text()}`
      );
    }
    const sid = res.headers.get("mcp-session-id");
    if (!sid) throw new Error("initialize returned no Mcp-Session-Id");
    this.sessionId = sid;
    await res.text();
    await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
  }

  async listToolDefinitions(): Promise<
    Array<{ name: string; inputSchema: Record<string, unknown> }>
  > {
    const rpc = await this.rpc("tools/list", {});
    return (
      (rpc.result?.["tools"] as Array<{
        name: string;
        inputSchema: Record<string, unknown>;
      }>) ?? []
    );
  }
  /** List registered tool names. */
  async listTools(): Promise<string[]> {
    const rpc = await this.rpc("tools/list", {});
    const tools = (rpc.result?.["tools"] as Array<{ name: string }>) ?? [];
    return tools.map((t) => t.name);
  }

  /** Call a tool and return its (text) outcome. */
  async callTool(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<ToolCallOutcome> {
    const rpc = await this.rpc("tools/call", { name, arguments: args });
    if (rpc.error) {
      return {
        text: rpc.error.message,
        isError: true,
        images: [],
        raw: rpc,
      };
    }
    const content =
      (rpc.result?.["content"] as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>) ?? [];
    const text = content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    const flagged = rpc.result?.["isError"] === true;
    const images = content
      .filter((c) => c.type === "image")
      .map((c) => ({ data: c.data ?? "", mimeType: c.mimeType ?? "" }));
    return {
      text,
      isError: flagged,
      images,
      raw: rpc,
    };
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>
  ): Promise<JsonRpcResponse> {
    if (!this.sessionId) {
      throw new Error("call initialize() before issuing RPCs");
    }
    const res = await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      }),
    });
    const text = await res.text();
    if (res.status !== 200) {
      throw new Error(`${method} failed: HTTP ${res.status} ${text}`);
    }
    return parseRpc(text);
  }

  /** Explicit session teardown (DELETE). Best-effort. */
  async close(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await fetch(this.url, { method: "DELETE", headers: this.headers() });
    } catch {
      // server already stopped
    }
    this.sessionId = undefined;
  }
}
