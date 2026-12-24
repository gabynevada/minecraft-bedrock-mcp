import { z } from "zod";
import { bounds3Schema } from "../../scan/schema.js";

export const MAX_SCHEMATIC_CELLS = 2_000_000;
const MAX_REGIONS = 8000;
/** The edge of the world. */
const MAX_COORDINATE = 30_000_000;
export const isWithinWorld = (x: number, z: number): boolean =>
  Math.abs(x) <= MAX_COORDINATE && Math.abs(z) <= MAX_COORDINATE;
const integer = z.number().int();
const count = integer.min(0).max(MAX_SCHEMATIC_CELLS);
const blockId = z.string().regex(/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/);
const states = z.record(
  z.string().min(1),
  z.union([z.string(), z.number().finite(), z.boolean()])
);
const size = z.tuple([
  integer.min(1).max(MAX_SCHEMATIC_CELLS),
  integer.min(1).max(384),
  integer.min(1).max(MAX_SCHEMATIC_CELLS),
]);
const region = z
  .object({
    x: integer,
    y: integer,
    z: integer,
    x2: integer.optional(),
    y2: integer.optional(),
    z2: integer.optional(),
    block: blockId,
    states: states.optional(),
  })
  .strict();
const common = {
  action: z.enum(["place", "plan"]).optional(),
  checkpoint_id: z.string().uuid().optional(),
  transform: z
    .object({
      rotation: z
        .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
        .optional(),
      mirror: z.enum(["x", "z"]).optional(),
    })
    .strict()
    .describe(
      "Mirror the x/z coordinate axis first, then rotate clockwise viewed from above; anchor at the input footprint minimum. Runtime block states are transformed too; unsupported states fail before writes."
    )
    .optional(),
  origin: z
    .object({
      x: integer.optional(),
      y: integer.optional(),
      z: integer.optional(),
    })
    .strict()
    .optional(),
  air_mode: z.enum(["skip", "place"]).optional(),
};
const regions = z
  .array(region)
  .min(1)
  .max(MAX_REGIONS)
  .describe(
    "Ordered boxes; later regions win overlaps. Total expanded volume must be at most 2000000 cells. Explicit air regions clear blocks."
  );
const voxelFields = {
  palette: z
    .array(z.union([blockId, z.literal("")]))
    .min(1)
    .max(MAX_SCHEMATIC_CELLS),
  paletteStates: z.array(states).max(MAX_SCHEMATIC_CELLS).optional(),
  size,
  voxels: z
    .array(z.tuple([integer.min(1).max(MAX_SCHEMATIC_CELLS), count]))
    .min(1)
    .max(MAX_SCHEMATIC_CELLS)
    .describe(
      "RLE [count,paletteIndex], x-fastest then z then y. Counts must sum exactly to size volume; indices must exist in palette."
    ),
};

// Capture exports contain advisory representations and statistics. Accept that
// explicit shape for direct round trips, while rejecting accidental mixtures of
// ordinary placement forms. RLE is authoritative, including when regions truncate.
const exportFields = {
  regionsTruncated: z.boolean(),
  cellsTruncated: z.boolean(),
  stats: z
    .object({
      cells: count,
      scanCalls: count,
      matched: count,
      air: count,
      filtered: count,
      unknown: count,
    })
    .strict(),
  cells: z
    .array(
      z
        .object({
          block: blockId,
          states: states.optional(),
          positions: z.array(z.tuple([integer, integer, integer])).max(32768),
        })
        .strict()
    )
    .max(32768)
    .optional(),
};
const placement = z
  .union([
    z.object({ ...common, regions }).strict(),
    z.object({ ...common, ...voxelFields }).strict(),
    z
      .object({
        ...common,
        ...voxelFields,
        ...exportFields,
        regions: z.array(region).max(MAX_REGIONS).optional(),
      })
      .strict(),
    z
      .object({ ...common, ...exportFields, regions, size: size.optional() })
      .strict(),
  ])
  .superRefine((args, context) => {
    const issue = (message: string, path: Array<string | number> = []) =>
      context.addIssue({ code: "custom", message, path });
    const ox = args.origin?.x ?? 0;
    const oy = args.origin?.y ?? 0;
    const oz = args.origin?.z ?? 0;
    const checkBounds = (
      x: number,
      y: number,
      z: number,
      path: Array<string | number>
    ) => {
      if (!isWithinWorld(x, z))
        issue(
          `Placed X and Z coordinates must be within ±${MAX_COORDINATE} after applying origin`,
          path
        );
      if (y < -64 || y > 319)
        issue(
          "Placed Y coordinates must be within -64..319 after applying origin",
          path
        );
    };
    if ("voxels" in args) {
      const [sx, sy, sz] = args.size;
      const volume = sx * sy * sz;
      if (volume > MAX_SCHEMATIC_CELLS)
        issue(`Voxel volume exceeds ${MAX_SCHEMATIC_CELLS} cells`, ["size"]);
      checkBounds(ox, oy, oz, ["origin"]);
      checkBounds(ox + sx - 1, oy + sy - 1, oz + sz - 1, ["size"]);
      if (
        args.paletteStates &&
        args.paletteStates.length !== args.palette.length
      )
        issue("paletteStates must have exactly one entry per palette entry", [
          "paletteStates",
        ]);
      let total = 0;
      for (const [index, [length, paletteIndex]] of args.voxels.entries()) {
        total += length;
        if (paletteIndex >= args.palette.length) {
          issue("RLE palette index does not exist", ["voxels", index, 1]);
          break;
        }
      }
      if (total !== volume)
        issue("RLE counts must sum exactly to size volume", ["voxels"]);
    } else {
      if ("regionsTruncated" in args && args.regionsTruncated)
        issue("Truncated captured regions require the complete RLE payload", [
          "regions",
        ]);
      let work = 0;
      for (const [index, r] of args.regions.entries()) {
        const x2 = r.x2 ?? r.x,
          y2 = r.y2 ?? r.y,
          z2 = r.z2 ?? r.z;
        checkBounds(r.x + ox, r.y + oy, r.z + oz, ["regions", index]);
        checkBounds(x2 + ox, y2 + oy, z2 + oz, ["regions", index]);
        work +=
          (Math.abs(x2 - r.x) + 1) *
          (Math.abs(y2 - r.y) + 1) *
          (Math.abs(z2 - r.z) + 1);
        if (work > MAX_SCHEMATIC_CELLS) {
          issue(
            `Total expanded region volume exceeds ${MAX_SCHEMATIC_CELLS} cells`,
            ["regions"]
          );
          break;
        }
      }
    }
  });

export const schematicSchema = z.union([
  z
    .object({
      action: z.literal("capture"),
      format: z
        .enum(["full", "rle"])
        .optional()
        .describe(
          "Use rle to omit advisory cells and regions. Defaults to full."
        ),
      bounds: bounds3Schema,
      palette: z.array(blockId).max(24).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("checkpoint"),
      bounds: bounds3Schema,
      ttl_seconds: z.number().int().min(30).max(900).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("restore"),
      checkpoint_id: z.string().uuid(),
      conflict_policy: z
        .enum(["abort", "overwrite"])
        .describe(
          "abort requires exact current permutations to match the tracked baseline; overwrite deliberately restores every captured block. The check and write are not atomic."
        ),
    })
    .strict(),
  z
    .object({
      action: z.literal("discard_checkpoint"),
      checkpoint_id: z.string().uuid(),
    })
    .strict(),
  placement,
]);
