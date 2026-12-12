import { agentContext } from "../agent/context.js";
import {
  SequenceBudget,
  RECEIPT_BYTES,
  type ReserveSequenceBytes,
} from "../resources/sequence-budget.js";
import { failureDetails } from "../transport/pack-errors.js";
import type { SequenceStep } from "../tools/base/tool.js";
import { SequenceResults } from "../resources/sequence-results.js";
import type { ToolCallResult } from "../types.js";

export function cancelledResult(
  message = "Sequence cancelled"
): ToolCallResult {
  return {
    success: false,
    message,
    code: "CANCELLED",
    outcome: "cancelled",
    retryable: false,
  };
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Operation cancelled");
}

/** Reject promptly and remove the abort listener after either outcome. */
export function abortableDelay(
  seconds: number,
  signal?: AbortSignal
): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, seconds * 1000);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason ?? new Error("Operation cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Validate all execution controls before invoking even the first child. */
export function validateSequenceSteps(steps: unknown): string | undefined {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 100)
    return "Sequence requires 1-100 steps";
  for (const step of steps) {
    if (
      !step ||
      typeof step !== "object" ||
      typeof step.type !== "string" ||
      !step.type ||
      (step.wait_time !== undefined &&
        (!Number.isFinite(step.wait_time) ||
          step.wait_time < 0 ||
          step.wait_time > 60)) ||
      (step.on_error !== undefined &&
        !["stop", "continue", "retry"].includes(step.on_error)) ||
      (step.retry_count !== undefined &&
        (!Number.isInteger(step.retry_count) ||
          step.retry_count < 1 ||
          step.retry_count > 10))
    )
      return "Invalid sequence step or timing/retry options";
  }
  return undefined;
}

function wasCancelled(result: ToolCallResult): boolean {
  const data = result.data as { status?: unknown } | undefined;
  return (
    result.outcome === "cancelled" ||
    result.code === "CANCELLED" ||
    data?.status === "cancelled"
  );
}

function canRetry(result: ToolCallResult): boolean {
  const data = result.data as
    | { outcome?: unknown; retryable?: unknown }
    | undefined;
  return (
    !wasCancelled(result) &&
    result.retryable !== false &&
    (result.outcome === undefined || result.outcome === "not_started") &&
    data?.retryable !== false &&
    (data?.outcome === undefined || data.outcome === "not_started") &&
    (result.retryable === true || result.outcome === "not_started")
  );
}

const directBudget = new SequenceBudget();

/** Shared ordered execution: retain observations and failures, including partial runs. */
export async function runSequence(
  steps: SequenceStep[],
  execute: (step: SequenceStep, index: number) => Promise<ToolCallResult>,
  delay: (seconds: number) => Promise<void>,
  signal?: AbortSignal
): Promise<ToolCallResult> {
  const invalid = validateSequenceSteps(steps);
  if (invalid)
    return {
      success: false,
      message: invalid,
      outcome: "not_started",
      retryable: false,
    };
  const run = (reserve: ReserveSequenceBytes) =>
    executeSequence(steps, execute, delay, reserve, signal);
  const reserve = agentContext.getStore()?.reserveSequenceBytes;
  return reserve ? run(reserve) : directBudget.run("direct", run);
}

async function executeSequence(
  steps: SequenceStep[],
  execute: (step: SequenceStep, index: number) => Promise<ToolCallResult>,
  delay: (seconds: number) => Promise<void>,
  reserve: ReserveSequenceBytes,
  signal?: AbortSignal
): Promise<ToolCallResult> {
  if (!signal?.aborted && !reserve(RECEIPT_BYTES))
    return {
      success: false,
      message:
        "Sequence result capacity is busy. No steps started. Retry later.",
      code: "SEQUENCE_CAPACITY",
      outcome: "not_started",
      retryable: true,
    };
  const started = Date.now();
  const results = new SequenceResults(reserve);
  let failed = 0;
  let waitError: string | undefined;
  let cancelled = signal?.aborted ?? false;
  // Even custom/test delays must respect cancellation. Real delays also cancel their timer.
  const wait = async (seconds: number): Promise<void> => {
    throwIfAborted(signal);
    let abort: (() => void) | undefined;
    try {
      await (signal
        ? Promise.race([
            delay(seconds),
            new Promise<never>((_resolve, reject) => {
              abort = () =>
                reject(signal.reason ?? new Error("Operation cancelled"));
              signal.addEventListener("abort", abort, { once: true });
              if (signal.aborted) abort();
            }),
          ])
        : delay(seconds));
      throwIfAborted(signal);
    } finally {
      if (abort) signal?.removeEventListener("abort", abort);
    }
  };
  for (const [index, step] of steps.entries()) {
    if (cancelled || signal?.aborted) {
      cancelled = true;
      break;
    }
    let attempts = 0;
    const invoke = async (): Promise<ToolCallResult> => {
      if (signal?.aborted) return cancelledResult();
      attempts++;
      try {
        if (step.type === "wait") {
          await wait(step.wait_time ?? 1);
          return { success: true, message: `Waited ${step.wait_time ?? 1}s` };
        }
        return await execute(step, index);
      } catch (error) {
        const details = failureDetails(error);
        return signal?.aborted && details.outcome !== "unknown"
          ? cancelledResult()
          : { success: false, message: String(error), ...details };
      }
    };
    let result = await invoke();
    if (!result.success && step.on_error === "retry") {
      for (
        let retry = 0;
        retry < (step.retry_count ?? 3) &&
        !result.success &&
        canRetry(result) &&
        !signal?.aborted;
        retry++
      ) {
        try {
          await wait(0.5);
        } catch (error) {
          result = signal?.aborted
            ? cancelledResult()
            : { success: false, message: String(error) };
          break;
        }
        result = await invoke();
      }
    }
    const child = result.data as { outcome?: unknown } | undefined;
    if (!result.success && child?.outcome === "unknown")
      result = { ...result, outcome: "unknown", retryable: false };
    results.append(step, attempts, result);
    cancelled = !!signal?.aborted || wasCancelled(result);
    if (!result.success) failed++;
    if (cancelled || (!result.success && step.on_error !== "continue")) break;
    if (
      step.type !== "wait" &&
      (step.wait_time ?? 0) > 0 &&
      index < steps.length - 1
    ) {
      try {
        await wait(step.wait_time!);
      } catch (error) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        failed++;
        waitError = String(error);
        break;
      }
    }
  }
  return {
    success: !cancelled && failed === 0,
    ...(results.unknown
      ? { outcome: "unknown" as const, retryable: false }
      : cancelled
        ? { code: "CANCELLED", outcome: "cancelled" as const, retryable: false }
        : failed
          ? { retryable: false }
          : {}),
    message:
      `Sequence ${cancelled ? "cancelled" : failed ? "failed" : "completed"}: ${results.length}/${steps.length} steps executed, ${failed} failed.` +
      results.message(),
    data: results.finish({
      failed,
      skipped: steps.length - results.length,
      cancelled,
      ...(waitError ? { waitError: waitError.slice(0, 1024) } : {}),
      durationMs: Date.now() - started,
    }),
    ...(results.images.length ? { images: results.images } : {}),
  };
}
