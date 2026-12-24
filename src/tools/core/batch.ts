import { commandSchema } from "../../jobs/schema.js";
import { z } from "zod";
import { toolInputMetadata } from "../schema-helpers.js";
import { BaseTool } from "../base/tool.js";
import { ToolCallResult, InputSchema } from "../../types.js";
import {
  withLoadedRegion,
  RegionBounds,
} from "../../utils/integration/ensure-loaded.js";

/** Bound runtime and sequence preflight to the same batch size. */
const MAX_COMMANDS = 1000;

const inputFields = {
  commands: z
    .array(
      commandSchema.describe('A single Minecraft command (no leading "/")')
    )
    .min(1)
    .max(MAX_COMMANDS)
    .describe(
      'Array of Minecraft command strings to run in order (no leading "/"). Example: ["fill 0 64 0 9 64 9 stone","summon zombie 5 65 5"]'
    ),
  stop_on_error: z
    .boolean()
    .describe(
      "Stop at the first failing command instead of running the rest (default: false)"
    )
    .optional(),
};

/**
 * Generic raw-command batch tool.
 *
 * Runs an array of Minecraft commands server-side in one MCP call instead of
 * the caller issuing dozens/hundreds of individual execute_command round-trips
 * (the dominant cost when carving mazes or spawning waves).
 *
 * Two correctness properties this tool guarantees:
 *
 *  1. Chunk-loading: block-affecting commands (setblock/fill/clone/summon/
 *     structure) silently no-op in unloaded chunks when no player is nearby.
 *     The batch is wrapped in a temporary ticking area covering the bounding
 *     box of every absolute coordinate it can parse, mirroring the building
 *     tools' `withLoadedRegion` guard. Best-effort: relative/selector commands
 *     contribute no bounds and the batch still runs.
 *
 *  2. Honest status + connection awareness: each command goes through the
 *     shared `executeCommand` path (single source of truth for the Bedrock
 *     `statusCode < 0` rule and for disconnect/timeout translation). If the
 *     connection drops mid-batch the run aborts immediately instead of
 *     hammering a dead socket for the remaining (up to 1000) commands.
 *
 * Output is token-bounded: a tally is always returned; failures are listed
 * (capped); full per-command detail only for small batches.
 */
export class BatchTool extends BaseTool {
  readonly name = "batch";
  readonly description =
    "Run many raw Minecraft commands in ONE call (server-side, throttled, chunk-loaded). Pass `commands` as an array of command strings (no leading slash). Block-affecting commands with absolute coordinates are kept chunk-loaded automatically. Returns a per-command success tally plus failures. Use this instead of issuing many execute_command calls (e.g. hundreds of fill/summon).";

  /** Only echo full per-command results for small batches (token safety). */
  private static readonly DETAIL_LIMIT = 25;
  /** Cap the failures list so a fully-failing huge batch can't token-bomb. */
  private static readonly FAILURE_LIST_CAP = 50;

  /**
   * Fixed coordinate token positions (0-based, after the command name) for the
   * block-affecting commands worth keeping chunk-loaded. Each tuple is one
   * (x,y,z) triple's token indices within the whitespace-split command.
   */
  private static readonly COORD_TOKENS = new Map<string, number[][]>(
    Object.entries({
      setblock: [[1, 2, 3]],
      fill: [
        [1, 2, 3],
        [4, 5, 6],
      ],
      clone: [
        [1, 2, 3],
        [4, 5, 6],
        [7, 8, 9],
      ],
      summon: [[2, 3, 4]],
      // `structure load <name> <x> <y> <z>`
      structure: [[3, 4, 5]],
    })
  );

  override readonly nativeInputSchema = z.object(inputFields);
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Parse a finite signed number from a command token. Returns null for
   * relative (`~`/`^`), selector, or otherwise non-absolute tokens — those
   * intentionally contribute no bounds.
   */
  private static parseAbsoluteCoord(token: string | undefined): number | null {
    if (token === undefined) return null;
    if (!/^-?\d+(\.\d+)?$/.test(token)) return null;
    const n = Number(token);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Bounding box of every absolute coordinate in known block-affecting
   * commands. Returns null when nothing parseable is found (so the caller
   * skips the ticking-area guard rather than guessing a wrong region).
   */
  private static boundsOf(commands: string[]): RegionBounds | null {
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    let found = false;

    for (const raw of commands) {
      const tokens = String(raw ?? "")
        .replace(/^\//, "")
        .trim()
        .split(/\s+/);
      const triples = BatchTool.COORD_TOKENS.get(
        tokens[0]?.toLowerCase() ?? ""
      );
      if (!triples) continue;

      for (const [xi, yi, zi] of triples) {
        const x = BatchTool.parseAbsoluteCoord(tokens[xi!]);
        const y = BatchTool.parseAbsoluteCoord(tokens[yi!]);
        const z = BatchTool.parseAbsoluteCoord(tokens[zi!]);
        if (x === null || y === null || z === null) continue;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
        maxZ = Math.max(maxZ, z);
        found = true;
      }
    }

    return found ? { minX, minY, minZ, maxX, maxY, maxZ } : null;
  }

  /** True when a command result message indicates the link to Minecraft is gone. */
  private static isConnectionLost(message: string | undefined): boolean {
    return /is not connected|did not respond within the timeout|disconnected mid-command/i.test(
      message ?? ""
    );
  }

  async execute(args: {
    commands?: string[];
    stop_on_error?: boolean;
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    const commands = args.commands;
    if (!Array.isArray(commands) || commands.length === 0) {
      return this.createErrorResponse(
        "commands must be a non-empty array of strings"
      );
    }
    if (commands.length > MAX_COMMANDS) {
      return this.createErrorResponse(
        `Too many commands (${commands.length}). Max ${MAX_COMMANDS} per call; split into multiple batches.`
      );
    }

    if (!inputFields.commands.safeParse(commands).success)
      return this.createErrorResponse(
        "Invalid batch command or command too long"
      );
    if (this.batchExecutor) {
      const bounds = BatchTool.boundsOf(commands);
      const run = () =>
        this.batchExecutor!(commands, args.stop_on_error === true);
      if (!bounds) return run();
      const connection = this.world.connectionSignal;
      let started = false;
      let finished: ToolCallResult | undefined;
      try {
        return await withLoadedRegion(this.world, bounds, async (context) => {
          started = true;
          const result = await run();
          finished = {
            ...result,
            data: {
              ...(result.data as Record<string, unknown>),
              chunkLoaded: context.chunkLoaded,
            },
          };
          return finished;
        });
      } catch (error) {
        // Losing the connection also ends the wait for the region. It must not
        // hide what is known about the commands.
        if (finished) return finished;
        if (started || !connection?.aborted) throw error;
        return {
          success: false,
          message: "Batch error: World connection changed",
          code: "WORLD_CHANGED",
          outcome: "not_started",
          retryable: false,
        };
      }
    }
    const stopOnError = args.stop_on_error === true;
    const results: Array<{
      i: number;
      command: string;
      success: boolean;
      status: string;
    }> = [];
    const failures: Array<{ i: number; command: string; status: string }> = [];
    let succeeded = 0;
    let unknown = false;
    let connectionLost = false;
    let ranCount = 0;

    const runAll = async (): Promise<void> => {
      for (let i = 0; i < commands.length; i++) {
        const command = String(commands[i] ?? "")
          .replace(/^\//, "")
          .trim();
        let success = false;
        let status: string;

        if (!command) {
          status = "empty command";
        } else {
          // Route through the shared executeCommand path: single source of
          // truth for the statusCode<0 rule and for disconnect/timeout
          // translation. Throwing is already caught and turned into a
          // failing ToolCallResult there.
          const res = await this.executeCommand(command);
          success = res.success;
          if (res.outcome === "unknown") unknown = true;
          status = res.message || (success ? "ok" : "failed");

          if (!success && BatchTool.isConnectionLost(res.message)) {
            // The link to Minecraft is gone — running the remaining
            // commands would just stall on the packet timeout each time.
            connectionLost = true;
            if (failures.length < BatchTool.FAILURE_LIST_CAP) {
              failures.push({ i, command, status });
            }
            if (commands.length <= BatchTool.DETAIL_LIMIT) {
              results.push({ i, command, success, status });
            }
            ranCount = i + 1;
            return;
          }
        }

        if (success) {
          succeeded++;
        } else if (failures.length < BatchTool.FAILURE_LIST_CAP) {
          failures.push({ i, command, status });
        }

        if (commands.length <= BatchTool.DETAIL_LIMIT) {
          results.push({ i, command, success, status });
        }

        ranCount = i + 1;

        if (!success && stopOnError) {
          return;
        }

        // Throttle for server stability (mirrors BaseTool.executeBatch).
        if ((i + 1) % 10 === 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
    };

    // Keep block-affecting commands chunk-loaded for the duration of the
    // batch. Best-effort: if no absolute coordinates are parseable (relative
    // coords, selectors, non-block commands) the batch runs without the guard
    // — behavior is then no worse than issuing the commands individually.
    const bounds = BatchTool.boundsOf(commands);
    let chunkLoaded = false;
    if (bounds) {
      await withLoadedRegion(this.world, bounds, async (context) => {
        chunkLoaded = context.chunkLoaded;
        await runAll();
      });
    } else {
      await runAll();
    }

    const total = commands.length;
    const failed = ranCount - succeeded;
    const skipped = total - ranCount;
    const stoppedEarly = ranCount < total;

    let message = `Batch: ${succeeded}/${total} commands succeeded`;
    if (failed > 0) message += `, ${failed} failed`;
    if (connectionLost) {
      message += `; aborted after command ${ranCount} — Minecraft connection lost (${skipped} not run)`;
    } else if (stoppedEarly) {
      message += ` (stopped early on first error, ${skipped} not run)`;
    }
    message += ".";
    if (failures.length === BatchTool.FAILURE_LIST_CAP) {
      message += ` (failure list truncated to first ${BatchTool.FAILURE_LIST_CAP})`;
    }

    // Deliberate success semantics (review #5): `success` is strict — true
    // only when every command ran and succeeded. Partial progress is normal
    // for mazes/waves, so it is reported losslessly via the `succeeded` /
    // `failed` / `skipped` tally and the `failures` list rather than by
    // softening this flag. Callers branch on the tally, not on `success`.
    return {
      success: failed === 0 && !connectionLost && !stoppedEarly,
      ...(failed
        ? {
            retryable: false,
            outcome: unknown ? ("unknown" as const) : ("partial" as const),
          }
        : {}),
      message,
      data: {
        total,
        succeeded,
        failed,
        skipped,
        stoppedEarly,
        connectionLost,
        chunkLoaded,
        failures,
        // Full detail only for small batches to keep responses bounded.
        ...(total <= BatchTool.DETAIL_LIMIT ? { results } : {}),
      },
    };
  }
}
