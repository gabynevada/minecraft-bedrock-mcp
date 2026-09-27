import { z } from "zod";
import type { AgentContext } from "../agent/context.js";
/**
 * mcp-http.ts — Streamable HTTP MCP transport with a multi-session manager.
 *
 * This replaces the single stdio transport so that MULTIPLE AI agents can
 * connect concurrently and collaboratively drive ONE shared Minecraft world.
 *
 * ── Shared-world model ──────────────────────────────────────────────────────
 *
 * Each connecting client gets its own independent MCP session:
 *   - one `StreamableHTTPServerTransport` (keyed by an `Mcp-Session-Id`), and
 *   - one fresh `McpServer` with its authenticated role's tool set.
 *
 * All those per-session `McpServer` instances funnel into the SAME shared
 * `PackBridge` singleton (constructed once in server-pack.ts and closed over by
 * the injected `registerTools` callback). The bridge owns the only connection
 * to the behavior pack running in BDS.
 *
 * Concurrency safety comes from the bridge itself: every tool invocation, no
 * matter which session issued it, enqueues a `Task` with a unique id onto the
 * bridge's single task queue. The pack drains that queue and POSTs results back
 * correlated strictly by task id, so requests from different agents interleave
 * safely without any cross-session state in this transport layer. This module
 * therefore only manages session lifecycle (create / route / tear down) and
 * never touches world state directly.
 *
 * Usage (from server-pack.ts):
 *   const http = new McpHttpServer({
 *     port: 8060,
 *     token: process.env.MCP_TOKEN ?? "",
 *     registerTools: (mcp) => registerAllTools(mcp, sharedBridge),
 *   });
 *   http.start();
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

// ─── Configuration ────────────────────────────────────────────────────────────

/** Hard cap on concurrent sessions; further inits get HTTP 503. */
const MAX_SESSIONS = 32;

/** Default hosts permitted by DNS-rebinding protection. */
const DEFAULT_ALLOWED_HOSTS: string[] = ["127.0.0.1", "localhost"];

/** Default idle TTL: a session with no requests for this long is terminated. */
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Default interval between idle-session sweeps. */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

const MCP_PATH = "/mcp";
const AGENT_PATH = "/mcp/agent";
const credentialSchema = z.record(
  z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  z
    .object({
      token: z.string().min(1),
      max_agents: z.number().int().min(1).max(64).default(4),
      spawn: z
        .object({
          x: z.number().finite(),
          y: z.number().finite(),
          z: z.number().finite(),
        })
        .strict()
        .optional(),
    })
    .strict()
);
export type AgentCredentials = z.input<typeof credentialSchema>;

function expandAllowedHost(host: string, port: number): string[] {
  const trimmed = host.trim();
  if (!trimmed) return [];

  const cidr24 = trimmed.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.0\/24$/);
  const wildcard24 = trimmed.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\*$/);
  const match = cidr24 ?? wildcard24;
  if (match) {
    const [, a, b, c] = match;
    if (!a || !b || !c) return [];
    const octets = [a, b, c].map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return [];
    return Array.from({ length: 254 }, (_, i) => {
      const ip = `${octets[0]}.${octets[1]}.${octets[2]}.${i + 1}`;
      return [ip, `${ip}:${port}`];
    }).flat();
  }

  return trimmed.includes(":") ? [trimmed] : [trimmed, `${trimmed}:${port}`];
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface McpHttpServerOptions {
  /** TCP port to listen on. */
  port: number;
  /** Shared bearer token; every /mcp request must send `Authorization: Bearer <token>`. */
  token: string;
  agentCredentials?: AgentCredentials;
  /**
   * Injected callback. Invoked once per NEW session with a fresh `McpServer`.
   * The implementation (server-pack.ts) registers the role-appropriate tool set,
   * delegating to the shared tool instances + shared PackBridge.
   */
  registerTools: (server: McpServer, context: AgentContext) => void;
  onInitialized?: (context: AgentContext) => void;
  onClosed?: (context: AgentContext) => Promise<void>;
  /** Extra hostnames allowed in addition to 127.0.0.1 / localhost. */
  allowedHosts?: string[];
  /** Allowed `Origin` header values for DNS-rebinding protection. */
  allowedOrigins?: string[];
  /**
   * Reap a session after it has had no requests for this many ms. A client
   * that goes away without sending DELETE (process killed, network drop)
   * otherwise pins its transport + McpServer until the MAX_SESSIONS cap is
   * hit. Set <= 0 to disable reaping. Default 600000 (10 min).
   */
  idleTimeoutMs?: number;
  /** Interval between idle-session sweeps. Default 60000 (1 min). */
  sweepIntervalMs?: number;
}

interface Session {
  access: NonNullable<AgentContext["access"]>;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  /** Epoch ms of the last request routed to this session; drives reaping. */
  lastActivity: number;
  activeRequests: number;
  /** Idempotent teardown: deletes the map entry and closes the McpServer. */
  close: (reason: string) => void;
}

export class McpHttpServer {
  private readonly port: number;
  private readonly token: string;
  private readonly credentials: z.output<typeof credentialSchema>;
  private readonly registerTools: (
    server: McpServer,
    context: AgentContext
  ) => void;
  private readonly onInitialized: ((context: AgentContext) => void) | undefined;
  private readonly onClosed:
    | ((context: AgentContext) => Promise<void>)
    | undefined;
  private readonly closing = new Set<Promise<void>>();
  private readonly allowedHosts: string[];
  private readonly allowedOrigins: string[] | undefined;
  private readonly idleTimeoutMs: number;
  private readonly sweepIntervalMs: number;

  private readonly sessions = new Map<string, Session>();
  private httpServer: ReturnType<typeof createServer> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: McpHttpServerOptions) {
    this.port = opts.port;
    this.token = opts.token;
    this.credentials = credentialSchema.parse(opts.agentCredentials ?? {});
    const tokens = [
      opts.token,
      ...Object.values(this.credentials).map((c) => c.token),
    ];
    if (tokens.some((t) => !t.trim()) || new Set(tokens).size !== tokens.length)
      throw new Error("MCP credentials must be nonempty and distinct");
    this.registerTools = opts.registerTools;
    this.onInitialized = opts.onInitialized;
    this.onClosed = opts.onClosed;
    // The SDK's DNS-rebinding check matches the *full* Host header, which
    // includes the port (e.g. "localhost:8060"). Accept both the bare host
    // and the host:port form for every allowed host. For a trusted LAN, allow
    // compact /24 forms such as "192.168.1.*" or "192.168.1.0/24".
    const baseHosts = [...DEFAULT_ALLOWED_HOSTS, ...(opts.allowedHosts ?? [])];
    this.allowedHosts = [
      ...new Set(baseHosts.flatMap((h) => expandAllowedHost(h, opts.port))),
    ];
    this.allowedOrigins = opts.allowedOrigins;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  start(): void {
    this.httpServer = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.httpServer.listen(this.port, () => {
      console.error(
        `MCP Streamable HTTP server listening on http://127.0.0.1:${this.port}${MCP_PATH}`
      );
    });
    if (this.idleTimeoutMs > 0) {
      this.sweepTimer = setInterval(() => {
        this.reapIdleSessions();
      }, this.sweepIntervalMs);
      // Don't let the reaper alone keep the event loop alive.
      this.sweepTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    // Snapshot: each close() mutates the sessions map.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const session of [...this.sessions.values()]) {
      session.close("server stopping");
    }
    await Promise.all(this.closing);
    await new Promise<void>((resolve) => {
      if (!this.httpServer) {
        resolve();
        return;
      }
      this.httpServer.close(() => resolve());
    });
    this.httpServer = null;
  }

  // ── Request routing ────────────────────────────────────────────────────────

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    // Match exact endpoint paths while permitting query strings.
    const path = url.split("?")[0] ?? "/";
    if (path !== MCP_PATH && path !== AGENT_PATH) {
      this.sendJson(res, 404, {
        jsonrpc: "2.0",
        error: { code: -32601, message: "Not found" },
        id: null,
      });
      return;
    }

    const access = this.authenticate(req, path);
    if (!access) {
      const remote = req.socket.remoteAddress ?? "unknown";
      console.error(`Auth failure: rejected /mcp request from ${remote}`);
      // Advertise plain bearer auth (RFC 6750) so MCP clients report a clean
      // "unauthorized" instead of starting an OAuth discovery cascade (which
      // surfaces as a confusing ZodError/404). Distinguish a missing header
      // (invalid_request) from a present-but-wrong token (invalid_token).
      const hasAuthHeader = typeof req.headers["authorization"] === "string";
      const authError = hasAuthHeader ? "invalid_token" : "invalid_request";
      res.setHeader(
        "WWW-Authenticate",
        `Bearer realm="minecraft-bedrock-mcp", error="${authError}"`
      );
      this.sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized" },
        id: null,
      });
      return;
    }

    const sid = this.sessionHeader(req);
    const existing = sid ? this.sessions.get(sid) : undefined;
    if (
      existing &&
      (existing.access.role !== access.role ||
        existing.access.principal !== access.principal)
    ) {
      this.sendJson(res, 403, {
        error: "Session belongs to another credential or endpoint",
      });
      return;
    }
    try {
      if (method === "POST") {
        await this.handlePost(req, res, access);
        return;
      }
      if (method === "GET") {
        this.handleSessionScoped(req, res);
        return;
      }
      if (method === "DELETE") {
        await this.handleDelete(req, res);
        return;
      }
      this.sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Method not allowed" },
        id: null,
      });
    } catch (err) {
      console.error(`Unhandled /mcp error: ${String(err)}`);
      if (!res.headersSent) {
        this.sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  }

  // ── POST: initialize (new session) or route to existing session ────────────

  private async handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    access: NonNullable<AgentContext["access"]>
  ): Promise<void> {
    const sessionId = this.sessionHeader(req);

    let body: unknown;
    try {
      body = await this.readBody(req);
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error: invalid JSON body" },
        id: null,
      });
      return;
    }

    // Existing session → route straight to its transport.
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session) {
        // Completely unknown ID — stale from a previous server restart,
        // explicit DELETE, idle timeout, etc. Per Streamable HTTP, clients
        // should respond to 404 by initializing a fresh session without this
        // stale session header.
        this.sendJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32600, message: "Unknown or expired session id" },
          id: null,
        });
        return;
      }
      session.lastActivity = Date.now();
      session.activeRequests++;
      try {
        await session.transport.handleRequest(req, res, body);
      } finally {
        session.activeRequests--;
        session.lastActivity = Date.now();
      }
      return;
    }

    // No session id → only an initialize request may create one.
    if (!isInitializeRequest(body)) {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        error: {
          code: -32600,
          message:
            "Bad Request: no Mcp-Session-Id and not an initialize request",
        },
        id: null,
      });
      return;
    }

    if (this.sessions.size >= MAX_SESSIONS) {
      console.error(
        `Session cap reached (${MAX_SESSIONS}); rejecting new initialize request`
      );
      this.sendJson(res, 503, {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: `Too many concurrent sessions (max ${MAX_SESSIONS})`,
        },
        id: null,
      });
      return;
    }

    await this.createSession(req, res, body, access);
  }

  private async createSession(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    access: NonNullable<AgentContext["access"]>
  ): Promise<void> {
    const header = req.headers["x-mcp-agent-id"];
    if (
      header !== undefined &&
      (typeof header !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(header))
    ) {
      this.sendJson(res, 400, { error: "Invalid X-MCP-Agent-Id" });
      return;
    }
    const context: AgentContext = {
      access,
      sessionKey: randomUUID(),
      agentId: typeof header === "string" ? header : randomUUID(),
      initialized: false,
      closed: false,
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: this.allowedHosts,
      ...(this.allowedOrigins ? { allowedOrigins: this.allowedOrigins } : {}),
      onsessioninitialized: (sid: string) => {
        this.sessions.set(sid, {
          access,
          transport,
          server,
          lastActivity: Date.now(),
          activeRequests: 0,
          close: teardown,
        });
        console.error(
          `Session created: ${sid} (active sessions: ${this.sessions.size})`
        );
      },
    });

    const server = new McpServer(
      { name: "minecraft-bedrock-pack-mcp", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    this.registerTools(server, context);
    server.server.oninitialized = () => {
      if (!context.closed && !context.initialized) {
        context.initialized = true;
        this.onInitialized?.(context);
      }
    };

    // Single idempotent teardown for this session. The SDK's `connect()`
    // wraps our `transport.onclose`, and `server.close()` calls
    // `transport.close()` which fires `onclose` again — without the `closed`
    // guard that recursed infinitely (RangeError: Maximum call stack size
    // exceeded). The guard makes the re-entry a no-op so close resolves once.
    let closed = false;
    const teardown = (reason: string): void => {
      if (closed) return;
      closed = true;
      context.closed = true;
      if (context.initialized && this.onClosed) {
        const pending = this.onClosed(context).catch((e: unknown) =>
          console.error("Session cleanup failed", e)
        );
        this.closing.add(pending);
        void pending.finally(() => this.closing.delete(pending));
      }
      const sid = transport.sessionId;
      if (sid) this.sessions.delete(sid);
      console.error(
        `Session closed: ${sid ?? "(uninitialized)"} — ${reason} (active sessions: ${this.sessions.size})`
      );
      void server.close().catch((err: unknown) => {
        console.error(`Error closing McpServer for ${sid}: ${String(err)}`);
      });
    };

    transport.onclose = (): void => teardown("transport onclose");

    // The concrete transport's accessor types are `(() => void) | undefined`
    // while the `Transport` interface declares them as exact-optional, so under
    // `exactOptionalPropertyTypes` the structural check fails. The transport is
    // a valid Transport at runtime; narrow via the interface for the call.
    await server.connect(transport as unknown as Transport);
    await transport.handleRequest(req, res, body);
  }

  // ── GET: SSE stream for an existing session ────────────────────────────────

  private handleSessionScoped(req: IncomingMessage, res: ServerResponse): void {
    const sessionId = this.sessionHeader(req);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      this.sendJson(res, sessionId ? 404 : 400, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Unknown or missing session id" },
        id: null,
      });
      return;
    }
    session.lastActivity = Date.now();
    void session.transport.handleRequest(req, res);
  }

  // ── DELETE: explicit session teardown ──────────────────────────────────────

  private async handleDelete(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const sessionId = this.sessionHeader(req);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) {
      this.sendJson(res, sessionId ? 404 : 400, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Unknown or missing session id" },
        id: null,
      });
      return;
    }
    // Let the transport process the DELETE (it fires onclose → teardown);
    // call close() too so cleanup is guaranteed regardless of onclose timing.
    // teardown is idempotent, so the double path is safe.
    await session.transport.handleRequest(req, res);
    session.close("client DELETE");
  }

  // ── Idle-session reaper ────────────────────────────────────────────────────

  /**
   * Terminates idle sessions. MCP Streamable HTTP permits servers to terminate
   * sessions at any time; subsequent requests with that session ID receive 404
   * so clients know to initialize a fresh session.
   */
  private reapIdleSessions(): void {
    const now = Date.now();
    // Snapshot: close() mutates the sessions map.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const [id, session] of [...this.sessions]) {
      if (session.activeRequests > 0) continue;
      const idleMs = now - session.lastActivity;
      if (idleMs <= this.idleTimeoutMs) continue;
      console.error(
        `Session ${id} idle ${Math.round(idleMs / 1000)}s — terminating`
      );
      session.close("idle timeout");
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private authenticate(
    req: IncomingMessage,
    path: string
  ): NonNullable<AgentContext["access"]> | undefined {
    const header = req.headers["authorization"];
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return;
    const presented = header.slice(7);
    if (path === MCP_PATH) {
      if (timingSafeEqualStr(presented, this.token))
        return { role: "admin", principal: "admin" };
      return;
    }
    for (const [principal, credential] of Object.entries(this.credentials)) {
      if (timingSafeEqualStr(presented, credential.token))
        return {
          role: "agent",
          principal,
          maxAgents: credential.max_agents,
          ...(credential.spawn ? { spawn: credential.spawn } : {}),
        };
    }
    return undefined;
  }

  private sessionHeader(req: IncomingMessage): string | undefined {
    const raw = req.headers["mcp-session-id"];
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (Array.isArray(raw) && raw.length > 0) return raw[0];
    return undefined;
  }

  private readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw.length === 0) {
          resolve(undefined);
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
      req.on("error", reject);
    });
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    const payload = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }
}

/** Length-aware constant-time-ish string comparison. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
