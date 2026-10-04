import { PROJECT_VERSION } from "../version.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  toNodeHandler,
  type NodeIncomingMessageLike,
} from "@modelcontextprotocol/node";
import type { AgentContext } from "../agent/context.js";
import {
  httpLifecycleSchema,
  type HttpLifecycleOptions,
} from "./mcp-http-config.js";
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

export interface McpHttpServerOptions extends HttpLifecycleOptions {
  port: number;
  token: string;
  agentCredentials?: AgentCredentials;
  registerTools: (server: McpServer, context: AgentContext) => void;
  onControllerOpened?: (context: AgentContext) => void;
  onControllerClosed?: (context: AgentContext) => Promise<void>;
  allowedHosts?: string[];
  allowedOrigins?: string[];
}
interface Controller {
  context: AgentContext;
  activeRequests: number;
  lastActivity: number;
}

/** Modern MCP is stateless. Only application-level Minecraft controllers expire. */
export class McpHttpServer {
  private readonly credentials: z.output<typeof credentialSchema>;
  private readonly allowedHosts: string[];
  private readonly allowedOrigins: string[];
  private readonly lifecycle: z.output<typeof httpLifecycleSchema>;
  private readonly controllers = new Map<string, Controller>();
  private inFlight = 0;
  private readonly pendingControllers = new Map<string, number>();
  private readonly closing = new Set<Promise<void>>();
  private readonly request = new AsyncLocalStorage<{
    access: NonNullable<AgentContext["access"]>;
    controllerId: string;
    profileId: string;
    res: ServerResponse;
  }>();
  private readonly handler;
  private readonly nodeHandler;
  private httpServer: ReturnType<typeof createServer> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: McpHttpServerOptions) {
    this.credentials = credentialSchema.parse(opts.agentCredentials ?? {});
    const tokens = [
      opts.token,
      ...Object.values(this.credentials).map((c) => c.token),
    ];
    if (tokens.some((t) => !t.trim()) || new Set(tokens).size !== tokens.length)
      throw new Error("MCP credentials must be nonempty and distinct");
    this.allowedHosts = [
      ...new Set(
        ["localhost", "127.0.0.1", ...(opts.allowedHosts ?? [])].flatMap(
          (host) => expandAllowedHost(host, opts.port)
        )
      ),
    ];
    this.allowedOrigins =
      opts.allowedOrigins ??
      this.allowedHosts.flatMap((host) => [
        `http://${host}`,
        `https://${host}`,
      ]);
    this.lifecycle = httpLifecycleSchema.parse(opts);
    this.handler = createMcpHandler(
      () => {
        const request = this.request.getStore();
        if (!request) throw new Error("Missing authenticated request context");
        const key = JSON.stringify([
          request.access.role,
          request.access.principal,
          request.controllerId,
        ]);
        let controller = this.controllers.get(key);
        if (!controller) {
          const context: AgentContext = {
            access: request.access,
            controllerKey: randomUUID(),
            agentId: request.profileId,
            initialized: true,
            closed: false,
          };
          controller = { context, activeRequests: 0, lastActivity: Date.now() };
          const created = controller;
          context.releaseController = () => this.closeController(key, created);
          this.controllers.set(key, controller);
          this.opts.onControllerOpened?.(context);
        }
        controller.activeRequests++;
        controller.lastActivity = Date.now();
        const current = controller;
        let finished = false;
        const release = (): void => {
          if (finished) return;
          finished = true;
          request.res.off("finish", release);
          request.res.off("close", release);
          current.activeRequests--;
          current.lastActivity = Date.now();
        };
        request.res.once("finish", release);
        request.res.once("close", release);
        const server = new McpServer({
          name: "minecraft-bedrock-pack-mcp",
          version: PROJECT_VERSION,
        });
        this.opts.registerTools(server, current.context);
        return server;
      },
      { legacy: "reject", keepAliveMs: this.lifecycle.keepAliveMs }
    );
    this.nodeHandler = toNodeHandler(this.handler, {
      onerror: (error) => console.error("MCP request failed", error),
    });
  }

  start(): void {
    this.httpServer = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => {
        console.error("MCP request failed", error);
        if (!res.headersSent)
          this.sendJson(res, 500, { error: "Internal server error" });
        else res.destroy();
      });
    });
    this.httpServer.listen(this.opts.port, () => {
      console.error(
        `MCP 2026-07-28 listening on port ${this.opts.port} (POST /mcp, /mcp/agent)`
      );
    });
    this.sweepTimer = setInterval(
      () => this.reapControllers(),
      this.lifecycle.sweepIntervalMs
    );
    this.sweepTimer.unref();
  }

  private closeController(key: string, controller: Controller): Promise<void> {
    if (this.controllers.get(key) !== controller) return Promise.resolve();
    this.controllers.delete(key);
    controller.context.closed = true;
    const pending = Promise.resolve()
      .then(() => this.opts.onControllerClosed?.(controller.context))
      .catch((error: unknown) =>
        console.error("Controller cleanup failed", error)
      );
    this.closing.add(pending);
    void pending.finally(() => this.closing.delete(pending));
    return pending;
  }

  private reapControllers(): void {
    for (const [key, controller] of this.controllers) {
      if (
        controller.activeRequests === 0 &&
        Date.now() - controller.lastActivity > this.lifecycle.controllerIdleMs
      )
        void this.closeController(key, controller);
    }
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    await this.handler.close();
    for (const [key, controller] of this.controllers)
      void this.closeController(key, controller);
    await Promise.all(this.closing);
    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections();
    });
    this.httpServer = null;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const path = req.url?.split("?")[0];
    if (path !== "/mcp" && path !== "/mcp/agent") {
      this.sendJson(res, 404, { error: "Not found" });
      return;
    }
    if (!this.allowedHosts.includes(req.headers.host ?? "")) {
      this.sendJson(res, 403, {
        error: `Invalid Host header: ${req.headers.host ?? ""}`,
      });
      return;
    }
    if (
      req.headers.origin !== undefined &&
      !this.allowedOrigins.includes(req.headers.origin)
    ) {
      this.sendJson(res, 403, { error: "Invalid Origin header" });
      return;
    }
    const token = req.headers.authorization;
    let access: AgentContext["access"];
    if (path === "/mcp" && token === `Bearer ${this.opts.token}`)
      access = { role: "admin", principal: "admin" };
    if (path === "/mcp/agent") {
      for (const [principal, credential] of Object.entries(this.credentials))
        if (token === `Bearer ${credential.token}`)
          access = {
            role: "agent",
            principal,
            maxAgents: credential.max_agents,
            ...(credential.spawn ? { spawn: credential.spawn } : {}),
          };
    }
    if (!access) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer realm="minecraft-bedrock-mcp", error="${token ? "invalid_token" : "invalid_request"}"`
      );
      this.sendJson(res, 401, { error: "Unauthorized" });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      this.sendJson(res, 405, {
        error:
          "MCP 2026-07-28 accepts POST; protocol sessions are not supported",
      });
      return;
    }
    const controllerId = req.headers["x-mcp-controller-id"] ?? "default";
    const profileId = req.headers["x-mcp-agent-id"] ?? "default";
    if (
      typeof controllerId !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(controllerId) ||
      typeof profileId !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(profileId)
    ) {
      this.sendJson(res, 400, {
        error: "Invalid controller or profile identity",
      });
      return;
    }
    const key = JSON.stringify([access.role, access.principal, controllerId]);
    this.reapControllers();
    const existing = this.controllers.get(key);
    if (existing && existing.context.agentId !== profileId) {
      this.sendJson(res, 409, {
        error: "Controller profile cannot change while active",
      });
      return;
    }
    const occupied = new Set([
      ...this.controllers.keys(),
      ...this.pendingControllers.keys(),
    ]);
    if (
      this.inFlight >= this.lifecycle.maxInFlight ||
      (!occupied.has(key) && occupied.size >= this.lifecycle.maxControllers)
    ) {
      res.setHeader("Retry-After", "5");
      this.sendJson(res, 503, { error: "MCP capacity reached; retry later" });
      return;
    }
    this.inFlight++;
    this.pendingControllers.set(
      key,
      (this.pendingControllers.get(key) ?? 0) + 1
    );
    req.socket.setKeepAlive(true, 30_000);
    try {
      await this.request.run({ access, controllerId, profileId, res }, () =>
        this.nodeHandler(req as unknown as NodeIncomingMessageLike, res)
      );
    } finally {
      this.inFlight--;
      const remaining = (this.pendingControllers.get(key) ?? 1) - 1;
      if (remaining) this.pendingControllers.set(key, remaining);
      else this.pendingControllers.delete(key);
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }
}
