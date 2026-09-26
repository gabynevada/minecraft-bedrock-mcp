import type { SequenceStep } from "../tools/base/tool.js";
import type { ToolCallResult, ToolImage } from "../types.js";

/** Shared ordered execution: retain observations and failures, including partial runs. */
export async function runSequence(
  steps: SequenceStep[],
  execute: (step: SequenceStep, index: number) => Promise<ToolCallResult>,
  delay: (seconds: number) => Promise<void>
): Promise<ToolCallResult> {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 100) {
    return { success: false, message: "Sequence requires 1-100 steps" };
  }
  for (const step of steps) {
    if (
      !step ||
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
    ) {
      return {
        success: false,
        message: "Invalid sequence step or timing/retry options",
      };
    }
  }
  const started = Date.now();
  const results: Array<Record<string, unknown>> = [];
  const images: ToolImage[] = [];
  let failed = 0;
  for (const [index, step] of steps.entries()) {
    let result: ToolCallResult;
    let attempts = 0;
    const invoke = async (): Promise<ToolCallResult> => {
      attempts++;
      try {
        if (step.type === "wait") {
          await delay(step.wait_time ?? 1);
          return { success: true, message: `Waited ${step.wait_time ?? 1}s` };
        }
        return await execute(step, index);
      } catch (error) {
        return { success: false, message: String(error) };
      }
    };
    result = await invoke();
    if (!result.success && step.on_error === "retry") {
      for (
        let retry = 0;
        retry < (step.retry_count ?? 3) && !result.success;
        retry++
      ) {
        await delay(0.5);
        result = await invoke();
      }
    }
    const imageStart = images.length;
    images.push(...(result.images ?? []));
    const { images: _images, ...detail } = result;
    results.push({
      index,
      type: step.type,
      ...(typeof step["tool"] === "string" ? { tool: step["tool"] } : {}),
      attempts,
      ...detail,
      imageStart,
      imageCount: images.length - imageStart,
    });
    if (!result.success) {
      failed++;
      if (step.on_error !== "continue") break;
    }
    if (
      step.type !== "wait" &&
      (step.wait_time ?? 0) > 0 &&
      index < steps.length - 1
    )
      await delay(step.wait_time!);
  }
  return {
    success: failed === 0,
    message:
      `Sequence ${failed ? "failed" : "completed"}: ${results.length}/${steps.length} steps executed, ${failed} failed.\n` +
      results
        .map(
          (r, i) =>
            `Step ${i + 1}: ${typeof r["message"] === "string" ? r["message"] : "Executed"}`
        )
        .join("\n"),
    data: {
      results,
      failed,
      skipped: steps.length - results.length,
      durationMs: Date.now() - started,
    },
    ...(images.length ? { images } : {}),
  };
}
