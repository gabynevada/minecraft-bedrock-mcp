import { z } from "zod";
import type { InputSchema } from "../types.js";
import { SchemaToZodConverter } from "../utils/schema-converter.js";

type Shape = Record<string, z.ZodType>;
type Branch = z.ZodObject<Shape>;
type Contract = z.ZodType<Record<string, unknown>>;
const controls = {
  wait_time: z.number().min(0).max(60).optional(),
  on_error: z.enum(["stop", "continue", "retry"]).optional(),
  retry_count: z.number().int().min(1).max(10).optional(),
};
const wait = z.object({ type: z.literal("wait"), ...controls }).strict();
const strings = z.array(z.string());

/** Build strict concrete variants; Zod intersections can weaken strictness. */
function constrain(branches: Branch[], variants: Shape[]): Branch[] {
  return branches.flatMap((branch) =>
    variants.map((fields) => z.object({ ...branch.shape, ...fields }).strict())
  );
}

/** Coordinate groups are atomic: omitted, or every component is present. */
function coordinateGroup(keys: string[], fields: Shape): Shape[] {
  return [
    Object.fromEntries(keys.map((key) => [key, z.never().optional()])),
    Object.fromEntries(keys.map((key) => [key, fields[key]!.nonoptional()])),
  ];
}

/** Named managed players cannot be combined with another target selector. */
function managedSelector(extraForbidden: string[] = []): Shape[] {
  const forbidden = Object.fromEntries(
    extraForbidden.map((key) => [key, z.never().optional()])
  );
  return [
    { agent: z.never().optional(), agent_id: z.never().optional() },
    {
      agent: z.string().min(1),
      agent_id: z.never().optional(),
      player_name: z.never().optional(),
      ...forbidden,
    },
    {
      agent_id: z.string().min(1),
      agent: z.never().optional(),
      player_name: z.never().optional(),
      ...forbidden,
    },
  ];
}

/**
 * Canonical contracts for legacy administrator handlers. Reuse their field
 * descriptions and numeric limits; make operation requirements explicit.
 * Native schemas remain authoritative and synthetic/unrecognized schemas use
 * the converter unchanged. No side effects happen during compilation.
 */
export function legacyToolInputContract(
  name: string,
  input: InputSchema
): Contract | undefined {
  const discriminator = ["effects", "entities", "sounds", "biome"].includes(
    name
  )
    ? "op"
    : "action";
  const signatures: Record<string, string> = {
    world: "set_time",
    player: "teleport",
    system: "category",
    effects: "add",
    entities: "spawn",
    sounds: "play_world",
    biome: "locate",
    minecraft_wiki: "get_section",
    look: "fov",
  };
  // Partial synthetic definitions (including tests and role-specific shims)
  // are not the concrete legacy handlers and retain converter behavior.
  const expectedFields: Record<string, string[]> = {
    world: [
      "action",
      "time",
      "weather",
      "duration",
      "message",
      "target",
      "steps",
    ],
    player: [
      "action",
      "agent",
      "agent_id",
      "player_name",
      "message",
      "item_id",
      "amount",
      "gamemode",
      "levels",
      "ability",
      "ability_value",
      "tag",
      "x",
      "y",
      "z",
      "y_rot",
      "x_rot",
      "face_direction",
      "keep_on_death",
      "steps",
    ],
    system: [
      "category",
      "action",
      "objective_id",
      "display_name",
      "player_name",
      "score",
      "display_slot",
      "sort_order",
      "title",
      "subtitle",
      "message",
      "fade_in",
      "stay",
      "fade_out",
      "steps",
    ],
    effects: ["op", "player", "effect", "duration", "amplifier", "particles"],
    entities: [
      "op",
      "entityType",
      "x",
      "y",
      "z",
      "count",
      "radius",
      "pattern",
      "y_offset",
      "maxDistance",
      "closest",
      "tags",
      "tagName",
    ],
    sounds: ["op", "player", "sound", "volume", "pitch", "x", "y", "z"],
    biome: [
      "op",
      "biome",
      "player",
      "x",
      "y",
      "z",
      "dimension",
      "max_radius",
      "filter",
    ],
    minecraft_wiki: [
      "action",
      "query",
      "title",
      "page_title",
      "section",
      "focus",
      "steps",
    ],
    look: [
      "agent",
      "agent_id",
      "player_name",
      "x",
      "y",
      "z",
      "yaw",
      "pitch",
      "look_at_x",
      "look_at_y",
      "look_at_z",
      "fov",
      "distance",
      "quality",
    ],
  };
  if (!expectedFields[name]?.every((field) => input.properties[field]))
    return undefined;
  const signature = signatures[name];
  if (!signature) return undefined;
  if (name === "system" || name === "look") {
    if (!input.properties[signature]) return undefined;
  } else if (!input.properties[discriminator]?.enum?.includes(signature))
    return undefined;

  const fields = new SchemaToZodConverter().convert(input);
  function required(key: string): z.ZodType {
    const property = input.properties[key];
    if (!property || !fields[key])
      throw new Error(`Missing ${name} contract field ${key}`);
    return property.type === "string" && !property.enum
      ? z.string().min(1).describe(property.description)
      : fields[key]!.nonoptional();
  }
  function branch(
    value: string,
    allowed: string[] = [],
    needed: string[] = [],
    key = discriminator,
    extra: Shape = {}
  ): Branch {
    return z
      .object({
        [key]: z.literal(value),
        ...Object.fromEntries(allowed.map((field) => [field, fields[field]!])),
        ...Object.fromEntries(needed.map((field) => [field, required(field)])),
        ...extra,
      })
      .strict();
  }
  function actions(
    branches: Branch[],
    common: string[] = [],
    constraint?: Shape[]
  ): Contract {
    const apply = (variants: Branch[]): Contract =>
      z.union(constraint ? constrain(variants, constraint) : variants);
    const steps = branches.map((b) => {
      const { action, ...params } = b.shape;
      return z.object({ type: action!, ...params, ...controls }).strict();
    });
    const stepCalls = apply(steps).meta({ id: `${name}SequenceStep` });
    const sequence = apply([
      branch("sequence", common, [], "action", {
        steps: z
          .array(z.union([stepCalls, wait]))
          .min(1)
          .max(100),
      }),
    ]);
    return constraint
      ? z.union([apply(branches), sequence])
      : z.union([...branches, sequence]);
  }

  switch (name) {
    case "world":
      return actions([
        ...[
          "get_time",
          "get_day",
          "get_weather",
          "get_players",
          "get_world_info",
          "get_connection_info",
        ].map((a) => branch(a)),
        branch("set_time", [], ["time"]),
        branch("set_weather", ["duration"], ["weather"]),
        branch("send_message", ["target"], ["message"]),
      ]);
    case "player": {
      const selector = ["player_name", "agent", "agent_id"];
      const call = (
        action: string,
        allowed: string[] = [],
        needed: string[] = [],
        extra: Shape = {}
      ) => branch(action, [...selector, ...allowed], needed, "action", extra);
      return actions(
        [
          ...[
            "get_info",
            "get_location",
            "get_inventory",
            "get_abilities",
            "get_tags",
            "get_ping",
            "list_all_players",
          ].map((a) => call(a)),
          call("teleport", ["y_rot", "x_rot"], ["x", "y", "z"]),
          call("face", ["x_rot", "face_direction"], ["y_rot"]),
          call("face", ["x_rot", "y_rot"], ["face_direction"]),
          call("send_message", [], ["message"]),
          call("give_item", ["amount", "keep_on_death"], ["item_id"], {
            can_destroy: strings.optional(),
            can_place_on: strings.optional(),
          }),
          // Omitting gamemode intentionally resets it to the world's default.
          call("set_gamemode", ["gamemode"]),
          call("add_levels", [], ["levels"]),
          call("set_ability", [], ["ability", "ability_value"]),
          call("check_tag", [], ["tag"]),
        ],
        selector,
        managedSelector()
      );
    }
    case "system": {
      const score = (
        action: string,
        allowed: string[] = [],
        needed: string[] = []
      ) =>
        branch(action, allowed, needed, "action", {
          category: z.literal("scoreboard"),
        });
      const screen = (
        action: string,
        allowed: string[] = [],
        needed: string[] = []
      ) =>
        branch(action, ["player_name", ...allowed], needed, "action", {
          category: z.literal("screen"),
        });
      const branches = [
        score("list_objectives"),
        score("create_objective", ["display_name"], ["objective_id"]),
        score("remove_objective", [], ["objective_id"]),
        score("get_score", ["player_name"], ["objective_id"]),
        ...["set_score", "add_score", "remove_score"].map((a) =>
          score(a, ["player_name"], ["objective_id", "score"])
        ),
        score("reset_score", ["player_name", "objective_id"]),
        score("get_all_scores", ["player_name"]),
        score("set_display", ["objective_id", "sort_order"], ["display_slot"]),
        screen(
          "show_title",
          ["subtitle", "fade_in", "stay", "fade_out"],
          ["title"]
        ),
        screen("update_subtitle", [], ["subtitle"]),
        screen("show_action_bar", [], ["message"]),
        screen("set_title_duration", [], ["fade_in", "stay", "fade_out"]),
        ...["clear_title", "reset_title", "check_screen_valid"].map((a) =>
          screen(a)
        ),
      ];
      // Legacy system steps use type as category; an explicit category is also
      // accepted. They retain action as the operation discriminator.
      const steps = branches.flatMap((b) => [
        z
          .object({
            ...b.shape,
            category: b.shape["category"]!.optional(),
            type: b.shape["category"]!,
            ...controls,
          })
          .strict(),
        z
          .object({
            ...b.shape,
            type: z
              .string()
              .min(1)
              .regex(
                /^(?!wait$)[\s\S]+$/,
                "Use an ordinary wait step without a system category"
              ),
            ...controls,
          })
          .strict(),
      ]);
      return z.union([
        ...branches,
        z
          .object({
            category: z.literal("sequence"),
            action: z.string(),
            steps: z
              .array(z.union([...steps, wait]))
              .min(1)
              .max(100),
          })
          .strict(),
      ]);
    }
    case "effects":
      return z.union([
        branch(
          "add",
          ["duration", "amplifier", "particles"],
          ["player", "effect"]
        ),
        branch("remove", [], ["player", "effect"]),
        branch("list", [], ["player"]),
        branch("clear", [], ["player"]),
      ]);
    case "sounds":
      return z.union([
        branch("play_player", ["volume", "pitch"], ["sound", "player"]),
        branch("play_world", ["volume", "pitch"], ["sound", "x", "y", "z"]),
      ]);
    case "entities": {
      const filters = [
        "entityType",
        "x",
        "y",
        "z",
        "maxDistance",
        "closest",
        "tags",
      ];
      const hasFilter: Shape[] = [
        { entityType: required("entityType") },
        { maxDistance: required("maxDistance") },
        { closest: required("closest") },
        { tags: strings.min(1) },
      ];
      const coordinateFields = coordinateGroup(["x", "y", "z"], fields);
      return z.union([
        branch(
          "spawn",
          ["radius", "pattern", "y_offset"],
          ["entityType", "count", "x", "y", "z"]
        ),
        ...constrain(
          constrain(
            ["query", "count", "remove", "tag_add", "tag_remove"].map((op) =>
              branch(op, filters, op.startsWith("tag_") ? ["tagName"] : [])
            ),
            hasFilter
          ),
          coordinateFields
        ),
      ]);
    }
    case "biome": {
      const origin: Shape[] = [
        {
          player: required("player"),
          x: z.never().optional(),
          y: z.never().optional(),
          z: z.never().optional(),
        },
        {
          player: z.never().optional(),
          x: required("x"),
          z: required("z"),
          y: fields["y"]!,
        },
        {
          player: z.never().optional(),
          x: z.never().optional(),
          y: z.never().optional(),
          z: z.never().optional(),
        },
      ];
      return z.union([
        branch("list", ["filter"]),
        ...constrain(
          [
            branch("get", ["player", "x", "y", "z", "dimension"]),
            branch(
              "locate",
              ["player", "x", "y", "z", "dimension", "max_radius"],
              ["biome"]
            ),
          ],
          origin
        ),
      ]);
    }
    case "minecraft_wiki":
      return actions([
        branch("search", ["focus"], ["query"]),
        ...["get_page", "get_page_summary", "get_section"].flatMap((action) => [
          branch(
            action,
            ["title"],
            ["page_title", ...(action === "get_section" ? ["section"] : [])]
          ),
          branch(
            action,
            ["page_title"],
            ["title", ...(action === "get_section" ? ["section"] : [])]
          ),
        ]),
      ]);
    case "look":
      return z.union(
        constrain(
          constrain(
            constrain(
              [z.object(fields).strict()],
              coordinateGroup(["x", "y", "z"], fields)
            ),
            coordinateGroup(["look_at_x", "look_at_y", "look_at_z"], fields)
          ),
          managedSelector([
            "x",
            "y",
            "z",
            "yaw",
            "pitch",
            "look_at_x",
            "look_at_y",
            "look_at_z",
          ])
        )
      );
    default:
      return undefined;
  }
}
