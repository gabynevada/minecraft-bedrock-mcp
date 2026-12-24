import { jsonFromEnv } from "../utils/env.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PackBridge } from "../transport/pack-bridge.js";
import type { ToolCallResult } from "../types.js";
import { agentContext, type AgentContext } from "./context.js";
import { gameplayPolicyError, playerPolicyError } from "./protocol.js";
import { profileSchema } from "./schema.js";
import type {
  AgentInput,
  AgentProfile,
  AgentSnapshot,
  AgentTask,
  PlayerActionReceipt,
} from "./protocol.js";

/** Preserve useful machine causes without returning transport payloads or URLs. */
export function observationFailureReason(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  const message = error instanceof Error ? error.message : error;
  for (const value of [code, message])
    if (typeof value === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(value))
      return value;
  return "OBSERVATION_UNAVAILABLE";
}

interface Lease {
  generation: string;
  renewing: boolean;
  lastTurn: number;
}
interface Controller {
  context: AgentContext;
  agents: Map<string, Lease>;
  closed: AbortController;
}
const MAX_RENEWALS = 32;

/** Application controllers own control leases; the world owns named player records. */
export class AgentService {
  private readonly controllers = new Map<string, Controller>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private renewing = 0;
  private turn = 0;
  private readonly profiles: ReadonlyMap<string, AgentProfile>;
  private readonly defaults: AgentProfile;
  constructor(
    private readonly bridge: Pick<
      PackBridge,
      "isConnected" | "agentGeneration" | "enqueueTask"
    > &
      Partial<
        Pick<
          PackBridge,
          | "supportsAgentEvents"
          | "agentEventVersion"
          | "agentCombatEventVersion"
          | "waitForAgentEvent"
        >
      >,
    env: Record<string, string | undefined> = process.env
  ) {
    this.profiles = new Map(
      Object.entries(
        z
          .record(z.string(), profileSchema)
          .parse(jsonFromEnv("MCP_AGENT_PROFILES", "{}", env))
      )
    );
    this.defaults = profileSchema.parse({
      mode: env["MCP_AGENT_MODE"] ?? "off",
      name: "Agent",
      spawn: jsonFromEnv("MCP_AGENT_SPAWN", '{"x":0,"y":64,"z":0}', env),
    });
  }
  start(): void {
    this.timer = setInterval(() => void this.sync(), 3000);
    this.timer.unref();
  }
  opened(context: AgentContext): void {
    this.controllers.set(context.controllerKey, {
      context,
      agents: new Map(),
      closed: new AbortController(),
    });
  }
  private track(
    controller: Controller | undefined,
    id: string,
    generation: string
  ) {
    if (controller && generation === this.bridge.agentGeneration)
      controller.agents.set(id, { generation, renewing: false, lastTurn: 0 });
  }
  /** Capture ownership before native dispatch. Late acknowledgements must
   * never retire a new lease for the same character. */
  captureTransfer(task: AgentTask) {
    const controller = this.controllers.get(task.owner);
    const before = new Map(controller?.agents);
    return (id: string) => {
      const lease = before.get(id);
      if (
        controller &&
        lease &&
        lease.generation === task.generation &&
        controller.agents.get(id) === lease
      )
        controller.agents.delete(id);
    };
  }
  private profile(ctx: AgentContext): AgentProfile {
    if (ctx.access?.role === "agent")
      return {
        ...this.defaults,
        gamemode: "survival",
        dimension: "overworld",
        spawn: ctx.access.spawn ?? this.defaults.spawn,
      };
    return this.profiles.get(ctx.agentId) ?? this.defaults;
  }
  /** A hosted player must be usable by the restricted default player profile. */
  playerProvisioningError(ctx: AgentContext) {
    const profile = this.profile(ctx);
    if (this.defaults.mode === "off" || profile.mode === "off")
      return "AGENT_DISABLED";
    if (profile.gamemode !== "survival" || profile.dimension !== "overworld")
      return "PLAYER_MODE_UNAVAILABLE";
    return undefined;
  }
  private async send(
    ctx: AgentContext,
    op: AgentTask["op"],
    input: AgentInput,
    profile?: AgentTask["observation_profile"]
  ): Promise<ToolCallResult> {
    if (ctx.access?.playerId) {
      const reason = playerPolicyError(input, ctx.access.playerId, op);
      if (reason) return { success: false, message: reason };
    }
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
      ...(profile ? { observation_profile: profile } : {}),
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
    const transferred = this.captureTransfer(task);
    const targetController = this.controllers.get(target.controllerKey);
    // Track before submission so an unknown handoff outcome is still released.
    if (selector.agent_id)
      this.track(targetController, selector.agent_id, task.generation);
    const r = await this.bridge.enqueueTask({
      ...task,
      op: "delegate",
      delegate_owner: target.controllerKey,
    });
    const snapshot = r.data as AgentSnapshot | undefined;
    if (r.statusCode >= 0 && snapshot?.agent_id) {
      transferred(snapshot.agent_id);
      this.track(targetController, snapshot.agent_id, task.generation);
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
    if (ctx.access?.playerId) throw new Error("PLAYER_ACTION_FORBIDDEN");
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
    session.closed.abort();
    // The caller may be bound to a connection that has ended since. The same
    // world can be back on a new one, and there the player must still go free.
    const { signal: _signal, worldSignal: _world, ...release } = ctx;
    await Promise.all(
      [...session.agents].map(async ([agent_id, lease]) => {
        if (lease.generation !== this.bridge.agentGeneration) return;
        try {
          await agentContext.run(release, () =>
            this.send(ctx, "release", { action: "status", agent_id })
          );
        } catch {
          /* watchdog releases control */
        }
      })
    );
  }
  async sync(): Promise<void> {
    if (!this.bridge.isConnected) return;
    const candidates: { controller: Controller; id: string; lease: Lease }[] =
      [];
    for (const controller of this.controllers.values()) {
      for (const [id, lease] of controller.agents) {
        if (lease.generation !== this.bridge.agentGeneration)
          controller.agents.delete(id);
        else if (!lease.renewing) candidates.push({ controller, id, lease });
      }
    }
    // Each timer pass admits independent renewals, oldest attempt first.
    // One late reply occupies one slot, never a global synchronization lock.
    candidates.sort((a, b) => a.lease.lastTurn - b.lease.lastTurn);
    const started = candidates.slice(0, MAX_RENEWALS - this.renewing);
    await Promise.all(
      started.map(async ({ controller, id, lease }) => {
        lease.renewing = true;
        lease.lastTurn = ++this.turn;
        this.renewing++;
        try {
          const result = await this.send(controller.context, "lease", {
            action: "status",
            agent_id: id,
          });
          if (
            !result.success &&
            [
              "CONTROL_IN_USE",
              "AGENT_NOT_FOUND",
              "AGENT_ACCESS_DENIED",
            ].includes(result.message ?? "") &&
            controller.agents.get(id) === lease &&
            lease.generation === this.bridge.agentGeneration
          )
            controller.agents.delete(id);
        } catch {
          // An unavailable transport gives no evidence of ownership loss.
        } finally {
          this.renewing--;
          lease.renewing = false;
        }
      })
    );
  }
  async execute(
    input: AgentInput,
    options?: { observeAfter?: boolean }
  ): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    if (ctx.access?.role === "agent") {
      const reason = ctx.access.playerId
        ? playerPolicyError(input, ctx.access.playerId)
        : gameplayPolicyError(input);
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
    const controller = this.controllers.get(ctx.controllerKey);
    try {
      // Capture before submission: a short action can complete before its
      // initial queued/running snapshot reaches the server.
      let receiptVersion =
        input.agent_id && request.request_id
          ? (this.bridge.agentEventVersion?.(
              input.agent_id,
              ctx.controllerKey,
              request.request_id
            ) ?? 0)
          : 0;
      // Keep sensing out of the mutation payload and its idempotency key.
      const profile =
        options?.observeAfter &&
        ctx.access?.playerId &&
        (input.action === "turn" ||
          input.action === "move" ||
          input.action === "wait")
          ? "full"
          : undefined;
      const submitted = profile ? performance.now() : 0;
      let result = await this.send(ctx, "command", request, profile);
      let snapshot = result.data as AgentSnapshot | undefined;
      if (
        snapshot?.agent_id &&
        // The pack answers with a snapshot only once the caller has control. An
        // action that then fails keeps it, so the lease must be tracked too.
        (result.success || input.action !== "create") &&
        !["status", "list", "inventory"].includes(input.action)
      ) {
        if (result.success && input.action === "remove")
          controller?.agents.delete(snapshot.agent_id);
        else if (generation)
          this.track(controller, snapshot.agent_id, generation);
      }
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
        const actionId = snapshot.action.action_id;
        await this.waitForChange(
          snapshot.agent_id!,
          receiptVersion,
          Math.min(
            this.bridge.supportsAgentEvents ? 1000 : 150,
            deadline - Date.now()
          ),
          ctx.signal,
          actionId
        );
        receiptVersion =
          this.bridge.agentEventVersion?.(
            snapshot.agent_id!,
            ctx.controllerKey,
            actionId
          ) ?? 0;
        if (ctx.closed || !this.controllers.has(ctx.controllerKey))
          return { success: false, message: "SESSION_CLOSED" };
        if (ctx.signal?.aborted)
          return { success: false, message: "REQUEST_CANCELLED" };
        if (generation !== this.bridge.agentGeneration)
          return {
            success: false,
            message: "WORLD_RESTARTED",
            data: { action_id: request.request_id },
          };
        // The returned view cannot predate this exact status request. Send a
        // duration so the client never needs to compare clocks across hosts.
        const beforePoll = profile
          ? Math.floor(performance.now() - submitted)
          : 0;
        result = await this.send(
          ctx,
          "command",
          {
            action: "status",
            agent_id: snapshot.agent_id!,
            action_id: snapshot.action.action_id,
          },
          profile
        );
        const receipt = result.data as PlayerActionReceipt | undefined;
        if (profile && receipt?.observation)
          receipt.observation_after_ms = beforePoll;
        snapshot = receipt;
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
        outcome: "unknown",
        retryable: false,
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
    if (!r.success) throw new Error(r.message ?? "NOT_JOINED");
    if (!s?.player_name) throw new Error("NOT_JOINED");
    return s;
  }
  async visibleEntities(
    state: AgentSnapshot
  ): Promise<import("../utils/render/views.js").SceneEntity[]> {
    // Use the camera's stable identity. The pack checks the caller's current
    // access and the character's lifecycle again when executing perception.
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      throw new Error("SESSION_NOT_INITIALIZED");
    ctx.signal?.throwIfAborted();
    if (!state.agent_id || !state.player_name) throw new Error("NOT_JOINED");
    if (state.generation !== this.bridge.agentGeneration)
      throw new Error("WORLD_RESTARTED");
    const r = await this.send(ctx, "perception", {
      action: "status",
      agent_id: state.agent_id,
    });
    if (!r.success) throw new Error(r.message ?? "PERCEPTION_FAILED");
    return (
      r.data as { entities: import("../utils/render/views.js").SceneEntity[] }
    ).entities;
  }
  async observe(
    selector: {
      agent?: string;
      agent_id?: string;
    },
    profile?: AgentTask["observation_profile"]
  ): Promise<ToolCallResult> {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.has(ctx.controllerKey)
    )
      return { success: false, message: "SESSION_NOT_INITIALIZED" };
    const session = this.controllers.get(ctx.controllerKey)!;
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, session.closed.signal])
      : session.closed.signal;
    if (signal.aborted) return { success: false, message: "REQUEST_CANCELLED" };
    // Only this read may stop waiting on cancellation. Mutations still need a
    // known receipt before a controller can release control or try again.
    let aborted!: () => void;
    const cancelled = new Promise<ToolCallResult>((resolve) => {
      aborted = () => resolve({ success: false, message: "REQUEST_CANCELLED" });
      signal.addEventListener("abort", aborted, { once: true });
    });
    try {
      const result = await Promise.race([
        agentContext.run({ ...ctx, signal }, () =>
          this.send(ctx, "observe", { action: "status", ...selector }, profile)
        ),
        cancelled,
      ]);
      return result.success
        ? result
        : { ...result, message: observationFailureReason(result.message) };
    } catch (error) {
      return {
        success: false,
        message: signal.aborted
          ? "REQUEST_CANCELLED"
          : observationFailureReason(error),
      };
    } finally {
      signal.removeEventListener("abort", aborted);
    }
  }
  /** Only the authenticated controller that owns the agent can subscribe. */
  changeVersion(agentId: string): number {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.get(ctx.controllerKey)?.agents.has(agentId)
    )
      return 0;
    return this.bridge.agentEventVersion?.(agentId, ctx.controllerKey) ?? 0;
  }
  /** A wake hint selects observation detail; it never supplies combat authority. */
  combatChangeVersion(agentId: string): number {
    const ctx = agentContext.getStore();
    if (
      !ctx?.initialized ||
      ctx.closed ||
      !this.controllers.get(ctx.controllerKey)?.agents.has(agentId)
    )
      return 0;
    return (
      this.bridge.agentCombatEventVersion?.(agentId, ctx.controllerKey) ?? 0
    );
  }
  async waitForChange(
    agentId: string,
    after: number,
    timeoutMs: number,
    signal?: AbortSignal,
    actionId?: string
  ): Promise<void> {
    const ctx = agentContext.getStore();
    const session = ctx && this.controllers.get(ctx.controllerKey);
    if (!ctx?.initialized || ctx.closed || !session?.agents.has(agentId))
      return;
    const abort = signal
      ? AbortSignal.any([signal, session.closed.signal])
      : session.closed.signal;
    if (abort.aborted) return;
    if (this.bridge.supportsAgentEvents && this.bridge.waitForAgentEvent) {
      await this.bridge.waitForAgentEvent(
        agentId,
        ctx.controllerKey,
        this.bridge.agentGeneration ?? "",
        after,
        timeoutMs,
        abort,
        actionId
      );
    } else {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          abort.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, Math.min(timeoutMs, 1000)));
        abort.addEventListener("abort", done, { once: true });
        if (abort.aborted) done();
      });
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
