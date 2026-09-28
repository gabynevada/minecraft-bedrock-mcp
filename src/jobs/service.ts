import { createHash, randomUUID } from "node:crypto";
import { agentContext } from "../agent/context.js";
import type { AgentService } from "../agent/service.js";
import type { PackBridge } from "../transport/pack-bridge.js";
import type { ToolCallResult } from "../types.js";
import type { JobInput, JobSummary } from "./protocol.js";
import { jobSchema } from "./schema.js";
export class JobService {
  constructor(
    private bridge: Pick<PackBridge, "enqueueTask">,
    private agents: AgentService
  ) {}
  async execute(raw: unknown): Promise<ToolCallResult> {
    const parsed = jobSchema.safeParse(raw);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    const input = parsed.data as JobInput;
    const context = agentContext.getStore();
    if (!context?.access)
      return { success: false, message: "AUTHENTICATION_REQUIRED" };
    if (
      context.access.role === "agent" &&
      (input.kind === "commands" ||
        input.operations?.some((o) => o.type !== "agent"))
    )
      return { success: false, message: "OPERATION_FORBIDDEN" };
    const actor =
      input.action === "create" && input.kind === "agent"
        ? this.agents.jobActor(input)
        : undefined;
    try {
      const r = await this.bridge.enqueueTask({
        type: "jobOp",
        id: randomUUID(),
        scope: `${context.access.role}:${context.access.principal}`,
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
      return {
        success: r.statusCode >= 0,
        message: r.statusMessage,
        data: r.data,
      };
    } catch (e) {
      return {
        success: false,
        message: String(e).includes("TASK_BYTES_LIMIT")
          ? "APPEND_BYTES_LIMIT"
          : `JOB_TRANSPORT_UNAVAILABLE: ${String(e)}`,
        data: { job_id: input.job_id, generation: input.generation },
      };
    }
  }
  /** Existing batch/build tools use the same native scheduler. */
  async commands(commands: string[], stop: boolean): Promise<ToolCallResult> {
    const cap = await this.execute({ action: "capabilities" });
    if (!cap.success) return cap;
    const key = {
      job_id: `${(cap.data as { server_time: number }).server_time}_${randomUUID()}`,
      generation: (cap.data as { generation: string }).generation,
    };
    const call = (action: JobInput["action"], extra: Partial<JobInput> = {}) =>
      this.execute({ action, ...key, ...extra });
    let state = await call("create", {
      kind: "commands",
      on_error: stop ? "stop" : "continue",
    });
    if (!state.success) return state;
    try {
      let seq = 0;
      for (let i = 0; i < commands.length;) {
        state = await call("append", {
          sequence: seq,
          operations: commands
            .slice(i, i + 512)
            .map((command) => ({ type: "command" as const, command })),
        });
        if (!state.success && state.message === "BACKPRESSURE") {
          await new Promise((r) => setTimeout(r, 100));
          continue;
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
          return state;
        }
        i += 512;
        seq++;
      }
      const current = state.data as JobSummary;
      if (!["failed", "cancelled"].includes(current.state))
        state = await call("seal");
      while (
        state.success &&
        !["completed", "failed", "cancelled"].includes(
          (state.data as JobSummary).state
        )
      ) {
        await new Promise((r) => setTimeout(r, 100));
        state = await call("status");
      }
      if (!state.success) return state;
      const s = state.data as JobSummary;
      const details = await call("results");
      const receipts =
        (
          details.data as {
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
