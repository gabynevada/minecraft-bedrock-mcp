import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PackBridge } from "../transport/pack-bridge.js";
import type { ToolCallResult } from "../types.js";
import { agentContext, type AgentContext } from "./context.js";
import { gameplayPolicyError } from "./protocol.js";
import { profileSchema } from "./schema.js";
import type {
  AgentInput,
  AgentProfile,
  AgentSnapshot,
  AgentTask,
} from "./protocol.js";

/** Application controllers own control leases; the world owns named player records. */
export class AgentService {
  private readonly controllers = new Map<
    string,
    { context: AgentContext; agents: Set<string> }
  >();
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  private readonly profiles: Record<string, AgentProfile>;
  private readonly defaults: AgentProfile;
  constructor(
    private readonly bridge: Pick<
      PackBridge,
      "isConnected" | "agentGeneration" | "enqueueTask"
    >,
    env: Record<string, string | undefined> = process.env
  ) {
    this.profiles = z
      .record(z.string(), profileSchema)
      .parse(JSON.parse(env["MCP_AGENT_PROFILES"] ?? "{}"));
    this.defaults = profileSchema.parse({
      mode: env["MCP_AGENT_MODE"] ?? "off",
      name: "Agent",
      spawn: JSON.parse(env["MCP_AGENT_SPAWN"] ?? '{"x":0,"y":64,"z":0}'),
    });
  }
  start(): void {
    this.timer = setInterval(() => void this.sync(), 3000);
    this.timer.unref();
  }
  opened(context: AgentContext): void {
    this.controllers.set(context.controllerKey, { context, agents: new Set() });
  }
  private profile(ctx: AgentContext): AgentProfile {
    if (ctx.access?.role === "agent")
      return {
        ...this.defaults,
        gamemode: "survival",
        dimension: "overworld",
        spawn: ctx.access.spawn ?? this.defaults.spawn,
      };
    return this.profiles[ctx.agentId] ?? this.defaults;
  }
  private async send(
    ctx: AgentContext,
    op: AgentTask["op"],
    input: AgentInput
  ): Promise<ToolCallResult> {
    const generation = this.bridge.agentGeneration;
    if (!this.bridge.isConnected)
      return { success: false, message: "WORLD_UNAVAILABLE" };
    if (!generation)
      return { success: false, message: "UNSUPPORTED_AGENT_API" };
    const r = await this.bridge.enqueueTask({
      type: "agentOp",
      id: randomUUID(),
      identity: input.agent_id ?? input.agent ?? "",
      owner: ctx.controllerKey,
      ...(ctx.access ? { access: ctx.access } : {}),
      generation,
      expires: Date.now() + 9000,
      op,
      profile: this.profile(ctx),
      input,
    });
    return {
      success: r.statusCode >= 0,
      message: r.statusMessage,
      data: r.data,
    };
  }
  /** Atomic native transfer, scoped to the caller's credentials. No HTTP lease gap. */
  async delegate(
    selector: { agent?: string; agent_id?: string },
    target: AgentContext
  ): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    if (this.profile(ctx).mode === "off")
      return { success: false, message: "AGENT_DISABLED" };
    if (!this.bridge.isConnected || !this.bridge.agentGeneration)
      return { success: false, message: "WORLD_UNAVAILABLE" };
    const task = this.jobActor(selector);
    // Track before submission so an unknown handoff outcome is still released.
    if (selector.agent_id)
      this.controllers.get(target.controllerKey)?.agents.add(selector.agent_id);
    const r = await this.bridge.enqueueTask({
      ...task,
      op: "delegate",
      delegate_owner: target.controllerKey,
    });
    const snapshot = r.data as AgentSnapshot | undefined;
    if (r.statusCode >= 0 && snapshot?.agent_id) {
      this.controllers.get(ctx.controllerKey)?.agents.delete(snapshot.agent_id);
      this.controllers.get(target.controllerKey)?.agents.add(snapshot.agent_id);
    }
    return {
      success: r.statusCode >= 0,
      message: r.statusMessage,
      data: r.data,
    };
  }
  async protection(
    agent_id: string,
    config: import("./protocol.js").ProtectionConfig | null
  ): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    const r = await this.bridge.enqueueTask({
      ...this.jobActor({ agent_id }),
      op: "protect",
      protection: config,
    });
    return {
      success: r.statusCode >= 0,
      message: r.statusMessage,
      data: r.data,
    };
  }
  async hunt(
    agent_id: string,
    config: import("./protocol.js").HuntConfig | null
  ): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    const r = await this.bridge.enqueueTask({
      ...this.jobActor({ agent_id }),
      op: "hunt",
      hunt: config,
    });
    return {
      success: r.statusCode >= 0,
      message: r.statusMessage,
      data: r.data,
    };
  }
  jobActor(input: { agent?: string; agent_id?: string }): AgentTask {
    const ctx = agentContext.getStore()!;
    return {
      type: "agentOp",
      id: randomUUID(),
      identity: input.agent_id ?? input.agent ?? "",
      generation: this.bridge.agentGeneration ?? "",
      expires: Date.now() + 9000,
      owner: ctx.controllerKey,
      ...(ctx.access ? { access: ctx.access } : {}),
      op: "command",
      profile: this.profile(ctx),
      input: {
        action: "status",
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.agent_id ? { agent_id: input.agent_id } : {}),
      },
    };
  }
  async closed(ctx: AgentContext): Promise<void> {
    const session = this.controllers.get(ctx.controllerKey);
    this.controllers.delete(ctx.controllerKey);
    if (!session) return;
    await Promise.all(
      [...session.agents].map(async (agent_id) => {
        try {
          await this.send(ctx, "release", { action: "status", agent_id });
        } catch {
          /* watchdog releases control */
        }
      })
    );
  }
  async sync(): Promise<void> {
    if (this.syncing || !this.bridge.isConnected) return;
    this.syncing = true;
    try {
      await Promise.all(
        [...this.controllers.values()].flatMap((s) =>
          [...s.agents].map(async (agent_id) => {
            try {
              await this.send(s.context, "lease", {
                action: "status",
                agent_id,
              });
            } catch {
              /* bounded pack watchdog */
            }
          })
        )
      );
    } finally {
      this.syncing = false;
    }
  }
  async execute(input: AgentInput): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    if (ctx.access?.role === "agent") {
      const reason = gameplayPolicyError(input);
      if (reason) return { success: false, message: reason };
    }
    if (input.action === "release") {
      if (ctx.releaseController) await ctx.releaseController();
      else {
        await this.closed(ctx);
        this.opened(ctx);
      }
      return { success: true, message: "Controller released its players" };
    }
    if (this.profile(ctx).mode === "off")
      return {
        success: false,
        message: "AGENT_DISABLED: configure MCP_AGENT_MODE=manual",
      };
    const request = {
      ...input,
      ...(!["status", "list", "inventory"].includes(input.action)
        ? { request_id: input.request_id ?? randomUUID() }
        : {}),
    };
    const generation = this.bridge.agentGeneration;
    try {
      let result = await this.send(ctx, "command", request);
      let snapshot = result.data as AgentSnapshot | undefined;
      if (
        snapshot?.agent_id &&
        result.success &&
        !["status", "list", "inventory"].includes(input.action)
      )
        this.controllers.get(ctx.controllerKey)?.agents.add(snapshot.agent_id);
      if (ctx.closed || !this.controllers.has(ctx.controllerKey)) {
        if (snapshot?.agent_id)
          await this.send(ctx, "release", {
            action: "status",
            agent_id: snapshot.agent_id,
          });
        return { success: false, message: "SESSION_CLOSED" };
      }
      const deadline =
        Date.now() + (ctx.sequence ? 31000 : (input.wait_ms ?? 1000));
      // Reads are snapshots. Job step IDs are private, short-lived receipts;
      // polling them as standalone actions races the next native step.
      const waitForAction = !["status", "list", "inventory"].includes(
        input.action
      );
      while (
        waitForAction &&
        snapshot?.action &&
        ["queued", "running"].includes(snapshot.action.state) &&
        Date.now() < deadline &&
        !ctx.closed &&
        this.controllers.has(ctx.controllerKey)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (generation !== this.bridge.agentGeneration)
          return {
            success: false,
            message: "WORLD_RESTARTED",
            data: { action_id: request.request_id },
          };
        result = await this.send(ctx, "command", {
          action: "status",
          agent_id: snapshot.agent_id!,
          action_id: snapshot.action.action_id,
        });
        snapshot = result.data as AgentSnapshot | undefined;
      }
      if (
        waitForAction &&
        ctx.sequence &&
        snapshot?.action &&
        ["queued", "running"].includes(snapshot.action.state)
      )
        return { success: false, message: "ACTION_PENDING", data: result.data };
      return result;
    } catch (e) {
      return {
        success: false,
        message: `RESULT_UNKNOWN: ${String(e)}. Query status before retrying.`,
        data: {
          action_id: request.request_id,
          agent: input.agent,
          agent_id: input.agent_id,
          generation,
        },
      };
    } finally {
      const cancelId = request.request_id;
      const cancelName = input.agent ?? input.name;
      if (ctx.signal?.aborted && cancelId && (input.agent_id || cancelName)) {
        // Cancellation is best effort once the pack has received a mutation.
        // Address only this action, leaving other queued actions intact.
        await agentContext.run({ ...ctx, signal: undefined }, async () => {
          try {
            await this.send(ctx, "cancel", {
              action: "status",
              ...(input.agent_id
                ? { agent_id: input.agent_id }
                : cancelName
                  ? { agent: cancelName }
                  : {}),
              action_id: cancelId,
            });
          } catch {
            /* Pack watchdog/timeouts remain the final bound. */
          }
        });
      }
    }
  }
  async selfState(
    selector: { agent?: string; agent_id?: string } = {}
  ): Promise<AgentSnapshot> {
    if (
      Number(selector.agent !== undefined) +
        Number(selector.agent_id !== undefined) !==
      1
    )
      throw new Error("AGENT_TARGET_REQUIRED: specify agent or agent_id");
    const r = await this.execute({ action: "status", ...selector });
    const s = r.data as AgentSnapshot | undefined;
    if (!r.success || !s?.player_name)
      throw new Error(r.message ?? "NOT_JOINED");
    return s;
  }
  async visibleEntities(selector: {
    agent?: string;
    agent_id?: string;
  }): Promise<import("../utils/render/views.js").SceneEntity[]> {
    // selfState checks initialization and access even for this internal read.
    const state = await this.selfState(selector);
    const ctx = agentContext.getStore()!;
    const r = await this.send(ctx, "perception", {
      action: "status",
      agent_id: state.agent_id!,
    });
    if (!r.success) throw new Error(r.message ?? "PERCEPTION_FAILED");
    return (
      r.data as { entities: import("../utils/render/views.js").SceneEntity[] }
    ).entities;
  }
  async observe(selector: {
    agent?: string;
    agent_id?: string;
  }): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    try {
      return await this.send(ctx, "observe", { action: "status", ...selector });
    } catch {
      return { success: false, message: "OBSERVATION_UNAVAILABLE" };
    }
  }
  async self(
    selector: { agent?: string; agent_id?: string } = {}
  ): Promise<string> {
    return (await this.selfState(selector)).player_name!;
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await Promise.all(
      [...this.controllers.values()].map((s) => this.closed(s.context))
    );
  }
}
