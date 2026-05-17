/**
 * Token Optimizer Utility
 * Token-reduction optimizations based on the Anthropic article "Code Execution with MCP".
 *
 * Main optimization techniques:
 * 1. Data filtering - return only the necessary information
 * 2. Summarization - return statistics instead of detailed data
 * 3. Intermediate result compression - condense large amounts of data
 *
 * @see https://www.anthropic.com/engineering/code-execution-with-mcp
 */

/** A 3D coordinate as reported by the Minecraft APIs. */
interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/** Block entry shape accepted by {@link summarizeBlockData}. */
interface BlockLike {
  type?: string;
  typeId?: string;
  location?: Vec3Like;
  position?: Vec3Like;
}

/** Entity entry shape accepted by {@link summarizeEntities}. */
interface EntityLike {
  type?: string;
  typeId?: string;
}

/**
 * Generic data array summarization function.
 * Converts large amounts of data such as blocks or entities into statistics.
 *
 * @param data - The data array
 * @param typeExtractor - Function that extracts the type information
 * @param customAggregator - Custom aggregation logic (optional)
 * @returns A statistical summary
 */
function summarizeData<
  T,
  R extends { total: number; byType: Record<string, number> },
>(
  data: T[],
  typeExtractor: (item: T) => string,
  customAggregator?: (item: T, result: R) => void,
  defaultResult?: R
): R {
  if (!data || data.length === 0) {
    return defaultResult || ({ total: 0, byType: {} } as R);
  }

  const result: R = defaultResult || ({ total: data.length, byType: {} } as R);
  result.total = data.length;

  for (const item of data) {
    // Count by type
    const type = typeExtractor(item);
    result.byType[type] = (result.byType[type] || 0) + 1;

    // Custom aggregation logic
    if (customAggregator) {
      customAggregator(item, result);
    }
  }

  return result as R;
}

/**
 * Converts a large amount of block data into a statistical summary.
 *
 * Before: 10,000 lines of block data → tens of thousands of tokens
 * After: statistical summary → a few hundred tokens (98%+ reduction)
 *
 * @param blocks - The block data array
 * @returns A statistical summary
 */
export function summarizeBlockData(blocks: BlockLike[]): {
  total: number;
  byType: Record<string, number>;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
  volume: number;
} {
  const defaultResult = {
    total: 0,
    byType: {},
    bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
    volume: 0,
  };

  if (!blocks || blocks.length === 0) {
    return defaultResult;
  }

  // Initial values for boundary calculation
  const boundsTracker = {
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  };

  const result = summarizeData(
    blocks,
    (block) => block.type || block.typeId || "unknown",
    (block, _res) => {
      // Compute the bounds
      const pos = block.location || block.position;
      if (pos) {
        boundsTracker.minX = Math.min(boundsTracker.minX, pos.x);
        boundsTracker.maxX = Math.max(boundsTracker.maxX, pos.x);
        boundsTracker.minY = Math.min(boundsTracker.minY, pos.y);
        boundsTracker.maxY = Math.max(boundsTracker.maxY, pos.y);
        boundsTracker.minZ = Math.min(boundsTracker.minZ, pos.z);
        boundsTracker.maxZ = Math.max(boundsTracker.maxZ, pos.z);
      }
    },
    { ...defaultResult, bounds: boundsTracker, volume: 0 }
  );

  // Compute the volume
  const { minX, maxX, minY, maxY, minZ, maxZ } = boundsTracker;
  result.volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
  result.bounds = { minX, maxX, minY, maxY, minZ, maxZ };

  return result;
}

/**
 * Summarizes a list of entities.
 *
 * @param entities - The entity array
 * @returns An entity summary
 */
export function summarizeEntities(entities: EntityLike[]): {
  total: number;
  byType: Record<string, number>;
  players: number;
  mobs: number;
  items: number;
} {
  const defaultResult = {
    total: 0,
    byType: {},
    players: 0,
    mobs: 0,
    items: 0,
  };

  if (!entities || entities.length === 0) {
    return defaultResult;
  }

  return summarizeData(
    entities,
    (entity) => entity.typeId || entity.type || "unknown",
    (entity, result) => {
      const type = entity.typeId || entity.type || "unknown";
      if (type.includes("player")) result.players++;
      else if (type.includes("item")) result.items++;
      else result.mobs++;
    },
    defaultResult
  );
}

/**
 * Optimizes a build result.
 * Returns a summary instead of detailed logs.
 *
 * @param result - The build result
 * @returns The optimized result
 */
interface BuildResultData {
  blocksPlaced?: number;
  blocks?: { length: number };
  buildTime?: number;
  optimizationStats?: { before?: number; after?: number };
}

interface BuildSummary {
  blocksPlaced?: number;
  buildTime?: number;
  optimizationRatio?: string;
}

export function optimizeBuildResult(result: {
  success: boolean;
  message?: string;
  data?: BuildResultData;
}): {
  success: boolean;
  message: string;
  summary?: BuildSummary;
} {
  if (!result.success || !result.data) {
    return {
      success: result.success,
      message: result.message || "Build operation completed",
    };
  }

  // Extract a summary from the data
  const data = result.data;
  const summary: BuildSummary = {};

  if (data.blocksPlaced !== undefined) {
    summary.blocksPlaced = data.blocksPlaced;
  } else if (data.blocks?.length) {
    summary.blocksPlaced = data.blocks.length;
  }

  if (data.buildTime !== undefined) {
    summary.buildTime = data.buildTime;
  }

  const stats = data.optimizationStats;
  if (stats && stats.before && stats.after) {
    const ratio = ((1 - stats.after / stats.before) * 100).toFixed(1);
    summary.optimizationRatio = `${ratio}% reduction (${stats.before} → ${stats.after})`;
  }

  const hasSummary = Object.keys(summary).length > 0;
  return {
    success: result.success,
    message: result.message || "Build completed",
    ...(hasSummary ? { summary } : {}),
  };
}

/**
 * Optimizes a command execution result.
 * Summarizes large response data.
 *
 * @param commandResult - The command execution result
 * @returns The optimized result
 */
interface CommandResultLike {
  statusCode?: number;
  successCount?: number;
  error?: string;
  statusMessage?: string;
  command?: string;
}

interface CommandResultDetails {
  status?: string;
  error?: string;
}

export function optimizeCommandResult(
  commandResult: CommandResultLike | null | undefined
): {
  success: boolean;
  command?: string;
  summary: string;
  details?: CommandResultDetails;
} {
  if (!commandResult) {
    return {
      success: false,
      summary: "No result data",
    };
  }

  // Determine success/failure
  const success =
    commandResult.statusCode === 0 ||
    (commandResult.successCount !== undefined &&
      commandResult.successCount > 0) ||
    !commandResult.error;

  // Generate a summary
  let summary = success ? "Command executed successfully" : "Command failed";

  if (commandResult.successCount !== undefined) {
    summary += ` (${commandResult.successCount} operations)`;
  }

  // Keep detail data to a minimum
  const details: CommandResultDetails = {};
  if (commandResult.statusMessage) {
    details.status = commandResult.statusMessage;
  }
  if (commandResult.error) {
    details.error = commandResult.error;
  }

  const hasDetails = Object.keys(details).length > 0;
  return {
    success,
    ...(commandResult.command !== undefined
      ? { command: commandResult.command }
      : {}),
    summary,
    ...(hasDetails ? { details } : {}),
  };
}

/**
 * Progressive disclosure.
 * Returns only a summary at first; details are fetched via a separate action.
 *
 * @param data - The original data
 * @param detailLevel - Detail level ('summary' | 'basic' | 'full')
 * @returns The filtered data
 */
export interface ProgressiveSummary {
  count: number;
  hint: string;
}

export function progressiveDisclose<T>(
  data: T[],
  detailLevel: "summary" | "basic" | "full" = "summary"
): T[] | ProgressiveSummary {
  if (!data || data.length === 0) return [];

  switch (detailLevel) {
    case "summary":
      // Summary only (minimal tokens)
      return {
        count: data.length,
        hint: `Use detailLevel='basic' to see first 5 items, or 'full' for all ${data.length} items`,
      };

    case "basic":
      // First 5 items only
      return data.slice(0, 5);

    case "full":
      // All data (warning: consumes a large number of tokens)
      return data;

    default:
      return data.slice(0, 5);
  }
}

/**
 * Estimates token usage.
 *
 * @param text - The text
 * @returns The estimated number of tokens (1 token ≈ 4 characters)
 */
export function estimateTokens(text: string): number {
  // Rough estimate: English is 4 chars/token, Japanese is 2 chars/token.
  // Match the full 7-bit ASCII range (U+0000–U+007F). The range deliberately
  // includes control characters, so the pattern is built dynamically rather
  // than written as a literal that would contain a raw control char.
  const asciiRange = `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x7f)}]`;
  const asciiChars = (text.match(new RegExp(asciiRange, "g")) || []).length;
  const nonAsciiChars = text.length - asciiChars;

  return Math.ceil(asciiChars / 4 + nonAsciiChars / 2);
}

/**
 * Checks response size and warns if it is too large.
 *
 * @param response - The response object
 * @param maxTokens - The maximum number of tokens (default: 2000)
 * @returns A warning message (if any)
 */
export function checkResponseSize(
  response: unknown,
  maxTokens: number = 2000
): string | null {
  const responseText =
    typeof response === "string" ? response : JSON.stringify(response);

  const estimatedTokens = estimateTokens(responseText);

  if (estimatedTokens > maxTokens) {
    return `⚠️ Large response (≈${estimatedTokens} tokens). Consider using summary mode to reduce token usage.`;
  }

  return null;
}
