import { z } from "zod";
import type { InputSchema } from "../types.js";

/** Compatibility metadata for direct callers and legacy inline sequence dispatch.
 * MCP discovery and validation always use the native schema itself.
 */
export function toolInputMetadata(
  fields: Record<string, z.ZodType>
): InputSchema {
  return z.toJSONSchema(z.object(fields)) as unknown as InputSchema;
}

export type Shape = Record<string, z.ZodType>;
type Branch = z.ZodObject<Shape>;
type Contract = z.ZodType<Record<string, unknown>>;
export const controls = {
  wait_time: z.number().min(0).max(60).optional(),
  on_error: z.enum(["stop", "continue", "retry"]).optional(),
  retry_count: z.number().int().min(1).max(10).optional(),
};
export const wait = z.object({ type: z.literal("wait"), ...controls }).strict();
export const strings = z.array(z.string());

/** Build strict concrete variants; Zod intersections can weaken strictness. */
export function constrain(branches: Branch[], variants: Shape[]): Branch[] {
  return branches.flatMap((branch) =>
    variants.map((fields) => z.object({ ...branch.shape, ...fields }).strict())
  );
}

/** Coordinate groups are atomic: omitted, or every component is present. */
export function coordinateGroup(keys: string[], fields: Shape): Shape[] {
  return [
    Object.fromEntries(keys.map((key) => [key, z.never().optional()])),
    Object.fromEntries(keys.map((key) => [key, fields[key]!.nonoptional()])),
  ];
}

/** Named managed players cannot be combined with another target selector. */
export function managedSelector(extraForbidden: string[] = []): Shape[] {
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

/** Shared strict operation/sequence constructors; tool-specific branches stay with the tool. */
export function inputContract(
  name: string,
  fields: Shape,
  discriminator = "action"
) {
  function required(key: string): z.ZodType {
    const field = fields[key];
    if (!field) throw new Error(`Missing ${name} contract field ${key}`);
    const value = field instanceof z.ZodOptional ? field.unwrap() : field;
    return value instanceof z.ZodString ? value.min(1) : field.nonoptional();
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

  return { branch, actions, required };
}
