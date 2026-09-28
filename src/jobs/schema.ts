import { z } from "zod";
import { agentSchema } from "../agent/schema.js";
import { JOB_LIMITS } from "./protocol.js";
const point = z
  .object({
    x: z.number().int().min(-30_000_000).max(30_000_000),
    y: z.number().int().min(-64).max(319),
    z: z.number().int().min(-30_000_000).max(30_000_000),
  })
  .strict();
const states = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional();
const block = z.string().min(1).max(256);
const operation = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("command"), command: z.string().max(8192) })
    .strict(),
  z.object({ type: z.literal("set"), position: point, block, states }).strict(),
  z
    .object({ type: z.literal("fill"), from: point, to: point, block, states })
    .strict()
    .refine(
      (a) =>
        (Math.abs(a.from.x - a.to.x) + 1) *
          (Math.abs(a.from.y - a.to.y) + 1) *
          (Math.abs(a.from.z - a.to.z) + 1) <=
        4096,
      "Split fills into at most 4096 blocks"
    ),
  z
    .object({
      type: z.literal("agent"),
      input: z.record(z.string(), z.unknown()),
    })
    .strict()
    .superRefine((a, ctx) => {
      if (
        ![
          "navigate",
          "move",
          "turn",
          "jump",
          "equip",
          "mine",
          "place",
          "interact",
          "use",
          "attack",
          "respawn",
        ].includes(String(a.input["action"]))
      )
        ctx.addIssue({ code: "custom", message: "Gameplay operations only" });
      const result = agentSchema.safeParse({
        action: "batch",
        agent: "validation",
        steps: [a.input],
      });
      if (!result.success)
        ctx.addIssue({ code: "custom", message: result.error.message });
    }),
]);
export const jobSchema = z
  .object({
    action: z.enum([
      "capabilities",
      "create",
      "append",
      "seal",
      "status",
      "results",
      "cancel",
    ]),
    job_id: z.string().max(96).optional(),
    generation: z.string().max(128).optional(),
    kind: z.enum(["commands", "agent"]).optional(),
    agent: z.string().max(32).optional(),
    agent_id: z.string().max(128).optional(),
    on_error: z.enum(["stop", "continue"]).optional(),
    sequence: z.number().int().nonnegative().optional(),
    operations: z.array(operation).min(1).max(JOB_LIMITS.append).optional(),
    after: z.number().int().min(-1).optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (a.action !== "capabilities" && (!a.job_id || !a.generation))
      fail("job_id and generation required");
    if (a.action === "create") {
      if (!a.kind) fail("kind required");
      if (
        a.kind === "agent" &&
        Number(a.agent !== undefined) + Number(a.agent_id !== undefined) !== 1
      )
        fail("One character selector required");
      if (a.kind === "commands" && (a.agent || a.agent_id))
        fail("Command jobs have no character");
    }
    if (a.action === "append" && (a.sequence === undefined || !a.operations))
      fail("sequence and operations required");
  });
