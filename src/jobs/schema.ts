import { z } from "zod";
import {
  agentJobStepSchema,
  agentSelectorFields,
  withAgentSelector,
} from "../agent/schema.js";
import { JOB_LIMITS, SUBMIT_LIMIT } from "./protocol.js";
const point = z.strictObject({
  x: z.number().int().min(-30_000_000).max(30_000_000),
  y: z.number().int().min(-64).max(319),
  z: z.number().int().min(-30_000_000).max(30_000_000),
});
const states = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional();
const block = z.string().min(1).max(256);
const buildCell = z.strictObject({
  position: point.describe(
    "Destination cell, not support. Order cells bottom up."
  ),
  block: z
    .string()
    .max(128)
    .regex(/^(minecraft:)?[a-z0-9_]+$/)
    .describe("Inventory item and expected block ID must match"),
  face: z.enum(["Up", "Down", "North", "South", "West", "East"]).optional(),
});
const pattern = z.strictObject({
  origin: point,
  palette: z.record(z.string().regex(/^[a-zA-Z0-9]$/), buildCell.shape.block),
  rows: z
    .array(
      z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-zA-Z0-9.]+$/)
    )
    .min(1)
    .max(64)
    .describe(
      "One layer from NW origin, +X columns and +Z rows. Dot skips a cell."
    ),
});
export function expandPattern({
  origin,
  rows,
  palette,
}: z.infer<typeof pattern>) {
  const cells: z.infer<typeof buildCell>[] = [];
  for (const [z, row] of rows.entries()) {
    const line: z.infer<typeof buildCell>[] = [];
    for (const [x, symbol] of row.split("").entries()) {
      if (symbol === ".") continue;
      const id = palette[symbol];
      if (!id) throw new Error("MISSING_PALETTE_ENTRY: " + symbol);
      line.push({
        position: { x: origin.x + x, y: origin.y, z: origin.z + z },
        block: id,
      });
    }
    cells.push(...(z % 2 ? line.reverse() : line));
  }
  return cells;
}
const buildOperation = buildCell.extend({ type: z.literal("build") });
const agentOperation = z.strictObject({
  type: z.literal("agent"),
  input: agentJobStepSchema,
});
export const commandSchema = z
  .string()
  .max(JOB_LIMITS.commandCharacters)
  // `max` counts an emoji once, but the pack counts it twice.
  .refine(
    (command) => command.length <= JOB_LIMITS.commandCharacters,
    `Command exceeds ${JOB_LIMITS.commandCharacters} characters`
  );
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
  buildOperation,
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
    withAgentSelector(
      z.strictObject({
        action: z.literal("blueprint"),
        ...identity,
        ...agentSelectorFields,
        blocks: z.union([z.array(buildCell).min(1).max(SUBMIT_LIMIT), pattern]),
        wait_ms: z.number().int().min(0).max(15000).optional(),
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
        .array(
          restricted ? z.union([agentOperation, buildOperation]) : operation
        )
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
