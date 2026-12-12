import { randomUUID } from "node:crypto";
/** Raw modern MCP client used to assert the wire format in integration tests. */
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
  private connected = false;
  private readonly controllerId = randomUUID();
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

  private headers(
    method: string,
    params: Record<string, unknown> = {}
  ): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: this.host,
      Authorization: `Bearer ${this.token}`,
    };
    h["MCP-Protocol-Version"] = "2026-07-28";
    h["Mcp-Method"] = method;
    h["X-MCP-Controller-Id"] = this.controllerId;
    if (typeof params["name"] === "string") h["Mcp-Name"] = params["name"];
    else if (typeof params["uri"] === "string") h["Mcp-Name"] = params["uri"];
    if (this.agentId) h["X-MCP-Agent-Id"] = this.agentId;
    return h;
  }

  /** Discover capabilities; modern MCP has no initialize handshake. */
  async connect(): Promise<void> {
    this.connected = true;
    await this.rpc("server/discover", {});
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

  async readResource(uri: string): Promise<JsonRpcResponse> {
    return this.rpc("resources/read", { uri });
  }

  async listResourceTemplates(): Promise<JsonRpcResponse> {
    return this.rpc("resources/templates/list", {});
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
    if (!this.connected) {
      throw new Error("call connect() before issuing RPCs");
    }
    const res = await fetch(this.url, {
      method: "POST",
      headers: this.headers(method, params),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "integration-test-client",
              version: "2.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await res.text();
    if (res.status !== 200) {
      throw new Error(`${method} failed: HTTP ${res.status} ${text}`);
    }
    return parseRpc(text);
  }

  /** Release this application's gameplay leases; there is no HTTP session DELETE. */
  async close(): Promise<void> {
    if (!this.connected) return;
    try {
      if (new URL(this.url).pathname === "/mcp/player")
        await this.callTool("release");
      else await this.callTool("agent", { action: "release" });
    } catch {
      // Server already stopped; controller idle timeout/pack watchdog cleans up.
    }
    this.connected = false;
  }
}
