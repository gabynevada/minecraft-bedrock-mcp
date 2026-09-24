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
 *   - one fresh `McpServer` with the full tool set registered on it.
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

/** Default idle TTL: a session with no requests for this long goes dormant. */
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Dormant sessions (transport closed, ID kept) are purged after this long. */
const DORMANT_PURGE_MS = 7 * 24 * 60 * 60_000; // 7 days

/** Default interval between idle-session sweeps. */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

const MCP_PATH = "/mcp";

// ─── Public API ───────────────────────────────────────────────────────────────

export interface McpHttpServerOptions {
  /** TCP port to listen on. */
  port: number;
  /** Shared bearer token; every /mcp request must send `Authorization: Bearer <token>`. */
  token: string;
  /**
   * Injected callback. Invoked once per NEW session with a fresh `McpServer`.
   * The implementation (server-pack.ts) must register the full tool set on it,
   * delegating to the shared tool instances + shared PackBridge.
   */
  registerTools: (server: McpServer) => void;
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
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  /** Epoch ms of the last request routed to this session; drives reaping. */
  lastActivity: number;
  /** Idempotent teardown: deletes the map entry and closes the McpServer. */
  close: (reason: string) => void;
  /**
   * When true the transport+server have been torn down but the map entry is
   * kept so the client can transparently resurrect the session using the same
   * session ID on its next request.
   */
  dormant?: boolean;
}

export class McpHttpServer {
  private readonly port: number;
  private readonly token: string;
  private readonly registerTools: (server: McpServer) => void;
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
    this.registerTools = opts.registerTools;
    // The SDK's DNS-rebinding check matches the *full* Host header, which
    // includes the port (e.g. "localhost:8060"). Accept both the bare host
    // and the host:port form for every allowed host so a client connecting
    // to http://<host>:<port>/mcp is not rejected.
    const baseHosts = [...DEFAULT_ALLOWED_HOSTS, ...(opts.allowedHosts ?? [])];
    this.allowedHosts = [
      ...new Set(
        baseHosts.flatMap((h) =>
          h.includes(":") ? [h] : [h, `${h}:${opts.port}`]
        )
      ),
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
    for (const session of [...this.sessions.values()]) {
      session.close("server stopping");
    }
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

    // Path-prefix match so query strings on /mcp still route correctly.
    const path = url.split("?")[0] ?? "/";
    if (path !== MCP_PATH) {
      this.sendJson(res, 404, {
        jsonrpc: "2.0",
        error: { code: -32601, message: "Not found" },
        id: null,
      });
      return;
    }

    if (!this.isAuthorized(req)) {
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

    try {
      if (method === "POST") {
        await this.handlePost(req, res);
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
    res: ServerResponse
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
        // Completely unknown ID — stale from a previous server restart, etc.
        // If the client is trying to re-initialize, let it through as fresh.
        if (isInitializeRequest(body)) {
          console.error(
            `Stale session ${sessionId}: accepting re-initialize as fresh connect`
          );
          await this.createSession(req, res, body);
          return;
        }
        this.sendJson(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32600, message: "Unknown or expired session id" },
          id: null,
        });
        return;
      }
      // Dormant session (transport was reaped but ID kept) → resurrect it.
      if (session.dormant) {
        await this.resurrectSession(sessionId, req, res, body);
        return;
      }
      session.lastActivity = Date.now();
      await session.transport.handleRequest(req, res, body);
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

    await this.createSession(req, res, body);
  }

  private async createSession(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown
  ): Promise<void> {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: this.allowedHosts,
      ...(this.allowedOrigins ? { allowedOrigins: this.allowedOrigins } : {}),
      onsessioninitialized: (sid: string) => {
        this.sessions.set(sid, {
          transport,
          server,
          lastActivity: Date.now(),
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
    this.registerTools(server);

    // Single idempotent teardown for this session. The SDK's `connect()`
    // wraps our `transport.onclose`, and `server.close()` calls
    // `transport.close()` which fires `onclose` again — without the `closed`
    // guard that recursed infinitely (RangeError: Maximum call stack size
    // exceeded). The guard makes the re-entry a no-op so close resolves once.
    let closed = false;
    const teardown = (reason: string): void => {
      if (closed) return;
      closed = true;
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
      this.sendJson(res, 400, {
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
      this.sendJson(res, 400, {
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
   * Transitions idle sessions to *dormant* mode: the transport + McpServer are
   * torn down (freeing resources) but the session ID stays in the map so the
   * client can transparently resurrect the session on its next request without
   * ever seeing an error. Fully purges dormant entries after DORMANT_PURGE_MS.
   */
  private reapIdleSessions(): void {
    const now = Date.now();
    for (const [id, session] of [...this.sessions]) {
      const idleMs = now - session.lastActivity;
      if (session.dormant) {
        // Already dormant — purge once the dormant TTL has elapsed.
        if (idleMs > DORMANT_PURGE_MS) {
          console.error(
            `Purging dormant session ${id} (dormant ${Math.round(idleMs / 1000)}s)`
          );
          this.sessions.delete(id);
        }
        continue;
      }
      if (idleMs <= this.idleTimeoutMs) continue;
      // Tear down the transport + server but keep the ID for resurrection.
      console.error(
        `Session ${id} idle ${Math.round(idleMs / 1000)}s — entering dormant mode`
      );
      session.dormant = true;
      void session.server.close().catch((err: unknown) => {
        console.error(
          `Error closing McpServer for dormant ${id}: ${String(err)}`
        );
      });
    }
  }

  // ── Session resurrection ───────────────────────────────────────────────────

  /**
   * Transparently resurrects a dormant session.
   *
   * A new transport + McpServer pair is created under the *same session ID* the
   * client already holds, so the client never needs to re-initialize. A
   * synthetic `initialize` message is dispatched internally (absorbed into a
   * null response) to satisfy the SDK's session handshake, then the real
   * request is forwarded to the freshly bootstrapped session.
   */
  private async resurrectSession(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown
  ): Promise<void> {
    console.error(`Resurrecting dormant session ${sessionId}`);

    const transport = new StreamableHTTPServerTransport({
      // Reuse the exact same ID so the client's stored session ID stays valid.
      sessionIdGenerator: () => sessionId,
      enableDnsRebindingProtection: true,
      allowedHosts: this.allowedHosts,
      ...(this.allowedOrigins ? { allowedOrigins: this.allowedOrigins } : {}),
      onsessioninitialized: (sid: string) => {
        this.sessions.set(sid, {
          transport,
          server,
          lastActivity: Date.now(),
          close: teardown,
        });
        console.error(`Session resurrected: ${sid}`);
      },
    });

    const server = new McpServer(
      { name: "minecraft-bedrock-pack-mcp", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    this.registerTools(server);

    let closed = false;
    const teardown = (reason: string): void => {
      if (closed) return;
      closed = true;
      this.sessions.delete(sessionId);
      console.error(`Resurrected session closed: ${sessionId} — ${reason}`);
      void server.close().catch((err: unknown) => {
        console.error(
          `Error closing McpServer for ${sessionId}: ${String(err)}`
        );
      });
    };
    transport.onclose = (): void => teardown("transport onclose");

    await server.connect(transport as unknown as Transport);

    // Bootstrap the transport with a synthetic initialize so it considers
    // itself properly initialized before we forward the real request.
    const syntheticInit = {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "session-resurrection", version: "1.0.0" },
      },
    };
    await transport.handleRequest(req, this.nullResponse(), syntheticInit);

    // Forward the real request to the now-live session.
    const session = this.sessions.get(sessionId);
    if (!session || session.dormant) {
      this.sendJson(res, 503, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Session resurrection failed" },
        id: null,
      });
      return;
    }
    session.lastActivity = Date.now();
    await session.transport.handleRequest(req, res, body);
  }

  /**
   * Returns a minimal no-op ServerResponse used to absorb the synthetic
   * initialize response during session resurrection.
   */
  private nullResponse(): ServerResponse {
    const noop = (): unknown => nres;
    const nres = {
      headersSent: false,
      finished: false,
      statusCode: 200,
      writeHead: noop,
      setHeader: noop,
      removeHeader: noop,
      getHeader: () => undefined,
      hasHeader: () => false,
      getHeaders: () => ({}),
      write: () => true,
      end: noop,
      on: noop,
      once: noop,
      off: noop,
      emit: () => false,
      socket: null,
      writableEnded: false,
      writableFinished: false,
    } as unknown as ServerResponse;
    return nres;
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private isAuthorized(req: IncomingMessage): boolean {
    const header = req.headers["authorization"];
    if (typeof header !== "string") return false;
    const prefix = "Bearer ";
    if (!header.startsWith(prefix)) return false;
    const presented = header.slice(prefix.length);
    return timingSafeEqualStr(presented, this.token);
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
