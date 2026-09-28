import { protectGoalSchema } from "./protect-policy.js";
import {
  ProtectController,
  type ProtectProgress,
} from "./protect-controller.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { agentContext, type AgentContext } from "../agent/context.js";
import type { AgentService } from "../agent/service.js";
import type { AgentObservation, AgentSnapshot } from "../agent/protocol.js";
import type { ToolCallResult } from "../types.js";
import { ReactiveController, type ControlResult } from "./controller.js";
import { behaviorSchema, type BehaviorProgress } from "./behavior.js";
import { goalSchema, type PolicyState } from "./policy.js";
import { JevDecisionProvider, type DecisionProvider } from "./jev.js";

const selector = {
  agent: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .optional(),
  agent_id: z.string().min(1).max(80).optional(),
};
const limitsSchema = z
  .object({
    duration_ms: z.number().int().min(100).max(300000).default(60000),
    max_actions: z.number().int().min(1).max(1000).default(100),
    max_model_calls: z.number().int().min(0).max(10000).default(300),
  })
  .strict();
export const startGoalSchema = z
  .object({
    action: z.literal("start"),
    ...selector,
    request_id: z.string().min(1).max(128),
    goal: z.union([goalSchema, protectGoalSchema]),
    behavior: behaviorSchema.prefault({}),
    limits: limitsSchema.prefault({}),
    decision: z.enum(["auto", "rules", "jev"]).optional(),
  })
  .strict()
  .refine(
    (a) =>
      Number(a.agent !== undefined) + Number(a.agent_id !== undefined) === 1,
    "Exactly one character selector is required"
  )
  .transform((a) => ({
    ...a,
    decision:
      a.decision ??
      (a.goal.type === "protect" ? ("jev" as const) : ("auto" as const)),
  }))
  .refine(
    (a) => a.goal.type !== "protect" || a.decision === "jev",
    "Protect requires decision:jev"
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
      behavior: behaviorSchema,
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
  input_tokens: number;
  protection?: ProtectProgress;
}
interface RecordEntry {
  status: GoalStatus;
  scope: string;
  ctx: AgentContext;
  progress: PolicyState;
  behaviorProgress: BehaviorProgress;
  abort: AbortController;
  done: Promise<void>;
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
  private starts = new Map<
    string,
    { fingerprint: string; promise: Promise<ToolCallResult>; created: number }
  >();
  private stopping = false;
  private provider: DecisionProvider | undefined;
  constructor(
    private agents: AgentService,
    env: Record<string, string | undefined> = process.env,
    provider?: DecisionProvider
  ) {
    this.provider =
      provider ??
      (env["TYPESAFE_API_KEY"]
        ? new JevDecisionProvider({
            apiKey: env["TYPESAFE_API_KEY"]!,
            ...(env["TYPESAFE_MODEL"] ? { model: env["TYPESAFE_MODEL"] } : {}),
          })
        : undefined);
  }
  private prune() {
    const cutoff = Date.now() - 600000;
    for (const [id, r] of this.records)
      if (r.finished && r.finished < cutoff) this.records.delete(id);
    for (const [id, r] of this.starts)
      if (r.created < cutoff) this.starts.delete(id);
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
      this.starts.set(key, { fingerprint, promise, created: Date.now() });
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
        !terminal(r.status.state) &&
        r.status.state !== "paused" &&
        !caller.signal?.aborted
      ) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            caller.signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, a.wait_ms);
          caller.signal?.addEventListener("abort", done, { once: true });
          void r.done.then(done, done);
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
            if (
              r.status.goal.type === "farm" &&
              !a.behavior.allow_block_breaking
            )
              return {
                success: false,
                message: "FARM_REQUIRES_BLOCK_BREAKING",
              };
            if (
              r.status.goal.type === "protect" &&
              a.behavior.threat_response !== "ignore"
            )
              return {
                success: false,
                message: "PROTECT_REQUIRES_RETALIATION_POLICY",
              };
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
    if (a.goal.type === "protect" && a.behavior.threat_response !== "ignore")
      return { success: false, message: "PROTECT_REQUIRES_RETALIATION_POLICY" };
    if (a.goal.type === "farm" && !a.behavior.allow_block_breaking)
      return { success: false, message: "FARM_REQUIRES_BLOCK_BREAKING" };
    if (
      a.decision === "jev" &&
      (!this.provider || (a.goal.type === "protect" && !this.provider.evaluate))
    )
      return { success: false, message: "JEV_NOT_CONFIGURED" };
    const self = await this.agents.selfState({
      ...(a.agent ? { agent: a.agent } : {}),
      ...(a.agent_id ? { agent_id: a.agent_id } : {}),
    });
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
        input_tokens: 0,
      },
      scope: scope(caller),
      ctx,
      progress: fresh(),
      behaviorProgress: { retreating: false, retreat: fresh() },
      abort: new AbortController(),
      done: Promise.resolve(),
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
    const transport = {
      observe: async (): Promise<AgentObservation> => {
        const result = await agentContext.run(r.ctx, () =>
          this.agents.observe({ agent_id: r.status.agent_id })
        );
        if (!result.success) throw new Error("OBSERVATION_UNAVAILABLE");
        return result.data as AgentObservation;
      },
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
    const provider: DecisionProvider = {
      choose: async (state, choices, signal) => {
        const eligible = Object.keys(choices).filter(
          (k) => k !== "request_plan"
        );
        if (r.status.decision !== "jev" && eligible.length === 1)
          return { choice: eligible[0]!, confidence: 1 };
        if (r.status.decision === "rules" || !this.provider)
          return { choice: "request_plan", confidence: 1 };
        if (r.status.model_calls >= r.status.limits.max_model_calls) {
          r.status.reason = "MODEL_CALL_LIMIT";
          return { choice: "request_plan", confidence: 1 };
        }
        r.status.model_calls++;
        return this.provider.choose(state, choices, signal);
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
        else if (r.status.goal.type === "protect") {
          const goal = r.status.goal;
          const progress = (r.status.protection ??= {
            phase: "starting",
            observed_damage: 0,
            questions: 0,
          });
          const registered = await this.agents.protection(r.status.agent_id, {
            registration: randomUUID(),
            ...(progress.player_entity_id
              ? { player_entity_id: progress.player_entity_id }
              : goal.player_entity_id
                ? { player_entity_id: goal.player_entity_id }
                : { player: goal.player! }),
            max_chase_distance: goal.max_chase_distance,
            aggression_ttl_ms: goal.aggression_ttl_ms,
            allow_player_retaliation: goal.allow_player_retaliation,
            expires_at: r.status.expires_at,
          });
          if (!registered.success)
            throw new Error(registered.message ?? "PROTECTION_UNAVAILABLE");
          const registration =
            registered.data as import("../agent/protocol.js").ProtectionView;
          progress.player_entity_id = registration.player_entity_id;
          progress.player_name = registration.player_name;
          try {
            result = await new ProtectController(transport).run(
              goal,
              registration,
              {
                signal: r.abort.signal,
                maxActions: r.status.limits.max_actions - base.actions,
                expiresAt: r.status.expires_at,
                generation: r.status.generation,
                progress,
                evaluate: async (state, questions, signal) => {
                  if (r.status.model_calls >= r.status.limits.max_model_calls) {
                    r.status.reason = "MODEL_CALL_LIMIT";
                    throw new Error("MODEL_CALL_LIMIT");
                  }
                  if (!this.provider?.evaluate)
                    throw new Error("BATCH_PROVIDER_UNAVAILABLE");
                  r.status.model_calls++;
                  return this.provider.evaluate(state, questions, signal);
                },
                onProgress: (p) => {
                  r.status.actions = base.actions + p.actions;
                  r.status.decisions = base.decisions + p.decisions;
                  r.status.input_tokens = base.tokens + p.inputTokens;
                  r.status.phase = p.phase;
                },
              }
            );
          } finally {
            await this.agents.protection(r.status.agent_id, null);
          }
        } else
          result = await new ReactiveController(transport, provider).run(
            r.status.goal,
            {
              signal: r.abort.signal,
              maxActions: r.status.limits.max_actions - base.actions,
              maxDurationMs: Math.max(100, r.status.expires_at - Date.now()),
              expectedGeneration: r.status.generation,
              progress: r.progress,
              behavior: r.status.behavior,
              behaviorProgress: r.behaviorProgress,
              onProgress: (p) => {
                r.status.actions = base.actions + p.actions;
                r.status.decisions = base.decisions + p.decisions;
                r.status.input_tokens = base.tokens + p.inputTokens;
                r.status.phase = p.phase;
              },
            }
          );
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
      })
      .catch(async (e: unknown) => {
        await this.agents.closed(r.ctx);
        r.status.state = "needs_plan";
        r.status.reason =
          e instanceof Error ? e.message : "CONTROLLER_UNAVAILABLE";
        this.finish(r);
      });
  }
  private finish(r: RecordEntry) {
    if (r.status.goal.type === "protect" && r.status.state === "needs_plan") {
      const progress = (r.status.protection ??= {
        phase: "escalated",
        observed_damage: 0,
        questions: 0,
      });
      progress.escalation ??= {
        reason: r.status.reason,
        created_at: Date.now(),
        required_action: "inspect_and_replan",
      };
      progress.coverage = "impaired";
      progress.phase = r.status.phase = "escalated";
    }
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
    if (r.status.goal.type === "protect") {
      await agentContext
        .run(r.ctx, () => this.agents.protection(r.status.agent_id, null))
        .catch(() => {});
    }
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
