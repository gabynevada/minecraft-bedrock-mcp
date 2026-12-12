import { z } from "zod";
import {
  agentJobStepSchema,
  agentSelectorFields,
  withAgentSelector,
} from "../agent/schema.js";
import { JOB_LIMITS } from "./protocol.js";
const point = z.strictObject({
  x: z.number().int().min(-30_000_000).max(30_000_000),
  y: z.number().int().min(-64).max(319),
  z: z.number().int().min(-30_000_000).max(30_000_000),
});
const states = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional();
const block = z.string().min(1).max(256);
const agentOperation = z.strictObject({
  type: z.literal("agent"),
  input: agentJobStepSchema,
});
export const commandSchema = z.string().max(JOB_LIMITS.commandCharacters);
const operation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("command"), command: commandSchema }),
  z.strictObject({ type: z.literal("set"), position: point, block, states }),
  z
    .strictObject({
      type: z.literal("fill"),
      from: point,
      to: point,
      block,
      states,
    })
    .refine(
      (a) =>
        (Math.abs(a.from.x - a.to.x) + 1) *
          (Math.abs(a.from.y - a.to.y) + 1) *
          (Math.abs(a.from.z - a.to.z) + 1) <=
        4096,
      "Split fills into at most 4096 blocks"
    ),
  agentOperation,
]);
const identity = {
  job_id: z
    .string()
    .min(1)
    .max(96)
    .describe("Client-generated timestamp_uuid; retain for retries"),
  generation: z
    .string()
    .min(1)
    .max(128)
    .describe("World generation from capabilities; retain when resuming"),
};
function makeJobSchema(restricted: boolean) {
  return z.union([
    z.strictObject({ action: z.literal("capabilities") }),
    withAgentSelector(
      z.strictObject({
        action: z.literal("create"),
        ...identity,
        kind: z.literal("agent"),
        ...agentSelectorFields,
        on_error: z.enum(["stop", "continue"]).optional(),
      })
    ),
    ...(!restricted
      ? [
          z.strictObject({
            action: z.literal("create"),
            ...identity,
            kind: z.literal("commands"),
            on_error: z.enum(["stop", "continue"]).optional(),
          }),
        ]
      : []),
    z.strictObject({
      action: z.literal("append"),
      ...identity,
      sequence: z.number().int().nonnegative(),
      operations: z
        .array(restricted ? agentOperation : operation)
        .min(1)
        .max(JOB_LIMITS.append),
    }),
    z.strictObject({
      action: z.enum(["seal", "cancel"]),
      ...identity,
    }),
    z.strictObject({
      action: z.literal("status"),
      wait_ms: z.number().int().min(0).max(1000).optional(),
      ...identity,
    }),
    z.strictObject({
      action: z.literal("results"),
      ...identity,
      after: z.number().int().min(-1).optional(),
    }),
  ]);
}
export const jobSchema = makeJobSchema(false);
export const gameplayJobSchema = makeJobSchema(true);
