import { z } from "zod";
import { TERRAIN_VIEWS, VOXEL_VIEWS } from "../utils/render/views.js";

const horizontal = z.number().int().min(-30000000).max(30000000);
const height = z.number().int().min(-64).max(319);
const point2 = z.object({ x: horizontal, z: horizontal }).strict();
export const point3 = z
  .object({ x: horizontal, y: height, z: horizontal })
  .strict();
export const bounds2Schema = z.object({ min: point2, max: point2 }).strict();
export const bounds3Schema = z.object({ min: point3, max: point3 }).strict();
const dimension = z.literal("minecraft:overworld").optional();
const footprint = z
  .object({
    width: z.number().int().min(1).max(64),
    depth: z.number().int().min(1).max(64),
    height: z.number().int().min(1).max(128),
  })
  .strict();
const surveyFields = {
  action: z.literal("survey"),
  dimension,
  footprint: footprint.optional(),
  reference: bounds3Schema.optional(),
  side: z.enum(["north", "south", "east", "west"]).optional(),
  setback: z.number().int().min(0).max(32).optional(),
  render: z
    .object({
      views: z.array(z.enum(TERRAIN_VIEWS)).min(1).max(4).optional(),
      format: z.enum(["image", "text"]).optional(),
    })
    .strict()
    .optional(),
};
const inspectFields = {
  action: z.literal("inspect"),
  dimension,
  render: z
    .object({
      views: z.array(z.enum(VOXEL_VIEWS)).min(1).max(4).optional(),
      cut_y: height.optional(),
      format: z.enum(["image", "text", "plans"]).optional(),
    })
    .strict()
    .optional(),
};

/** Each allowed source is a strict branch, so discovery describes the XOR too. */
export const scanSchema = z.union([
  z.object({ ...surveyFields, bounds: bounds2Schema }).strict(),
  z
    .object({
      ...surveyFields,
      target: z.union([
        point2,
        z.object({ player_name: z.string().min(1).max(128) }).strict(),
      ]),
      radius: z.number().int().min(1).max(31).optional(),
    })
    .strict(),
  z.object({ ...inspectFields, bounds: bounds3Schema }).strict(),
  z
    .object({
      ...inspectFields,
      snapshot_id: z.string().min(1).max(128),
      candidate_id: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("validate_site"),
      dimension,
      bounds: bounds3Schema,
      clearance: z.number().int().min(0).max(8).optional(),
      exclude: z.array(bounds3Schema).max(32).optional(),
      setback: z.number().int().min(0).max(32).optional(),
    })
    .strict(),
]);

export type ScanArgs = z.infer<typeof scanSchema>;
