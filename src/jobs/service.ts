import { failureDetails } from "../transport/pack-errors.js";
import { createHash, randomUUID } from "node:crypto";
import { agentContext } from "../agent/context.js";
import type { AgentService } from "../agent/service.js";
import type { PackBridge } from "../transport/pack-bridge.js";
import type { ToolCallResult } from "../types.js";
import {
  JOB_LIMITS,
  operationBytes,
  SUBMIT_LIMIT,
  type PackJobInput,
  UPLOAD_PAGE_BYTES,
  type JobInput,
  type JobCreation,
  type JobOperation,
  type JobSummary,
} from "./protocol.js";
import { expandPattern, jobSchema } from "./schema.js";
export class JobService {
  constructor(
    private bridge: Pick<
      PackBridge,
      "enqueueTask" | "supportsJobEvents" | "waitForJob"
    >,
    private agents: Pick<AgentService, "jobActor" | "captureTransfer">
  ) {}
  async execute(raw: unknown): Promise<ToolCallResult> {
    const parsed = jobSchema.safeParse(raw);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    const input = parsed.data as JobInput;
    if (input.action === "blueprint" && input.blocks) {
      const { blocks, wait_ms, ...key } = input;
      let cells;
      try {
        cells = Array.isArray(blocks) ? blocks : expandPattern(blocks);
      } catch (error) {
        return { success: false, message: String(error) };
      }
      // Expanded rows must pass the same coordinate and count checks as explicit cells.
      if (
        !Array.isArray(blocks) &&
        !jobSchema.safeParse({ ...key, blocks: cells }).success
      )
        return {
          success: false,
          message:
            "INVALID_PATTERN: check world bounds and use 1-512 non-empty cells",
        };
      const accepted = await this.dispatch({
        ...key,
        kind: "agent",
        operations: cells.map((cell) => ({ ...cell, type: "build" as const })),
      });
      const state = accepted.data as JobSummary | undefined;
      if (
        !accepted.success ||
        !state?.completion_events ||
        !wait_ms ||
        !["open", "running"].includes(state.state)
      )
        return accepted;
      return this.dispatch(
        {
          action: "status",
          job_id: state.job_id,
          generation: state.generation,
        },
        wait_ms
      );
    }
    return this.dispatch(input);
  }
  private async dispatch(
    input: PackJobInput,
    waitMs = input.wait_ms
  ): Promise<ToolCallResult> {
    const context = agentContext.getStore();
    if (context?.access?.playerId)
      return { success: false, message: "OPERATION_FORBIDDEN" };
    if (!context?.access)
      return { success: false, message: "AUTHENTICATION_REQUIRED" };
    if (
      context.access.role === "agent" &&
      (input.kind === "commands" ||
        input.operations?.some((o) => o.type !== "agent" && o.type !== "build"))
    )
      return { success: false, message: "OPERATION_FORBIDDEN" };
    const actor =
      (input.action === "create" || input.action === "blueprint") &&
      input.kind === "agent"
        ? this.agents.jobActor(input)
        : undefined;
    const transferred = actor && this.agents.captureTransfer(actor);
    const scope = `${context.access.role}:${context.access.principal}`;
    try {
      // A hint only shortens the wait. Always read authoritative, scoped
      // state from the pack, including after timeouts and reconnects.
      if (
        (input.action === "status" || input.action === "results") &&
        waitMs &&
        this.bridge.supportsJobEvents
      )
        await this.bridge.waitForJob(
          input.job_id!,
          scope,
          input.generation!,
          waitMs,
          context.signal
        );
      const r = await this.bridge.enqueueTask({
        type: "jobOp",
        id: randomUUID(),
        scope,
        input,
        ...(actor ? { actor } : {}),
        ...(input.operations
          ? {
              hash: createHash("sha256")
                .update(JSON.stringify(input.operations))
                .digest("hex"),
            }
          : {}),
      });
      let data = r.data;
      if (transferred && r.statusCode >= 0 && data) {
        const { transferred_agent_id, ...summary } = data as JobCreation;
        if (
          transferred_agent_id &&
          summary.generation === input.generation &&
          summary.job_id === input.job_id
        )
          transferred(transferred_agent_id);
        data = summary;
      }
      return {
        success: r.statusCode >= 0,
        message: r.statusMessage,
        data:
          this.bridge.supportsJobEvents &&
          r.statusCode >= 0 &&
          input.action !== "capabilities"
            ? { ...(data as JobSummary), completion_events: true }
            : data,
      };
    } catch (e) {
      return {
        success: false,
        ...failureDetails(e),
        message: String(e).includes("TASK_BYTES_LIMIT")
          ? "APPEND_BYTES_LIMIT"
          : `JOB_TRANSPORT_UNAVAILABLE: ${String(e)}`,
        data: { job_id: input.job_id, generation: input.generation },
      };
    }
  }
  /** Existing batch/build tools use the same native scheduler. */
  async commands(commands: string[], stop: boolean): Promise<ToolCallResult> {
    // Reject invalid commands before sending any prefix to a running job.
    if (
      commands.some((command) => command.length > JOB_LIMITS.commandCharacters)
    )
      return {
        success: false,
        message: `Command exceeds ${JOB_LIMITS.commandCharacters} characters`,
      };
    const cap = await this.execute({ action: "capabilities" });
    if (!cap.success) return cap;
    const key = {
      job_id: `${(cap.data as { server_time: number }).server_time}_${randomUUID()}`,
      generation: (cap.data as { generation: string }).generation,
    };
    const call = (action: JobInput["action"], extra: Partial<JobInput> = {}) =>
      this.execute({ action, ...key, ...extra });
    const on_error = stop ? "stop" : "continue";
    let i = 0;
    const nextPage = () => {
      const operations: JobOperation[] = [];
      let bytes = 0;
      while (i < commands.length && operations.length < SUBMIT_LIMIT) {
        const op = { type: "command" as const, command: commands[i]! };
        const length = operationBytes(op);
        if (operations.length && bytes + length > UPLOAD_PAGE_BYTES) break;
        operations.push(op);
        bytes += length;
        i++;
      }
      return operations;
    };
    let operations = nextPage();
    const submit =
      (cap.data as { submit_commands?: boolean }).submit_commands === true &&
      operations.length > 0 &&
      i === commands.length;
    let state = submit
      ? await this.dispatch({
          action: "submit",
          ...key,
          kind: "commands",
          on_error,
          operations,
        })
      : await call("create", { kind: "commands", on_error });
    // A lost submit acknowledgement may already have started work. Cancel the
    // original key on uncertainty, never reissue it under a different ID.
    if (
      !state.success &&
      !(submit && state.message?.startsWith("JOB_TRANSPORT_UNAVAILABLE"))
    )
      // Without a job no command runs. A full scheduler has room again later.
      return {
        outcome: "not_started",
        retryable: !!state.message?.includes("JOB_CAPACITY"),
        ...state,
      };
    // Once a job exists, even a pre-dispatch failure of a later status
    // request says nothing about commands already handed to the scheduler.
    const interrupted = (failure: ToolCallResult): ToolCallResult => ({
      ...failure,
      outcome: "unknown",
      retryable: false,
      data: { ...key },
    });
    let terminal = false;
    try {
      if (!state.success) return state;
      let seq = 0;
      while (!submit && operations.length) {
        for (;;) {
          state = await call("append", { sequence: seq, operations });
          if (state.success || state.message !== "BACKPRESSURE") break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!state.success) {
          const status = await call("status");
          if (
            status.success &&
            ["failed", "cancelled"].includes((status.data as JobSummary).state)
          ) {
            state = status;
            break;
          }
          return interrupted(state);
        }
        seq++;
        operations = nextPage();
      }
      const current = state.data as JobSummary;
      if (!submit && !["failed", "cancelled"].includes(current.state))
        state = await call("seal");
      while (
        state.success &&
        !["completed", "failed", "cancelled"].includes(
          (state.data as JobSummary).state
        )
      ) {
        if (submit && commands.length <= 25) {
          if (!this.bridge.supportsJobEvents)
            await new Promise((r) => setTimeout(r, 100));
          state = await this.dispatch({ action: "results", ...key }, 1000);
        } else if (this.bridge.supportsJobEvents)
          state = await call("status", { wait_ms: 1000 });
        else {
          await new Promise((r) => setTimeout(r, 100));
          state = await call("status");
        }
      }
      if (!state.success) return interrupted(state);
      const s = state.data as JobSummary;
      terminal = true;
      const details =
        commands.length > 25
          ? undefined
          : "results" in s
            ? state
            : await call("results");
      const receipts =
        (
          details?.data as {
            results?: Array<{
              index: number;
              success: boolean;
              message?: string;
            }>;
          }
        )?.results ?? [];
      const failures = s.failures.map((r) => ({
        i: r.index,
        command: commands[r.index],
        status: r.message ?? "failed",
      }));
      return {
        success: s.state === "completed",
        ...(s.state === "completed"
          ? {}
          : { retryable: false, outcome: "partial" as const }),
        message: `Batch: ${s.succeeded}/${commands.length} commands succeeded, ${s.failed} failed.`,
        data: {
          total: commands.length,
          succeeded: s.succeeded,
          failed: s.failed,
          skipped: commands.length - s.completed,
          stoppedEarly: s.completed < commands.length,
          connectionLost: false,
          failures,
          job_id: s.job_id,
          ...(commands.length <= 25
            ? {
                results: receipts.map((r) => ({
                  i: r.index,
                  command: commands[r.index],
                  success: r.success,
                  status: r.message ?? "ok",
                })),
              }
            : {}),
        },
      };
    } finally {
      if (!terminal) {
        const context = agentContext.getStore()!;
        await agentContext.run({ ...context, signal: undefined }, async () => {
          try {
            await call("cancel");
          } catch {
            /* outcome remains queryable by job ID */
          }
        });
      }
    }
  }
}
