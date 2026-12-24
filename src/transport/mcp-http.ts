import { PROJECT_VERSION } from "../version.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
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

const playerSchema = z.record(
  z
    .string()
    .regex(/^agent_[a-z0-9]+_[a-z0-9]+$/)
    .max(80),
  z.strictObject({ token: z.string().min(1) })
);
export type PlayerCredentials = z.input<typeof playerSchema>;

const digest = (text: string) => createHash("sha256").update(text).digest();
/** Takes equally long however much of the token is right. */
const isBearer = (header: string | null, token: string): boolean =>
  header !== null && timingSafeEqual(digest(header), digest(`Bearer ${token}`));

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
  playerCredentials?: PlayerCredentials;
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
  private readonly players: PlayerCredentials;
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
    onComplete: (callback: () => void) => void;
  }>();
  private readonly handler;
  private httpServer: Bun.Server<undefined> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: McpHttpServerOptions) {
    this.credentials = credentialSchema.parse(opts.agentCredentials ?? {});
    this.players = playerSchema.parse(opts.playerCredentials ?? {});
    // The schemas leave out a member named __proto__ without a word.
    for (const [given, kept] of [
      [opts.agentCredentials, this.credentials],
      [opts.playerCredentials, this.players],
    ])
      if (Object.keys(given ?? {}).length !== Object.keys(kept!).length)
        throw new Error("Invalid name of an MCP credential");
    const tokens = [
      ...Object.values(this.players).map((c) => c.token),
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
        request.onComplete(() => {
          current.activeRequests--;
          current.lastActivity = Date.now();
        });
        const server = new McpServer({
          name: "minecraft-bedrock-pack-mcp",
          version: PROJECT_VERSION,
        });
        this.opts.registerTools(server, current.context);
        return server;
      },
      { legacy: "reject", keepAliveMs: this.lifecycle.keepAliveMs }
    );
  }

  start(): void {
    this.httpServer = Bun.serve({
      port: this.opts.port,
      // MCP tools and SSE streams can be quiet longer than Bun's default 10s.
      idleTimeout: 0,
      fetch: (req) => this.handleRequest(req),
      error: (error) => {
        console.error("MCP request failed", error);
        return Response.json(
          { error: "Internal server error" },
          { status: 500 }
        );
      },
    });
    console.error(
      `MCP 2026-07-28 listening on port ${this.opts.port} (POST /mcp, /mcp/agent, /mcp/player)`
    );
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
    await this.httpServer?.stop(true);
    this.httpServer = null;
  }

  private async handleRequest(req: Request): Promise<Response> {
    // The URL is made from the Host header, which can be malformed.
    if (!URL.canParse(req.url))
      return Response.json({ error: "Invalid Host header" }, { status: 403 });
    const path = new URL(req.url).pathname;
    if (path !== "/mcp" && path !== "/mcp/agent" && path !== "/mcp/player") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    const host = req.headers.get("host") ?? "";
    if (!this.allowedHosts.includes(host)) {
      return Response.json(
        { error: `Invalid Host header: ${host}` },
        { status: 403 }
      );
    }
    const origin = req.headers.get("origin");
    if (origin !== null && !this.allowedOrigins.includes(origin)) {
      return Response.json({ error: "Invalid Origin header" }, { status: 403 });
    }
    const token = req.headers.get("authorization");
    let access: AgentContext["access"];
    if (path === "/mcp" && isBearer(token, this.opts.token))
      access = { role: "admin", principal: "admin" };
    if (path === "/mcp/agent") {
      for (const [principal, credential] of Object.entries(this.credentials))
        if (isBearer(token, credential.token))
          access = {
            role: "agent",
            principal,
            maxAgents: credential.max_agents,
            ...(credential.spawn ? { spawn: credential.spawn } : {}),
          };
    }
    if (path === "/mcp/player") {
      for (const [playerId, credential] of Object.entries(this.players))
        if (isBearer(token, credential.token))
          // An older pack sees a restricted principal that can never own a record.
          access = { role: "agent", principal: "player:" + playerId, playerId };
    }
    if (!access) {
      return Response.json(
        { error: "Unauthorized" },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="minecraft-bedrock-mcp", error="${token ? "invalid_token" : "invalid_request"}"`,
          },
        }
      );
    }
    if (req.method !== "POST") {
      return Response.json(
        {
          error:
            "MCP 2026-07-28 accepts POST; protocol sessions are not supported",
        },
        { status: 405, headers: { Allow: "POST" } }
      );
    }
    const controllerId = req.headers.get("x-mcp-controller-id") ?? "default";
    const profileId = access.playerId
      ? "default"
      : (req.headers.get("x-mcp-agent-id") ?? "default");
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(controllerId) ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(profileId)
    ) {
      return Response.json(
        { error: "Invalid controller or profile identity" },
        { status: 400 }
      );
    }
    const key = JSON.stringify([access.role, access.principal, controllerId]);
    this.reapControllers();
    const existing = this.controllers.get(key);
    if (existing && existing.context.agentId !== profileId) {
      return Response.json(
        { error: "Controller profile cannot change while active" },
        { status: 409 }
      );
    }
    const occupied = new Set([
      ...this.controllers.keys(),
      ...this.pendingControllers.keys(),
    ]);
    if (
      this.inFlight >= this.lifecycle.maxInFlight ||
      (!occupied.has(key) && occupied.size >= this.lifecycle.maxControllers)
    ) {
      return Response.json(
        { error: "MCP capacity reached; retry later" },
        { status: 503, headers: { "Retry-After": "5" } }
      );
    }
    this.inFlight++;
    this.pendingControllers.set(
      key,
      (this.pendingControllers.get(key) ?? 0) + 1
    );
    // Returning a Response does not finish a streaming MCP exchange. Hold its
    // admission slot and controller until the body ends or the client leaves.
    let finished = false;
    const callbacks: Array<() => void> = [];
    const finish = (): void => {
      if (finished) return;
      finished = true;
      req.signal.removeEventListener("abort", finish);
      this.inFlight--;
      const remaining = (this.pendingControllers.get(key) ?? 1) - 1;
      if (remaining) this.pendingControllers.set(key, remaining);
      else this.pendingControllers.delete(key);
      for (const callback of callbacks) callback();
    };
    const onComplete = (callback: () => void): void => {
      if (finished) callback();
      else callbacks.push(callback);
    };
    req.signal.addEventListener("abort", finish, { once: true });
    try {
      if (req.signal.aborted) {
        finish();
        return new Response(null, { status: 499 });
      }
      const response = await this.request.run(
        { access, controllerId, profileId, onComplete },
        () => this.handler.fetch(req)
      );
      if (!response.body) {
        finish();
        return response;
      }
      const reader = response.body.getReader();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (cancelled) return;
            if (done) {
              finish();
              reader.releaseLock();
              controller.close();
            } else controller.enqueue(value);
          } catch (error) {
            if (cancelled) return;
            finish();
            reader.releaseLock();
            controller.error(error);
          }
        },
        async cancel(reason: unknown) {
          cancelled = true;
          finish();
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
          }
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      finish();
      throw error;
    }
  }
}
