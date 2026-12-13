import { protectGoalSchema, type ProtectGoal } from "./protect-policy.js";
import type { ProtectProgress } from "./protect-controller.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { agentSelectorFields, withAgentSelector } from "../agent/schema.js";
import { agentContext, type AgentContext } from "../agent/context.js";
import type { AgentService } from "../agent/service.js";
import type {
  AgentObservation,
  AgentSnapshot,
  ObservationProfile,
} from "../agent/protocol.js";
import type { ToolCallResult } from "../types.js";
import type { ControlResult } from "./controller.js";
import { behaviorSchema, type BehaviorProgress } from "./behavior.js";
import { goalSchema, type ControlGoal, type PolicyState } from "./policy.js";
import { budgetedProvider } from "./runtime.js";
import { configuredJev, type DecisionProvider } from "./jev.js";
import type { GoalKind } from "./goal-kind.js";
import { reactiveGoal } from "./reactive-goal.js";
import { protectGoal } from "./protect-goal.js";
import { huntGoalSchema, type HuntGoal } from "./hunt-policy.js";
import type { HuntProgress } from "./hunt-controller.js";
import { huntGoal } from "./hunt-goal.js";
import { revive } from "./persistent.js";

const limitsSchema = z
  .object({
    duration_ms: z.number().int().min(100).max(86400000).default(60000),
    max_actions: z.number().int().min(1).max(100000).default(100),
    max_model_calls: z.number().int().min(0).max(10000).default(300),
  })
  .strict();
type Goal = ControlGoal | ProtectGoal | HuntGoal;
const kinds: Record<Goal["type"], GoalKind<Goal>> = {
  follow: reactiveGoal,
  farm: reactiveGoal,
  retreat: reactiveGoal,
  protect: protectGoal,
  hunt: huntGoal,
};
const kindOf = (goal: Goal) => kinds[goal.type];
// Strict variants expose dependent fields and keep execution and discovery aligned.
const ordinaryProtection = z
  .union([
    protectGoalSchema.safeExtend({
      player: z.string().min(1).max(128),
      player_entity_id: z.never().optional(),
      persistent: z.literal(false).default(false),
      resupply: z.never().optional(),
      navigation: z.strictObject({ recovery: z.literal("never") }).optional(),
    }),
    protectGoalSchema.safeExtend({
      player_entity_id: z.string().min(1).max(128),
      player: z.never().optional(),
      persistent: z.literal(false).default(false),
      resupply: z.never().optional(),
      navigation: z.strictObject({ recovery: z.literal("never") }).optional(),
    }),
  ])
  .meta({ id: "goalOrdinaryProtection" });
const persistentProtection = protectGoalSchema
  .safeExtend({
    player: z.string().min(1).max(128),
    player_entity_id: z.never().optional(),
    persistent: z.literal(true),
  })
  .meta({ id: "goalPersistentProtection" });
const ordinaryLimits = limitsSchema
  .extend({
    duration_ms: z.number().int().min(100).max(300000).default(60000),
    max_actions: z.number().int().min(1).max(1000).default(100),
  })
  .meta({ id: "goalOrdinaryLimits" });
const sharedBehavior = behaviorSchema.meta({ id: "goalBehavior" });
const combatBehavior = behaviorSchema
  .extend({ threat_response: z.literal("ignore").default("ignore") })
  .meta({ id: "goalCombatBehavior" });
const startFields = {
  action: z.literal("start"),
  ...agentSelectorFields,
  request_id: z.string().min(1).max(128),
  behavior: sharedBehavior.prefault({}),
  limits: ordinaryLimits.prefault({}),
};
export const startGoalSchema = z.union(
  [
    z.strictObject({
      ...startFields,
      goal: z.union([goalSchema.options[0], goalSchema.options[2]]),
      decision: z.enum(["auto", "rules", "jev"]).default("auto"),
    }),
    z.strictObject({
      ...startFields,
      goal: goalSchema.options[1],
      behavior: behaviorSchema.extend({
        allow_block_breaking: z.literal(true),
      }),
      decision: z.enum(["auto", "rules", "jev"]).default("auto"),
    }),
    z.strictObject({
      ...startFields,
      goal: huntGoalSchema.meta({ id: "goalHunt" }),
      behavior: combatBehavior.prefault({}),
      decision: z.literal("jev").default("jev"),
    }),
    z.strictObject({
      ...startFields,
      goal: ordinaryProtection,
      behavior: combatBehavior.prefault({}),
      decision: z.literal("jev").default("jev"),
    }),
    z.strictObject({
      ...startFields,
      goal: persistentProtection,
      behavior: combatBehavior.prefault({}),
      limits: limitsSchema.meta({ id: "goalPersistentLimits" }).prefault({}),
      decision: z.literal("jev").default("jev"),
    }),
  ].map(withAgentSelector)
);
export const goalToolSchema = z.union([
  startGoalSchema,
  z.object({ action: z.literal("list") }).strict(),
  z
    .object({
      action: z.literal("wait"),
      goal_id: z.string().uuid(),
      wait_ms: z.number().int().min(0).max(10000).default(10000),
    })
    .strict(),
  z
    .object({
      action: z.enum(["status", "pause", "resume", "cancel"]),
      goal_id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      action: z.literal("update"),
      goal_id: z.string().uuid(),
      behavior: sharedBehavior,
    })
    .strict(),
]);
type Start = z.infer<typeof startGoalSchema>;
type State =
  | "running"
  | "pausing"
  | "paused"
  | "cancelling"
  | "completed"
  | "needs_plan"
  | "cancelled"
  | "limit";
export interface GoalStatus {
  goal_id: string;
  agent_id: string;
  generation: string;
  state: State;
  reason: string;
  goal: Start["goal"];
  behavior: Start["behavior"];
  limits: Start["limits"];
  decision: Start["decision"];
  created_at: number;
  expires_at: number;
  phase: string;
  actions: number;
  decisions: number;
  model_calls: number;
  model_attempts: number;
  input_tokens: number;
  protection?: ProtectProgress;
  hunt?: HuntProgress;
}
interface RecordEntry {
  status: GoalStatus;
  scope: string;
  ctx: AgentContext;
  progress: PolicyState;
  behaviorProgress: BehaviorProgress;
  abort: AbortController;
  done: Promise<void>;
  waiters: Set<() => void>;
  lock: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  finished?: number;
  requested?: "paused" | "cancelled" | "limit";
}
const terminal = (s: State) =>
  ["completed", "needs_plan", "cancelled", "limit"].includes(s);
const fresh = (): PolicyState => ({
  harvested: false,
  failures: 0,
  searches: 0,
});
const scope = (ctx: AgentContext) =>
  JSON.stringify([ctx.access?.role, ctx.access?.principal]);
/** Shared application service; authenticated principals own goals, not HTTP connections. */
export class GoalService {
  private records = new Map<string, RecordEntry>();
  get waiterCount() {
    let count = 0;
    for (const r of this.records.values()) count += r.waiters.size;
    return count;
  }
  private starts = new Map<
    string,
    {
      fingerprint: string;
      promise: Promise<ToolCallResult>;
      settledAt?: number;
      goalId?: string;
    }
  >();
  private stopping = false;
  private provider: DecisionProvider | undefined;
  constructor(
    private agents: AgentService,
    env: Record<string, string | undefined> = process.env,
    provider?: DecisionProvider
  ) {
    this.provider =
      provider ?? (env["TYPESAFE_API_KEY"] ? configuredJev(env) : undefined);
  }
  private prune() {
    const cutoff = Date.now() - 600000;
    for (const [id, r] of this.records)
      if (r.finished && r.finished < cutoff) this.records.delete(id);
    for (const [id, r] of this.starts)
      if (
        r.settledAt !== undefined &&
        r.settledAt < cutoff &&
        (!r.goalId || !this.records.has(r.goalId))
      )
        this.starts.delete(id);
  }
  private result(r: RecordEntry): ToolCallResult {
    return { success: true, data: structuredClone(r.status) };
  }
  async execute(raw: unknown): Promise<ToolCallResult> {
    const input = goalToolSchema.safeParse(raw);
    if (!input.success) return { success: false, message: input.error.message };
    const caller = agentContext.getStore();
    if (!caller?.access || !caller.initialized || caller.closed)
      return { success: false, message: "AUTHENTICATION_REQUIRED" };
    if (caller.access.playerId)
      return { success: false, message: "OPERATION_FORBIDDEN" };
    if (this.stopping) return { success: false, message: "SERVER_STOPPING" };
    this.prune();
    const a = input.data;
    if (a.action === "list")
      return {
        success: true,
        data: {
          goals: [...this.records.values()]
            .filter((r) => r.scope === scope(caller))
            .map((r) => structuredClone(r.status)),
        },
      };
    if (a.action === "start") {
      const key = JSON.stringify([scope(caller), a.request_id]);
      const fingerprint = JSON.stringify(a);
      const old = this.starts.get(key);
      if (old) {
        if (old.fingerprint !== fingerprint)
          return { success: false, message: "REQUEST_ID_CONFLICT" };
        const first = await old.promise;
        const r = this.records.get(
          (first.data as GoalStatus | undefined)?.goal_id ?? ""
        );
        return r ? this.result(r) : first;
      }
      if (this.starts.size >= 1024)
        return { success: false, message: "GOAL_CAPACITY" };
      const promise = agentContext
        .run({ ...caller, signal: undefined }, () => this.start(a, caller))
        .catch(() => ({ success: false, message: "GOAL_START_UNAVAILABLE" }));
      this.starts.set(key, { fingerprint, promise });
      void promise.then((result: ToolCallResult) => {
        const entry = this.starts.get(key);
        if (!entry || entry.promise !== promise) return;
        entry.settledAt = Date.now();
        const id = (result.data as GoalStatus | undefined)?.goal_id;
        if (id) entry.goalId = id;
      });
      return promise;
    }
    const r = this.records.get(a.goal_id);
    if (!r || r.scope !== scope(caller))
      return { success: false, message: "GOAL_NOT_FOUND" };
    if (a.action === "status") return this.result(r);
    if (a.action === "wait") {
      // Do not take the mutation lock: cancellation/pause must still be able
      // to finish the goal. Cancelling a waiter does not cancel its goal.
      if (
        a.wait_ms > 0 &&
        !terminal(r.status.state) &&
        r.status.state !== "paused" &&
        !caller.signal?.aborted
      ) {
        if (r.waiters.size >= 64)
          return { success: false, message: "GOAL_WAITER_CAPACITY" };
        await new Promise<void>((resolve) => {
          const done = () => {
            r.waiters.delete(done);
            clearTimeout(timer);
            caller.signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, a.wait_ms);
          caller.signal?.addEventListener("abort", done, { once: true });
          r.waiters.add(done);
          if (caller.signal?.aborted) done();
        });
      }
      return caller.signal?.aborted
        ? { success: false, message: "REQUEST_CANCELLED" }
        : this.result(r);
    }
    return agentContext
      .run({ ...caller, signal: undefined }, () =>
        this.serial(r, async () => {
          if (a.action === "pause" || a.action === "cancel") {
            await this.halt(r, a.action === "pause" ? "paused" : "cancelled");
          } else if (a.action === "update") {
            if (r.status.state !== "paused")
              return { success: false, message: "PAUSE_GOAL_BEFORE_UPDATE" };
            const invalid = kindOf(r.status.goal).validate(
              r.status.goal,
              a.behavior
            );
            if (invalid) return { success: false, message: invalid };
            r.status.behavior = a.behavior;
          } else if (a.action === "resume") {
            if (r.status.state === "running") return this.result(r);
            if (r.status.state !== "paused")
              return { success: false, message: "GOAL_NOT_PAUSED" };
            if (Date.now() >= r.status.expires_at) {
              await this.halt(r, "limit");
              return this.result(r);
            }
            const current = await this.agents.selfState({
              agent_id: r.status.agent_id,
            });
            if (current.generation !== r.status.generation) {
              r.status.state = "needs_plan";
              r.status.reason = "WORLD_OR_CHARACTER_CHANGED";
              this.finish(r);
              return this.result(r);
            }
            this.agents.opened(r.ctx);
            let handoff: ToolCallResult;
            try {
              handoff = await this.agents.delegate(
                { agent_id: r.status.agent_id },
                r.ctx
              );
            } catch {
              await this.agents.closed(r.ctx);
              throw new Error("HANDOFF_RESULT_UNKNOWN");
            }
            if (!handoff.success) {
              await this.agents.closed(r.ctx);
              return handoff;
            }
            delete r.requested;
            this.launch(r);
          }
          return this.result(r);
        })
      )
      .catch(() => ({ success: false, message: "GOAL_OPERATION_UNAVAILABLE" }));
  }
  private serial<T>(r: RecordEntry, fn: () => Promise<T>): Promise<T> {
    const next = r.lock.then(fn);
    r.lock = next.then(
      () => {},
      () => {}
    );
    return next;
  }
  private async start(a: Start, caller: AgentContext): Promise<ToolCallResult> {
    const kind = kindOf(a.goal);
    const invalid = kind.validate(a.goal, a.behavior);
    if (invalid) return { success: false, message: invalid };
    if (
      a.decision === "jev" &&
      (!this.provider || (kind.batch && !this.provider.evaluate))
    )
      return { success: false, message: "JEV_NOT_CONFIGURED" };
    const selector = {
      ...(a.agent ? { agent: a.agent } : {}),
      ...(a.agent_id ? { agent_id: a.agent_id } : {}),
    };
    // A persistent goal may start suspended or dead; bring it back first.
    if (kind.persistent(a.goal))
      try {
        await revive(this.agents, selector);
      } catch (e) {
        return {
          success: false,
          message: e instanceof Error ? e.message : "AGENT_UNAVAILABLE",
        };
      }
    const self = await this.agents.selfState(selector);
    if (this.stopping) return { success: false, message: "SERVER_STOPPING" };
    if (!self.agent_id || self.lifecycle !== "alive")
      return { success: false, message: "NOT_JOINED" };
    if (
      [...this.records.values()].some(
        (r) => r.status.agent_id === self.agent_id && !terminal(r.status.state)
      )
    )
      return { success: false, message: "GOAL_ALREADY_EXISTS" };
    if (
      this.records.size >= 1024 ||
      [...this.records.values()].filter((r) => !terminal(r.status.state))
        .length >= 64
    )
      return { success: false, message: "GOAL_CAPACITY" };
    const now = Date.now();
    const ctx: AgentContext = {
      controllerKey: randomUUID(),
      agentId: caller.agentId,
      initialized: true,
      closed: false,
      ...(caller.access ? { access: { ...caller.access } } : {}),
    };
    const r: RecordEntry = {
      status: {
        goal_id: randomUUID(),
        agent_id: self.agent_id,
        generation: self.generation,
        state: "running",
        reason: "STARTING",
        goal: a.goal,
        behavior: a.behavior,
        limits: a.limits,
        decision: a.decision,
        created_at: now,
        expires_at: now + a.limits.duration_ms,
        phase: a.goal.type,
        actions: 0,
        decisions: 0,
        model_calls: 0,
        model_attempts: 0,
        input_tokens: 0,
      },
      scope: scope(caller),
      ctx,
      progress: fresh(),
      behaviorProgress: { retreating: false, retreat: fresh() },
      abort: new AbortController(),
      done: Promise.resolve(),
      waiters: new Set(),
      lock: Promise.resolve(),
    };
    // Lifecycle commands discovered through list must wait for initial handoff.
    let unlock!: () => void;
    r.lock = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.records.set(r.status.goal_id, r);
    this.agents.opened(ctx);
    try {
      const handoff = await this.agents.delegate(
        { agent_id: self.agent_id },
        ctx
      );
      if (!handoff.success) {
        r.status.state = "needs_plan";
        r.status.reason = handoff.message ?? "CONTROL_UNAVAILABLE";
        await this.agents.closed(ctx);
        this.finish(r);
        return { ...handoff, data: structuredClone(r.status) };
      }
      if (this.stopping) {
        await this.agents.closed(ctx);
        r.status.state = "cancelled";
        r.status.reason = "SERVER_STOPPING";
        this.finish(r);
        return this.result(r);
      }
      this.launch(r);
      r.timer = setTimeout(
        () => {
          void this.serial(r, () => this.halt(r, "limit"));
        },
        Math.max(1, r.status.expires_at - Date.now())
      );
      r.timer.unref();
      return this.result(r);
    } catch {
      await this.agents.closed(ctx);
      r.status.state = "needs_plan";
      r.status.reason = "HANDOFF_RESULT_UNKNOWN";
      this.finish(r);
      return {
        success: false,
        message: r.status.reason,
        data: structuredClone(r.status),
      };
    } finally {
      unlock();
    }
  }
  private launch(r: RecordEntry) {
    r.abort = new AbortController();
    r.status.state = "running";
    r.status.reason = "RUNNING";
    const base = {
      actions: r.status.actions,
      decisions: r.status.decisions,
      tokens: r.status.input_tokens,
    };
    let observedVersion = 0;
    const transport = {
      observe: async (
        signal?: AbortSignal,
        profile?: ObservationProfile
      ): Promise<AgentObservation> => {
        agentContext.run(r.ctx, () => {
          // Inspect the previous observation cursor before replacing it. A
          // known hit/threat needs combat detail immediately, avoiding an
          // escort read followed by another bridge round trip to upgrade it.
          if (
            profile === "escort" &&
            this.agents.combatChangeVersion(r.status.agent_id) > observedVersion
          )
            profile = "combat";
          observedVersion = this.agents.changeVersion(r.status.agent_id);
        });
        const result = await agentContext.run({ ...r.ctx, signal }, () =>
          this.agents.observe({ agent_id: r.status.agent_id }, profile)
        );
        if (!result.success)
          throw new Error(result.message ?? "OBSERVATION_UNAVAILABLE");
        return result.data as AgentObservation;
      },
      waitForChange: (timeoutMs: number, signal?: AbortSignal): Promise<void> =>
        agentContext.run(r.ctx, () =>
          this.agents.waitForChange(
            r.status.agent_id,
            observedVersion,
            timeoutMs,
            signal
          )
        ),
      // Finish and record an in-flight native receipt before releasing control on pause.
      act: async (
        input: Parameters<AgentService["execute"]>[0]
      ): Promise<AgentSnapshot> => {
        const result = await agentContext.run(r.ctx, () =>
          this.agents.execute({ ...input, agent_id: r.status.agent_id })
        );
        const snapshot = result.data as AgentSnapshot | undefined;
        if (!result.success && !snapshot?.action)
          throw new Error("ACTION_UNAVAILABLE");
        return snapshot!;
      },
    };
    r.done = agentContext
      .run(r.ctx, async () => {
        let result: ControlResult;
        if (
          base.actions >= r.status.limits.max_actions ||
          Date.now() >= r.status.expires_at
        )
          result = {
            state: "limit",
            reason: "CONTROL_LIMIT",
            actions: 0,
            decisions: 0,
            inputTokens: 0,
            elapsedMs: 0,
          };
        else
          result = await kindOf(r.status.goal).run(r.status.goal, {
            status: r.status,
            signal: r.abort.signal,
            transport,
            base,
            agents: this.agents,
            provider:
              this.provider &&
              budgetedProvider(this.provider, r.status.agent_id, r.status),
            progress: r.progress,
            behaviorProgress: r.behaviorProgress,
          });
        r.status.actions = base.actions + result.actions;
        r.status.decisions = base.decisions + result.decisions;
        r.status.input_tokens = base.tokens + result.inputTokens;
        // Cleanup is a barrier: do not report paused/completed while native control is owned.
        await this.agents.closed(r.ctx);
        r.status.state =
          result.state === "cancelled"
            ? (r.requested ?? "cancelled")
            : result.state;
        if (r.status.reason === "MODEL_CALL_LIMIT") {
          r.status.state = "limit";
        } else
          r.status.reason =
            result.state === "cancelled"
              ? r.requested === "limit"
                ? "CONTROL_LIMIT"
                : r.requested === "paused"
                  ? "PAUSED"
                  : "CANCELLED"
              : result.reason;
        if (terminal(r.status.state)) this.finish(r);
        else this.wake(r);
      })
      .catch(async (e: unknown) => {
        await this.agents.closed(r.ctx);
        r.status.state = "needs_plan";
        r.status.reason =
          e instanceof Error ? e.message : "CONTROLLER_UNAVAILABLE";
        this.finish(r);
      });
  }
  private wake(r: RecordEntry) {
    for (const done of r.waiters) done();
  }
  private finish(r: RecordEntry) {
    this.wake(r);
    if (r.status.state === "needs_plan")
      kindOf(r.status.goal).escalated?.(r.status);
    if (r.timer) clearTimeout(r.timer);
    r.finished = Date.now();
  }
  private async halt(r: RecordEntry, state: "paused" | "cancelled" | "limit") {
    if (terminal(r.status.state)) return;
    if (r.status.state === "paused") {
      if (state === "paused") return;
      r.status.state = state;
      r.status.reason = state === "limit" ? "CONTROL_LIMIT" : "CANCELLED";
      this.finish(r);
      return;
    }
    r.requested = state;
    r.status.state = state === "paused" ? "pausing" : "cancelling";
    r.abort.abort();
    const release = kindOf(r.status.goal).release;
    if (release)
      await agentContext
        .run(r.ctx, () => release(r.status, this.agents))
        .catch(() => {});
    await r.done;
  }
  async stop() {
    this.stopping = true;
    await Promise.all([...this.starts.values()].map((s) => s.promise));
    await Promise.all(
      [...this.records.values()].map((r) =>
        this.serial(r, () => this.halt(r, "cancelled"))
      )
    );
  }
}
