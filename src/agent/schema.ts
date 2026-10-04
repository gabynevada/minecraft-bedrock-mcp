import { z } from "zod";

export const agentNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
export const agentSelectorFields = {
  agent: agentNameSchema.optional(),
  agent_id: z.string().min(1).max(80).optional(),
};
/** Use concrete variants: intersections of unions lose strictness in JSON Schema. */
export function withAgentSelector<T extends z.ZodObject>(schema: T) {
  const {
    agent: _agent,
    agent_id: _agentId,
    ...shape
  }: T["shape"] = schema.shape;
  return z.union([
    z.strictObject({
      ...shape,
      agent: agentNameSchema,
      agent_id: z.never().optional(),
    }),
    z.strictObject({
      ...shape,
      agent: z.never().optional(),
      agent_id: z.string().min(1).max(80),
    }),
  ]);
}
export const agentPointSchema = z
  .strictObject({
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
  })
  .meta({ id: "agentPoint" });
const blockPoint = z
  .strictObject({
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
  })
  .meta({ id: "agentBlockPoint" });
const appearance = z.strictObject({
  arm_size: z.enum(["Slim", "Wide"]).optional(),
  skin_color: z
    .strictObject({
      red: z.number().min(0).max(1),
      green: z.number().min(0).max(1),
      blue: z.number().min(0).max(1),
    })
    .optional(),
});
const guard = z
  .strictObject({
    generation: z.string().min(1).max(128),
    agent_id: z.string().min(1).max(80),
    tick: z.number().int().nonnegative(),
    max_age_ticks: z.number().int().min(1).max(40),
    blocks: z
      .array(
        z.strictObject({
          position: agentPointSchema,
          block: z.string().min(1).max(256),
          states: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional(),
        })
      )
      .max(4)
      .optional(),
    safe_move: z.boolean().optional(),
    item: z
      .strictObject({
        slot: z.number().int().min(0).max(35),
        fingerprint: z.string().min(1).max(4096),
      })
      .optional(),
    defense: z
      .strictObject({
        registration: z.string().min(1).max(128),
        event_id: z.string().min(1).max(128),
        attacker_id: z.string().min(1).max(128),
      })
      .optional(),
  })
  .meta({ id: "agentGuard" })
  .optional();
const request_id = z.string().min(1).max(128).optional();
const wait_ms = z.number().int().min(0).max(31000).optional();
const timeout_ms = z.number().int().min(100).max(30000).optional();
const entity_id = z.string().min(1);
const face = z.enum(["Up", "Down", "North", "South", "East", "West"]);
const duration = z.number().int().min(50).max(5000);
const slot = z.number().int().min(0).max(35);

/** Reuse the typed physical action bodies for individual, batch and job calls. */
function physicalActions(common: z.ZodRawShape) {
  const guarded = { ...common, guard };
  return [
    z.strictObject({
      action: z.literal("navigate"),
      ...guarded,
      timeout_ms,
      position: agentPointSchema,
      speed: z.number().min(0.1).max(1).optional(),
      tolerance: z.number().min(0.1).max(1).optional(),
    }),
    z.strictObject({
      action: z.literal("move"),
      ...guarded,
      forward: z.number().min(-1).max(1),
      strafe: z.number().min(-1).max(1).default(0),
      speed: z.number().min(0.1).max(1).optional(),
      duration_ms: duration,
    }),
    z.strictObject({
      action: z.literal("turn"),
      ...guarded,
      position: agentPointSchema,
    }),
    z.strictObject({ action: z.literal("turn"), ...guarded, entity_id }),
    z.strictObject({
      action: z.literal("turn"),
      ...guarded,
      yaw: z.number().min(-180).max(180),
      pitch: z.number().min(-89).max(89).optional(),
    }),
    z.strictObject({ action: z.literal("jump"), ...guarded }),
    z.strictObject({
      action: z.literal("equip"),
      ...guarded,
      slot,
      hotbar_slot: z.number().int().min(0).max(8).optional(),
    }),
    z.strictObject({
      action: z.literal("mine"),
      ...guarded,
      timeout_ms,
      position: blockPoint,
    }),
    z.strictObject({
      action: z.literal("place"),
      ...guarded,
      position: blockPoint.describe("Support block; place against face"),
      slot: slot.max(8).optional(),
      face,
    }),
    z.strictObject({
      action: z.literal("interact"),
      ...guarded,
      position: blockPoint.optional(),
      face: face.optional(),
    }),
    z.strictObject({
      action: z.literal("interact"),
      ...guarded,
      entity_id,
      face: face.optional(),
    }),
    z.strictObject({
      action: z.literal("attack"),
      ...guarded,
      entity_id: entity_id.optional(),
    }),
    z.strictObject({
      action: z.literal("use"),
      ...guarded,
      item_use: z.literal("consume").optional(),
      duration_ms: duration,
    }),
    z.strictObject({
      action: z.literal("use"),
      ...guarded,
      item_use: z.literal("bow"),
      entity_id,
      duration_ms: z.number().int().min(1200).max(5000),
    }),
    z.strictObject({ action: z.literal("respawn"), ...common }),
  ];
}
export const agentJobStepSchema = z
  .union(physicalActions({ wait_ms }))
  .meta({ id: "agentJobStep" });
const batchStepSchema = z.union([
  agentJobStepSchema,
  z.strictObject({ action: z.literal("appearance"), wait_ms, appearance }),
  z.strictObject({
    action: z.literal("rename"),
    wait_ms,
    name: agentNameSchema,
  }),
]);

function makeAgentSchema(restricted: boolean) {
  const common = { ...agentSelectorFields, request_id, wait_ms };
  const selectedActions = z.union([
    ...physicalActions(common),
    z.strictObject({ action: z.literal("inventory"), ...agentSelectorFields }),
    z.strictObject({ action: z.literal("appearance"), ...common, appearance }),
    z.strictObject({
      action: z.literal("status"),
      ...agentSelectorFields,
      action_id: z.string().min(1).max(128).optional(),
    }),
    z.strictObject({
      action: z.literal("join"),
      ...common,
      ...(restricted ? {} : { spawn: agentPointSchema.optional() }),
    }),
    z.strictObject({
      action: z.literal("rename"),
      ...common,
      name: agentNameSchema,
    }),
    z.strictObject({ action: z.literal("stop"), ...common }),
    z.strictObject({
      action: z.literal("batch"),
      ...common,
      steps: z.array(batchStepSchema).min(1).max(64),
    }),
    ...(!restricted
      ? [
          z.strictObject({ action: z.literal("leave"), ...common }),
          z.strictObject({ action: z.literal("remove"), ...common }),
        ]
      : []),
  ]);
  return z.union([
    z.strictObject({ action: z.literal("list") }),
    z.strictObject({ action: z.literal("release") }),
    z.strictObject({
      action: z.literal("create"),
      request_id,
      wait_ms,
      name: agentNameSchema,
      ...(restricted ? {} : { spawn: agentPointSchema.optional() }),
      appearance: appearance.optional(),
    }),
    ...selectedActions.options.map(withAgentSelector),
  ]);
}
export const agentSchema = makeAgentSchema(false);
export const gameplayAgentSchema = makeAgentSchema(true);
export const profileSchema = z.strictObject({
  mode: z.enum(["off", "manual"]).default("manual"),
  name: agentNameSchema.default("Agent"),
  spawn: agentPointSchema,
  dimension: z.enum(["overworld", "nether", "the_end"]).default("overworld"),
  gamemode: z.enum(["survival", "creative", "adventure"]).default("survival"),
});
