import { z } from "zod";
const point = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
  })
  .strict();
const common = {
  request_id: z.string().min(1).max(128).optional(),
  wait_ms: z.number().int().min(0).max(31000).optional(),
};
const timed = { timeout_ms: z.number().int().min(100).max(30000).optional() };
const target = {
  position: point.optional(),
  entity_id: z.string().min(1).optional(),
};
const slot = z.number().int().min(0).max(35);
const agentName = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
export const agentSchema = z
  .discriminatedUnion("action", [
    z
      .object({
        action: z.literal("status"),
        action_id: z.string().min(1).max(128).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("join"),
        ...common,
        name: agentName.optional(),
      })
      .strict(),
    z
      .object({ action: z.literal("rename"), ...common, name: agentName })
      .strict(),
    ...(["leave", "stop", "jump", "respawn"] as const).map((action) =>
      z.object({ action: z.literal(action), ...common }).strict()
    ),
    z
      .object({
        action: z.literal("navigate"),
        ...common,
        ...timed,
        position: point,
        speed: z.number().min(0.1).max(1).optional(),
        tolerance: z.number().min(0.1).max(1).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("move"),
        ...common,
        forward: z.number().min(-1).max(1),
        strafe: z.number().min(-1).max(1),
        speed: z.number().min(0.1).max(1).optional(),
        duration_ms: z.number().int().min(50).max(5000),
      })
      .strict(),
    z
      .object({
        action: z.literal("turn"),
        ...common,
        ...target,
        yaw: z.number().min(-180).max(180).optional(),
        pitch: z.number().min(-89).max(89).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("equip"),
        ...common,
        slot,
        hotbar_slot: z.number().int().min(0).max(8).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("mine"),
        ...common,
        ...timed,
        position: point,
      })
      .strict(),
    z
      .object({
        action: z.literal("place"),
        ...common,
        position: point,
        slot: slot.max(8),
        face: z.enum(["Up", "Down", "North", "South", "East", "West"]),
      })
      .strict(),
    z.object({ action: z.literal("interact"), ...common, ...target }).strict(),
    z
      .object({
        action: z.literal("attack"),
        ...common,
        entity_id: z.string().min(1).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("use"),
        ...common,
        duration_ms: z.number().int().min(50).max(5000),
      })
      .strict(),
  ])
  .superRefine((a, ctx) => {
    if (a.action === "turn") {
      if (
        Number(a.position !== undefined) +
          Number(a.entity_id !== undefined) +
          Number(a.yaw !== undefined) !==
          1 ||
        (a.pitch !== undefined && a.yaw === undefined)
      )
        ctx.addIssue({
          code: "custom",
          message:
            "turn requires exactly one of position, entity_id, or yaw (with optional pitch)",
        });
    }
    if (a.action === "interact" && a.position && a.entity_id)
      ctx.addIssue({
        code: "custom",
        message: "Choose a block or entity, not both",
      });
    if (
      (a.action === "mine" ||
        a.action === "place" ||
        a.action === "interact") &&
      a.position &&
      !Object.values(a.position).every(Number.isInteger)
    )
      ctx.addIssue({
        code: "custom",
        message: "Block coordinates must be integers",
      });
  });
export const profileSchema = z
  .object({
    mode: z.enum(["off", "manual", "auto"]).default("manual"),
    name: agentName,
    spawn: point,
    dimension: z.enum(["overworld", "nether", "the_end"]).default("overworld"),
    gamemode: z.enum(["survival", "creative", "adventure"]).default("survival"),
  })
  .strict();
