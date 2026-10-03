/**
 * Biome queries for the bridge's `biome` tool.
 *
 * calculateClosestBiomeFromSeed is one synchronous native search, so a huge
 * box can stall the script thread long enough for the BDS watchdog to stop
 * the server. The bridge therefore widens `size` across separate tasks and
 * this handler refuses anything above MAX_LOCATE_SIZE.
 */
import {
  BiomeTypes,
  world,
  type Dimension,
  type Vector3,
} from "@minecraft/server";

// Wire type — must match TaskBiomeOp in src/transport/pack-bridge.ts.
export interface BiomeTask {
  type: "biomeOp";
  id: string;
  op: "list" | "get" | "locate";
  /** get/locate: origin is this player's location and dimension. */
  playerName?: string;
  /** get/locate: explicit origin when no player is given. */
  location?: Vector3;
  dimension?: string;
  /** locate: full biome id, e.g. minecraft:cherry_grove. */
  biome?: string;
  /** locate: horizontal edge of the search box, centred on the origin. */
  size?: number;
}

interface BiomeResult {
  id: string;
  statusCode: number;
  statusMessage: string;
  data?: unknown;
}

// The engine rejects boxes outside this range ("Invalid bounding box x size").
export const MIN_LOCATE_SIZE = 128;
export const MAX_LOCATE_SIZE = 8000;

function shortDimension(id: string): string {
  return id.replace(/^minecraft:/, "");
}

function floorVec(v: Vector3): Vector3 {
  return { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) };
}

function resolveOrigin(
  task: BiomeTask
): { dimension: Dimension; location: Vector3 } | string {
  if (task.playerName) {
    const player = world.getPlayers().find((p) => p.name === task.playerName);
    if (!player) return `Player ${task.playerName} not found`;
    if (
      task.dimension &&
      shortDimension(player.dimension.id) !== shortDimension(task.dimension)
    )
      return `Player ${task.playerName} is in ${shortDimension(player.dimension.id)}, not ${shortDimension(task.dimension)}; pass coordinates and dimension instead`;
    return {
      dimension: player.dimension,
      location: floorVec(player.location),
    };
  }
  if (!task.location) return "playerName or location required";
  return {
    dimension: world.getDimension(task.dimension ?? "overworld"),
    location: floorVec(task.location),
  };
}

export function handleBiomeOp(task: BiomeTask): BiomeResult {
  const fail = (message: string): BiomeResult => ({
    id: task.id,
    statusCode: -1,
    statusMessage: message,
  });
  const ok = (data: unknown): BiomeResult => ({
    id: task.id,
    statusCode: 0,
    statusMessage: "",
    data,
  });
  try {
    if (task.op === "list") {
      const biomes = BiomeTypes.getAll()
        .map((b) => ({ id: b.id, tags: b.getTags() }))
        .sort((a, b) => a.id.localeCompare(b.id));
      return ok({ biomes });
    }

    const origin = resolveOrigin(task);
    if (typeof origin === "string") return fail(origin);
    const dimension = shortDimension(origin.dimension.id);

    if (task.op === "get") {
      try {
        const biome = origin.dimension.getBiome(origin.location);
        return ok({
          biome: biome.id,
          tags: biome.getTags(),
          location: origin.location,
          dimension,
          loaded: true,
        });
      } catch (error) {
        if (
          error instanceof Error &&
          error.name === "LocationInUnloadedChunkError"
        )
          return ok({
            biome: null,
            location: origin.location,
            dimension,
            loaded: false,
          });
        throw error;
      }
    }

    if (task.op === "locate") {
      if (!task.biome) return fail("biome required");
      if (!BiomeTypes.get(task.biome))
        return fail(`Unknown biome ${task.biome}`);
      const size = Math.floor(task.size ?? 0);
      if (size < MIN_LOCATE_SIZE || size > MAX_LOCATE_SIZE)
        return fail(`size must be ${MIN_LOCATE_SIZE}..${MAX_LOCATE_SIZE}`);
      const range = origin.dimension.heightRange;
      const started = Date.now();
      const found = origin.dimension.calculateClosestBiomeFromSeed(
        origin.location,
        task.biome,
        { boundingSize: { x: size, y: range.max - range.min, z: size } }
      );
      return ok({
        found: found ? floorVec(found) : null,
        origin: origin.location,
        dimension,
        size,
        elapsedMs: Date.now() - started,
      });
    }

    return fail("Unknown biomeOp");
  } catch (error) {
    return fail(String(error));
  }
}
