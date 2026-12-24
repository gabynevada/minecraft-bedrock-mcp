import { requiresIntervention } from "./runtime.js";
import { randomUUID } from "node:crypto";
import type { AgentService } from "../agent/service.js";
import type {
  AgentObservation,
  AgentSnapshot,
  Point,
} from "../agent/protocol.js";
import type { ControlResult } from "./controller.js";
import type { GoalRun } from "./goal-kind.js";

/** A persistent goal's automatic recoveries instead of escalation. */
export interface PersistentRecovery {
  recoveries: number;
  joins: number;
  respawns: number;
  resupplies: number;
  last_reason?: string;
  last_at?: number;
  last_resupply?: string[] | string;
  next_resupply_at?: number;
}
export const freshRecovery = (): PersistentRecovery => ({
  recoveries: 0,
  joins: 0,
  respawns: 0,
  resupplies: 0,
});
/** Between restocks from the same chest, unless the character was revived. */
const RESUPPLY_COOLDOWN_MS = 180000;
/** Armed and carrying healing: nothing a resupply chest needs to add. */
export const kitted = (v: AgentObservation | undefined) =>
  !!v?.inventory.slots.some((i) => i.capability === "melee") &&
  !!v.inventory.slots.some(
    (i) => i.capability === "healing" || i.capability === "regeneration"
  );
/** Wants a restock: the cooldown has passed and the kit is incomplete. */
export const restockWanted = (
  recovery: PersistentRecovery | undefined,
  v: AgentObservation
) => Date.now() >= (recovery?.next_resupply_at ?? 0) && !kitted(v);
export const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
/** Join a suspended character or respawn a dead one; returns what it did. */
export async function revive(
  agents: AgentService,
  selector: { agent?: string; agent_id?: string }
): Promise<"join" | "respawn" | undefined> {
  const status = await agents.execute({ action: "status", ...selector });
  const state = status.data as AgentSnapshot | undefined;
  if (!status.success || !state)
    throw new Error(status.message ?? "AGENT_UNAVAILABLE");
  const action =
    state.lifecycle === "absent"
      ? "join"
      : state.lifecycle === "dead"
        ? "respawn"
        : undefined;
  if (!action) return undefined;
  const result = await agents.execute({
    action,
    ...selector,
    request_id: randomUUID(),
    wait_ms: 10000,
  });
  if (result.outcome === "unknown") throw new Error("RESULT_UNKNOWN");
  if (!result.success)
    throw new Error(result.message ?? `${action.toUpperCase()}_FAILED`);
  return action;
}
/** Bring a persistent character back into the world, alive and equipped. */
export async function prepareCombatant(
  run: GoalRun,
  recovery: PersistentRecovery,
  chest: Point | undefined
) {
  const agent_id = run.status.agent_id;
  const woke = await revive(run.agents, { agent_id });
  if (woke === "join") recovery.joins++;
  if (woke === "respawn") recovery.respawns++;
  const current = await run.agents.selfState({ agent_id });
  run.status.generation = current.generation;
  if (!chest) return;
  // A fresh body has lost its kit; otherwise restock only when short of a
  // weapon or healing, at most once per cooldown.
  if (!woke) {
    if (Date.now() < (recovery.next_resupply_at ?? 0)) return;
    const view = await run.agents.observe({ agent_id });
    if (!view.success || kitted(view.data as AgentObservation)) return;
  }
  try {
    const done = await run.agents.execute({
      action: "behavior",
      agent_id,
      request_id: randomUUID(),
      wait_ms: 31000,
      position: chest,
      behavior: { kind: "resupply", registration: "" },
    });
    if (done.outcome === "unknown") throw new Error("RESULT_UNKNOWN");
    if (!done.success) {
      const left = (done.data as AgentSnapshot | undefined)?.action?.evidence[
        "remaining_distance"
      ];
      throw new Error(
        `${done.message ?? "RESUPPLY_FAILED"}${typeof left === "number" ? ` ${left.toFixed(1)} blocks from the chest` : ""}`
      );
    }
    recovery.resupplies++;
    recovery.last_resupply =
      ((done.data as AgentSnapshot | undefined)?.action?.evidence[
        "taken"
      ] as string[]) ?? [];
  } catch (e) {
    if (e instanceof Error && requiresIntervention(e.message)) throw e;
    // A missing or unreachable chest must not stop the character.
    recovery.last_resupply = e instanceof Error ? e.message : String(e);
  } finally {
    recovery.next_resupply_at = Date.now() + RESUPPLY_COOLDOWN_MS;
  }
}
/** End a registration after a session. A pack that is away cannot answer, but
 * the registration expires there by itself, and the session's own result with
 * its action count must not be lost. */
export async function revoke(end: () => Promise<unknown>): Promise<void> {
  try {
    await end();
  } catch {
    /* It expires with its lease. */
  }
}
export interface Totals {
  actions: number;
  decisions: number;
  inputTokens: number;
}
/** Run bounded sessions. A one-off goal runs one; a persistent goal starts
 * another after each recoverable stop until its limit, cancellation or the
 * model-call budget ends it. */
export async function runSessions(
  run: GoalRun,
  o: {
    persistent: boolean;
    /** One session; total counts the earlier sessions. */
    session: (total: Totals) => Promise<ControlResult>;
    /** Reason recorded when a persistent session fails without one. */
    unavailable: string;
    /** Persistent only: record the recovery before the next session. */
    recovering: (result: ControlResult) => void;
    /** Retry sooner after this reason, e.g. a teleport settling. */
    settling?: string;
  }
): Promise<ControlResult> {
  const total: Totals = { actions: 0, decisions: 0, inputTokens: 0 };
  const started = Date.now();
  let idle = 0;
  for (;;) {
    let result: ControlResult;
    try {
      result = await o.session(total);
    } catch (e) {
      if (run.signal.aborted)
        return {
          state: "cancelled",
          reason: "CANCELLED",
          ...total,
          elapsedMs: Date.now() - started,
        };
      if (!o.persistent) throw e;
      result = {
        state: "needs_plan",
        reason: e instanceof Error ? e.message : o.unavailable,
        actions: 0,
        decisions: 0,
        inputTokens: 0,
        elapsedMs: 0,
      };
    }
    total.actions += result.actions;
    total.decisions += result.decisions;
    total.inputTokens += result.inputTokens;
    if (
      !o.persistent ||
      result.state !== "needs_plan" ||
      requiresIntervention(result.reason) ||
      run.signal.aborted ||
      run.status.reason === "MODEL_CALL_LIMIT" ||
      Date.now() >= run.status.expires_at ||
      run.base.actions + total.actions >= run.status.limits.max_actions
    )
      return { ...result, ...total, elapsedMs: Date.now() - started };
    o.recovering(result);
    // A settling move takes effect on the next tick; everything else backs
    // off while recovery makes no progress (for example, an offline player).
    idle = result.actions > 0 ? 0 : idle + 1;
    await pause(
      result.reason === o.settling
        ? 300
        : Math.min(5000, 250 * 2 ** Math.min(idle, 5)),
      run.signal
    );
  }
}
