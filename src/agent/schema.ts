import { z } from "zod";
const point = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
  })
  .strict();
const selector = {
  agent: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .optional(),
  agent_id: z.string().min(1).max(80).optional(),
};
const appearance = z
  .object({
    arm_size: z.enum(["Slim", "Wide"]).optional(),
    skin_color: z
      .object({
        red: z.number().min(0).max(1),
        green: z.number().min(0).max(1),
        blue: z.number().min(0).max(1),
      })
      .strict()
      .optional(),
  })
  .strict();
const common = {
  ...selector,
  guard: z
    .object({
      generation: z.string().min(1).max(128),
      agent_id: z.string().min(1).max(80),
      tick: z.number().int().nonnegative(),
      max_age_ticks: z.number().int().min(1).max(40),
      blocks: z
        .array(
          z
            .object({
              position: point,
              block: z.string().min(1).max(256),
              states: z
                .record(
                  z.string(),
                  z.union([z.string(), z.number(), z.boolean()])
                )
                .optional(),
            })
            .strict()
        )
        .max(4)
        .optional(),
      safe_move: z.boolean().optional(),
      item: z
        .object({
          slot: z.number().int().min(0).max(35),
          fingerprint: z.string().min(1).max(4096),
        })
        .strict()
        .optional(),
      defense: z
        .object({
          registration: z.string().min(1).max(128),
          event_id: z.string().min(1).max(128),
          attacker_id: z.string().min(1).max(128),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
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
const singleAgentSchema = z
  .discriminatedUnion("action", [
    z.object({ action: z.literal("list") }).strict(),
    z.object({ action: z.literal("release") }).strict(),
    z.object({ action: z.literal("inventory"), ...selector }).strict(),
    z
      .object({
        action: z.literal("create"),
        request_id: common.request_id,
        wait_ms: common.wait_ms,
        name: agentName,
        spawn: point.optional(),
        appearance: appearance.optional(),
      })
      .strict(),
    z
      .object({ action: z.literal("appearance"), ...common, appearance })
      .strict(),
    z
      .object({
        action: z.literal("status"),
        ...selector,
        action_id: z.string().min(1).max(128).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("join"),
        ...common,
        spawn: point.optional(),
      })
      .strict(),
    z
      .object({ action: z.literal("rename"), ...common, name: agentName })
      .strict(),
    ...(["leave", "remove", "stop", "jump", "respawn"] as const).map((action) =>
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
        strafe: z.number().min(-1).max(1).default(0),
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
        slot: slot.max(8).optional(),
        face: z.enum(["Up", "Down", "North", "South", "East", "West"]),
      })
      .strict(),
    z
      .object({
        action: z.literal("interact"),
        ...common,
        ...target,
        face: z
          .enum(["Up", "Down", "North", "South", "East", "West"])
          .optional(),
      })
      .strict(),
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
        item_use: z.enum(["consume", "bow"]).optional(),
        entity_id: z.string().min(1).optional(),
        duration_ms: z.number().int().min(50).max(5000),
      })
      .strict(),
  ])
  .superRefine((a, ctx) => {
    if (
      "guard" in a &&
      a.guard &&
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
      ].includes(a.action)
    )
      ctx.addIssue({
        code: "custom",
        message: "Guards apply to individual gameplay actions only",
      });
    if (
      a.action !== "create" &&
      a.action !== "list" &&
      a.action !== "release" &&
      Number(a.agent !== undefined) + Number(a.agent_id !== undefined) !== 1
    )
      ctx.addIssue({
        code: "custom",
        message: "Exactly one of agent or agent_id is required",
      });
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
    if (
      a.action === "use" &&
      ((a.item_use === "bow" && (!a.entity_id || a.duration_ms < 1200)) ||
        (a.item_use !== "bow" && a.entity_id !== undefined))
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Bow use requires entity_id and duration_ms >= 1200; other use modes do not target entities",
      });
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
const batchSchema = z
  .object({
    action: z.literal("batch"),
    ...common,
    steps: z.array(z.record(z.string(), z.unknown())).min(1).max(64),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (Number(a.agent !== undefined) + Number(a.agent_id !== undefined) !== 1)
      ctx.addIssue({
        code: "custom",
        message: "Exactly one of agent or agent_id is required",
      });
    a.steps.forEach((step, i) => {
      if (
        [
          "create",
          "list",
          "release",
          "join",
          "leave",
          "remove",
          "batch",
          "status",
          "inventory",
          "stop",
        ].includes(String(step["action"])) ||
        step["agent"] !== undefined ||
        step["agent_id"] !== undefined ||
        step["request_id"] !== undefined
      ) {
        ctx.addIssue({ code: "custom", message: `Invalid batch step ${i}` });
        return;
      }
      const parsed = singleAgentSchema.safeParse({
        ...step,
        agent_id: "batch",
      });
      if (!parsed.success)
        ctx.addIssue({
          code: "custom",
          message: `Invalid batch step ${i}: ${parsed.error.message}`,
        });
    });
  });
export const agentSchema = z.union([singleAgentSchema, batchSchema]);
export const profileSchema = z
  .object({
    mode: z.enum(["off", "manual"]).default("manual"),
    name: agentName.default("Agent"),
    spawn: point,
    dimension: z.enum(["overworld", "nether", "the_end"]).default("overworld"),
    gamemode: z.enum(["survival", "creative", "adventure"]).default("survival"),
  })
  .strict();
