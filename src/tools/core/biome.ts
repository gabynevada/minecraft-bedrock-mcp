import { z } from "zod";
import {
  inputContract,
  toolInputMetadata,
  constrain,
  type Shape,
} from "../schema-helpers.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import type { BiomeOpArgs, Vector3 } from "../../types/minecraft.js";
import {
  bearing,
  biomeDimension,
  resolveBiome,
  searchSizes,
  type BiomeInfo,
} from "../../utils/biome.js";

const DEFAULT_MAX_RADIUS = 2048;
/** Half of the pack's MAX_LOCATE_SIZE box. */
const MAX_RADIUS = 4000;
/** The engine rejects boxes narrower than this. */
const MIN_BOX = 128;
const REFINE_ROUNDS = 3;
const QUADRANTS = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
] as const;
const DEFAULT_Y = 64;

type Origin = Pick<BiomeOpArgs, "playerName" | "location" | "dimension">;

interface LocateData {
  found: Vector3 | null;
  origin: Vector3;
  dimension: string;
  size: number;
  elapsedMs: number;
}

// Seed searches run synchronously on the one shared script thread, so only
// one locate runs at a time across every MCP session.
let locateQueue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = locateQueue.then(fn, fn);
  locateQueue = run.catch(() => undefined);
  return run;
}

const inputFields = {
  op: z.enum(["locate", "get", "list"]).describe("Operation to perform"),
  biome: z
    .string()
    .describe("Biome to locate, e.g. cherry_grove or minecraft:jungle")
    .optional(),
  player: z
    .string()
    .describe(
      "Player whose position is the origin (locate/get). Defaults to the only online player."
    )
    .optional(),
  x: z.number().describe("Origin X (instead of player)").optional(),
  y: z.number().describe("Origin Y (default 64)").optional(),
  z: z.number().describe("Origin Z (instead of player)").optional(),
  dimension: z
    .enum(["overworld", "nether", "the_end"])
    .describe(
      "Dimension for x/y/z. locate infers it from the biome when omitted."
    )
    .optional(),
  max_radius: z
    .number()
    .min(64)
    .max(4000)
    .describe("locate: search radius in blocks (default 2048, max 4000)")
    .optional(),
  filter: z
    .string()
    .describe("list: keep ids containing this text or carrying this tag")
    .optional(),
};

function createInputSchema() {
  const { branch, required } = inputContract("biome", inputFields, "op");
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
      y: inputFields["y"]!,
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

/**
 * Biome lookup through the scripting API. Read-only: it reports where a
 * biome is and never moves anyone.
 */
export class BiomeTool extends BaseTool {
  readonly name = "biome";
  readonly description =
    'Find and identify biomes (read-only; never moves players). Ops: locate(nearest biome by name from player or x,z; computed from the world seed so it works in unexplored chunks; approximate like /locate; returns x/z, distance and compass bearing — move players separately with the player tool), get(biome at player or x,y,z; loaded chunks only), list(biome ids and tags, optional filter). Names accept Bedrock ids, Java names and fragments, e.g. "cherry grove", "mushroom_fields". Nether/End biomes search their own dimension.';

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  private biomeCache: { key: string; biomes: BiomeInfo[] } | null = null;

  async execute(args: {
    op: string;
    biome?: string;
    player?: string;
    x?: number;
    y?: number;
    z?: number;
    dimension?: string;
    max_radius?: number;
    filter?: string;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }
    try {
      switch (args.op) {
        case "list":
          return await this.list(args.filter);
        case "get":
          return await this.get(args);
        case "locate":
          return await this.locate(args);
        default:
          return this.createErrorResponse(`Unknown op: ${args.op}`);
      }
    } catch (error) {
      return this.createErrorResponse(
        `Biome error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  private async biomes(): Promise<BiomeInfo[]> {
    const key = String(this.world!.connectedAt);
    if (this.biomeCache?.key === key) return this.biomeCache.biomes;
    const r = await this.world!.biomeOp({ op: "list" });
    if (r.statusCode < 0) throw new Error(r.statusMessage || "list failed");
    const biomes = (r.data as { biomes?: BiomeInfo[] } | null | undefined)
      ?.biomes;
    // Keep only a good list: it is reused until the pack reconnects.
    if (!Array.isArray(biomes) || !biomes.length)
      throw new Error("the pack returned no usable biome list");
    this.biomeCache = { key, biomes };
    return biomes;
  }

  private async list(filter?: string): Promise<ToolCallResult> {
    const all = await this.biomes();
    const f = filter?.trim().toLowerCase();
    const biomes = f
      ? all.filter((b) => b.id.includes(f) || b.tags.includes(f))
      : all;
    return this.createSuccessResponse(
      `${biomes.length} biome(s): ${biomes.map((b) => b.id.replace(/^minecraft:/, "")).join(", ")}`,
      { op: "list", biomes }
    );
  }

  private async origin(args: {
    player?: string;
    x?: number;
    y?: number;
    z?: number;
    dimension?: string;
  }): Promise<Origin | string> {
    const dimension = args.dimension ? { dimension: args.dimension } : {};
    if (args.player) return { playerName: args.player, ...dimension };
    if (args.x !== undefined && args.z !== undefined)
      return {
        location: { x: args.x, y: args.y ?? DEFAULT_Y, z: args.z },
        ...dimension,
      };
    const players = await this.world!.getPlayers();
    if (players.length === 1)
      return {
        playerName: (players[0] as { name: string }).name,
        ...dimension,
      };
    return players.length === 0
      ? "No player online; pass x and z (y optional)."
      : `Several players online (${players.map((p) => p.name).join(", ")}); pass player or x and z.`;
  }

  private async get(args: {
    player?: string;
    x?: number;
    y?: number;
    z?: number;
    dimension?: string;
  }): Promise<ToolCallResult> {
    const origin = await this.origin(args);
    if (typeof origin === "string") return this.createErrorResponse(origin);
    const r = await this.world!.biomeOp({ op: "get", ...origin });
    if (r.statusCode < 0)
      return this.createErrorResponse(r.statusMessage || "biome get failed");
    const d = r.data as {
      biome: string | null;
      tags?: string[];
      location: Vector3;
      dimension: string;
      loaded: boolean;
    };
    const at = `(${d.location.x}, ${d.location.y}, ${d.location.z}) in ${d.dimension}`;
    return {
      success: d.loaded,
      message: d.loaded
        ? `Biome at ${at}: ${String(d.biome)}`
        : `Biome at ${at}: unknown (chunk unloaded). Use locate, or load the region and retry.`,
      data: { op: "get", ...d },
    };
  }

  private async locate(args: {
    biome?: string;
    player?: string;
    x?: number;
    y?: number;
    z?: number;
    dimension?: string;
    max_radius?: number;
  }): Promise<ToolCallResult> {
    if (!args.biome) return this.createErrorResponse("locate requires biome");
    const { biome, suggestions } = resolveBiome(
      args.biome,
      await this.biomes()
    );
    if (!biome)
      return this.createErrorResponse(
        `Unknown biome "${args.biome}".` +
          (suggestions.length
            ? ` Did you mean: ${suggestions.join(", ")}?`
            : " Use op list to see biome ids.")
      );
    const dimension = args.dimension ?? biomeDimension(biome);
    const origin = await this.origin({ ...args, dimension });
    if (typeof origin === "string") return this.createErrorResponse(origin);
    const maxRadius = Math.min(
      MAX_RADIUS,
      Math.max(64, args.max_radius ?? DEFAULT_MAX_RADIUS)
    );

    return exclusive(async () => {
      const stats = { searches: 0, nativeMs: 0 };
      const search = async (
        size: number,
        from: Origin = origin
      ): Promise<LocateData | string> => {
        const r = await this.world!.biomeOp({
          op: "locate",
          biome: biome.id,
          size,
          ...from,
        });
        if (r.statusCode < 0) return r.statusMessage || "biome locate failed";
        const d = r.data as LocateData;
        stats.searches++;
        stats.nativeMs += d.elapsedMs;
        return d;
      };

      for (const size of searchSizes(maxRadius)) {
        const d = await search(size);
        if (typeof d === "string") return this.createErrorResponse(d);
        if (!d.found) continue;
        const best = await this.refine(d, d.found, search);
        if (typeof best === "string") return this.createErrorResponse(best);
        return this.found(biome, d, best, stats);
      }
      return this.createSuccessResponse(
        `No ${biome.id} within ${maxRadius} blocks in ${dimension}. Raise max_radius (max ${MAX_RADIUS}) or search from elsewhere.`,
        {
          op: "locate",
          biome: biome.id,
          dimension,
          found: false,
          searchedRadius: maxRadius,
          ...stats,
        }
      );
    });
  }

  /**
   * The engine samples a box more coarsely the bigger it is, so a large box
   * can miss a thin region and report a farther one. Anything nearer lies
   * within the current distance, so search that square again as four
   * finer quadrant tiles while the answer keeps improving.
   */
  private async refine(
    first: LocateData,
    found: Vector3,
    search: (size: number, from: Origin) => Promise<LocateData | string>
  ): Promise<Vector3 | string> {
    const o = first.origin;
    let best = found;
    let distance = bearing(o, found).distance;
    for (let round = 0; round < REFINE_ROUNDS; round++) {
      const size = Math.max(MIN_BOX, Math.ceil(distance));
      const half = distance / 2;
      const tiles = QUADRANTS.map(([sx, sz]) =>
        search(size, {
          location: { x: o.x + sx * half, y: o.y, z: o.z + sz * half },
          dimension: first.dimension,
        })
      );
      let improved = false;
      for (const tile of await Promise.all(tiles)) {
        if (typeof tile === "string") return tile;
        if (!tile.found) continue;
        const d = bearing(o, tile.found).distance;
        if (d < distance) {
          best = tile.found;
          distance = d;
          improved = true;
        }
      }
      // Tiles at the minimum width are as fine as the engine searches.
      if (!improved || size === MIN_BOX) break;
    }
    return best;
  }

  private async found(
    biome: BiomeInfo,
    d: LocateData,
    at: Vector3,
    stats: { searches: number; nativeMs: number }
  ): Promise<ToolCallResult> {
    const b = bearing(d.origin, at);
    let surfaceY: number | null = null;
    if (d.dimension === "overworld") {
      try {
        const top = await this.world!.getTopSolidBlock({
          x: at.x,
          y: 320,
          z: at.z,
        });
        if (top.blockName !== "minecraft:air") surfaceY = top.location.y + 1;
      } catch {
        // The match usually lies in a chunk that is not loaded, where the pack
        // reports no surface. The height is optional; the match still stands.
      }
    }
    const height =
      surfaceY !== null
        ? ` Surface at y ${surfaceY}.`
        : " Surface height unknown until that chunk loads; teleport with a safe-landing approach.";
    const underground = biome.tags.includes("caves")
      ? " Cave biome: it lies underground in that column; confirm the depth with get once the chunk is loaded."
      : "";
    return this.createSuccessResponse(
      `Nearest ${biome.id}: ${b.distance === 0 ? "at the origin" : `${b.distance} blocks ${b.compass}`}, x ${at.x}, z ${at.z} in ${d.dimension} (from ${d.origin.x}, ${d.origin.y}, ${d.origin.z}). Computed from the world seed; terrain edited since generation may differ.${height}${underground}`,
      {
        op: "locate",
        biome: biome.id,
        dimension: d.dimension,
        found: true,
        // The seed search's y is a sample height, not a place to stand.
        location: { x: at.x, z: at.z },
        surfaceY,
        origin: d.origin,
        distance: b.distance,
        bearing: { degrees: b.degrees, compass: b.compass },
        ...stats,
      }
    );
  }
}
