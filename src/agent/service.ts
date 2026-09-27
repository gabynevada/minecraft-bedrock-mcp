import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PackBridge } from "../transport/pack-bridge.js";
import type { ToolCallResult } from "../types.js";
import { agentContext, type AgentContext } from "./context.js";
import { profileSchema } from "./schema.js";
import type {
  AgentInput,
  AgentProfile,
  AgentSnapshot,
  AgentTask,
} from "./protocol.js";

interface Binding {
  profile: AgentProfile;
  sessions: Set<string>;
  controller: string | null;
  desired: boolean;
  suppressed: boolean;
  generation: string | null;
  joining: Promise<void> | null;
  error: string | null;
  actions: Map<string, string>;
}
export class AgentService {
  private readonly owner = randomUUID();
  private readonly bindings = new Map<string, Binding>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  private stopped = false;
  private readonly profiles: Record<string, AgentProfile>;
  private readonly defaultMode: "off" | "manual" | "auto";
  constructor(
    private readonly bridge: Pick<
      PackBridge,
      "isConnected" | "agentGeneration" | "enqueueTask"
    >,
    env: Record<string, string | undefined> = process.env
  ) {
    this.profiles = z
      .record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), profileSchema)
      .parse(JSON.parse(env["MCP_AGENT_PROFILES"] ?? "{}"));
    this.defaultMode = z
      .enum(["off", "manual", "auto"])
      .parse(env["MCP_AGENT_MODE"] ?? "off");
    this.defaultSpawn = z
      .object({ x: z.number(), y: z.number(), z: z.number() })
      .strict()
      .parse(JSON.parse(env["MCP_AGENT_SPAWN"] ?? '{"x":0,"y":64,"z":0}'));
  }
  private readonly defaultSpawn: { x: number; y: number; z: number };
  start(): void {
    this.timer = setInterval(() => void this.sync(), 3000);
    this.timer.unref();
  }
  private binding(ctx: AgentContext): Binding {
    let b = this.bindings.get(ctx.agentId);
    if (!b) {
      const profile = this.profiles[ctx.agentId] ?? {
        mode: this.defaultMode,
        name: `Agent_${ctx.agentId.slice(0, 20)}`,
        spawn: this.defaultSpawn,
        dimension: "overworld",
        gamemode: "survival",
      };
      b = {
        profile: { ...profile },
        sessions: new Set(),
        controller: null,
        desired: profile.mode === "auto",
        suppressed: false,
        generation: null,
        joining: null,
        error: null,
        actions: new Map(),
      };
      this.bindings.set(ctx.agentId, b);
    }
    return b;
  }
  opened(ctx: AgentContext): void {
    const b = this.binding(ctx);
    b.sessions.add(ctx.sessionKey);
    void this.sync();
  }
  async closed(ctx: AgentContext): Promise<void> {
    const b = this.bindings.get(ctx.agentId);
    if (!b) return;
    b.sessions.delete(ctx.sessionKey);
    if (b.controller === ctx.sessionKey) {
      b.controller = null;
      if (
        this.bridge.isConnected &&
        b.generation === this.bridge.agentGeneration
      ) {
        try {
          await this.send(ctx.agentId, b, "command", {
            action: "stop",
            request_id: randomUUID(),
          });
        } catch {
          /* pack watchdog also stops */
        }
      }
    }
    if (b.sessions.size === 0) {
      if (b.joining) await b.joining;
      if (b.sessions.size > 0) return;
      try {
        if (this.bridge.isConnected && b.generation)
          await this.send(ctx.agentId, b, "release", { action: "status" });
      } catch {
        /* lease watchdog */
      }
      if (b.sessions.size === 0 && this.bindings.get(ctx.agentId) === b)
        this.bindings.delete(ctx.agentId);
    }
  }
  private async send(
    identity: string,
    b: Binding,
    op: AgentTask["op"],
    input: AgentInput
  ): Promise<ToolCallResult> {
    if (!this.bridge.agentGeneration)
      return { success: false, message: "UNSUPPORTED_AGENT_API" };
    const result = await this.bridge.enqueueTask({
      type: "agentOp",
      id: randomUUID(),
      identity,
      owner: this.owner,
      generation: this.bridge.agentGeneration,
      expires: Date.now() + 9000,
      op,
      profile: b.profile,
      input,
    });
    // Read the current name, never historical action evidence. This also recovers
    // a rename whose response was lost, or a retained player on reconnect.
    const snapshot = result.data as AgentSnapshot | undefined;
    if (snapshot?.display_name) b.profile.name = snapshot.display_name;
    return {
      success: result.statusCode >= 0,
      message: result.statusMessage,
      data: result.data,
    };
  }
  private async ensure(identity: string, b: Binding): Promise<void> {
    if (b.joining) return b.joining;
    b.joining = (async () => {
      if (
        !this.bridge.isConnected ||
        !this.bridge.agentGeneration ||
        b.profile.mode === "off" ||
        b.sessions.size === 0
      )
        return;
      const lease = await this.send(identity, b, "lease", { action: "status" });
      if (!lease.success) {
        b.error = lease.message ?? "LEASE_FAILED";
        return;
      }
      b.generation = this.bridge.agentGeneration;
      b.error = null;
      if (
        b.desired &&
        !b.suppressed &&
        (lease.data as AgentSnapshot).lifecycle === "absent"
      ) {
        const joined = await this.send(identity, b, "command", {
          action: "join",
          request_id: randomUUID(),
        });
        if (!joined.success) b.error = joined.message ?? "JOIN_FAILED";
      }
    })()
      .catch((e: unknown) => {
        b.error = String(e);
      })
      .finally(() => {
        b.joining = null;
      });
    return b.joining;
  }
  async sync(): Promise<void> {
    if (this.syncing || this.stopped) return;
    this.syncing = true;
    try {
      await Promise.all(
        [...this.bindings].map(([id, b]) => this.ensure(id, b))
      );
    } finally {
      this.syncing = false;
    }
  }
  private context(): AgentContext {
    const c = agentContext.getStore();
    if (!c?.initialized || c.closed) throw new Error("SESSION_NOT_INITIALIZED");
    return c;
  }
  async execute(input: AgentInput): Promise<ToolCallResult> {
    const ctx = this.context(),
      b = this.binding(ctx);
    if (!b.sessions.has(ctx.sessionKey))
      return { success: false, message: "SESSION_CLOSED" };
    if (b.profile.mode === "off")
      return {
        success: false,
        message:
          "AGENT_DISABLED: configure MCP_AGENT_MODE or this agent profile",
      };
    if (!this.bridge.isConnected)
      return {
        success: input.action === "status",
        message: "WORLD_UNAVAILABLE",
        data: { lifecycle: "waiting_for_world", identity: ctx.agentId },
      };
    if (!this.bridge.agentGeneration)
      return { success: false, message: "UNSUPPORTED_AGENT_API" };
    if (input.action !== "status") {
      if (b.controller && b.controller !== ctx.sessionKey)
        return { success: false, message: "CONTROL_IN_USE" };
      b.controller = ctx.sessionKey;
    }
    await this.ensure(ctx.agentId, b);
    if (ctx.closed || !b.sessions.has(ctx.sessionKey))
      return { success: false, message: "SESSION_CLOSED" };
    // An explicit join can recover from an automatic join's name collision.
    if (b.error && input.action !== "join")
      return { success: false, message: b.error };
    const knownGeneration = b.actions.get(
      input.request_id ?? input.action_id ?? ""
    );
    if (knownGeneration && knownGeneration !== this.bridge.agentGeneration)
      return {
        success: false,
        message: "WORLD_RESTARTED",
        data: {
          action_id: input.request_id ?? input.action_id,
          generation: this.bridge.agentGeneration,
        },
      };
    if (input.action === "leave") {
      b.desired = false;
      b.suppressed = true;
    }
    const request = {
      ...input,
      ...(input.action !== "status"
        ? { request_id: input.request_id ?? randomUUID() }
        : {}),
    };
    const generation = this.bridge.agentGeneration;
    if (request.request_id) {
      b.actions.set(request.request_id, generation);
      if (b.actions.size > 4096)
        b.actions.delete(b.actions.keys().next().value!);
    }
    let result: ToolCallResult;
    try {
      result = await this.send(ctx.agentId, b, "command", request);
      if (input.action === "join" && result.success) {
        b.desired = true;
        b.suppressed = false;
        b.error = null;
      }
      const wait = ctx.sequence
        ? (input.timeout_ms ?? 10000) + 1000
        : (input.wait_ms ?? 1000);
      const deadline = Date.now() + wait;
      let snapshot = result.data as AgentSnapshot | undefined;
      while (
        snapshot?.action?.state === "running" &&
        Date.now() < deadline &&
        !ctx.closed &&
        b.sessions.has(ctx.sessionKey)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (generation !== this.bridge.agentGeneration)
          return {
            success: false,
            message: "WORLD_RESTARTED",
            data: { action_id: request.request_id },
          };
        result = await this.send(ctx.agentId, b, "command", {
          action: "status",
          action_id: snapshot.action.action_id,
        });
        snapshot = result.data as AgentSnapshot | undefined;
      }
      if (ctx.closed || !b.sessions.has(ctx.sessionKey))
        return { success: false, message: "SESSION_CLOSED", data: result.data };
      if (ctx.sequence && snapshot?.action?.state === "running")
        return { success: false, message: "ACTION_PENDING", data: result.data };
      return result;
    } catch (e) {
      return {
        success: false,
        message: `RESULT_UNKNOWN: ${String(e)}. Query status with action_id before retrying.`,
        data: { action_id: request.request_id, generation },
      };
    }
  }
  async selfState(): Promise<AgentSnapshot> {
    const result = await this.execute({ action: "status" });
    const state = result.data as AgentSnapshot | undefined;
    if (!result.success || !state?.player_name)
      throw new Error(result.message ?? "NOT_JOINED");
    return state;
  }
  async self(): Promise<string> {
    return (await this.selfState()).player_name!;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.all(
      [...this.bindings].map(async ([id, b]) => {
        try {
          if (this.bridge.isConnected)
            await this.send(id, b, "release", { action: "status" });
        } catch {
          /* watchdog */
        }
      })
    );
    this.bindings.clear();
  }
}
