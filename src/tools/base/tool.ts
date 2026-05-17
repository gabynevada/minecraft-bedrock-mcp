import {
  Tool,
  InputSchema,
  ToolCallResult,
  ToolCallData,
} from "../../types.js";
import type { World, Agent } from "../../types/minecraft.js";

/**
 * Interface representing a single step within a sequence
 */
export interface SequenceStep {
  type: string;
  [key: string]: unknown;
  wait_time?: number;
  on_error?: "continue" | "stop" | "retry";
  retry_count?: number;
}

/**
 * Abstract base class for all Minecraft control tools
 *
 * @description
 * This class provides the common foundation for all tools used to control
 * Minecraft Bedrock Edition. It implements a tool interface compliant with
 * the MCP (Model Context Protocol) specification and provides shared
 * functionality such as command execution, argument validation, and error
 * handling.
 *
 * @abstract
 * @implements {Tool}
 *
 * @example
 * ```typescript
 * export class CustomTool extends BaseTool {
 *   readonly name = 'custom_tool';
 *   readonly description = 'Description of the custom tool';
 *   readonly inputSchema = { ... };
 *
 *   async execute(args: any): Promise<ToolCallResult> {
 *     // Tool implementation
 *     return this.createSuccessResponse("Execution complete");
 *   }
 * }
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export abstract class BaseTool implements Tool {
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly inputSchema: InputSchema;

  protected world: World | null = null;
  protected agent: Agent | null = null;
  private commandExecutor?: (command: string) => Promise<ToolCallResult>;

  constructor() {}

  /**
   * The tool's execution method (implemented by each tool)
   *
   * @param args - The tool-specific argument object
   * @returns A Promise containing the tool execution result
   *
   * @abstract
   * @example
   * ```typescript
   * const result = await tool.execute({ x: 100, y: 64, z: 200 });
   * if (result.success) {
   *   console.log("Execution succeeded:", result.message);
   * }
   * ```
   */
  abstract execute(args: unknown): Promise<ToolCallResult>;

  /**
   * Validates the tool arguments
   *
   * @param args - The argument object to validate
   * @returns The validation result (true: valid, false: invalid)
   *
   * @protected
   * @example
   * ```typescript
   * if (!this.validateArgs(args)) {
   *   return this.createErrorResponse("Invalid arguments");
   * }
   * ```
   */
  protected validateArgs(args: unknown): boolean {
    try {
      // Basic validation logic
      if (!args || typeof args !== "object") {
        return false;
      }

      // Check the required fields
      const required = this.inputSchema.required || [];
      for (const field of required) {
        if (!(field in (args as Record<string, unknown>))) {
          return false;
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sets the Socket-BE World/Agent instances
   */
  public setSocketBEInstances(world: World | null, agent: Agent | null): void {
    this.world = world;
    this.agent = agent;
  }

  /**
   * Sets the command execution function (for backward compatibility)
   */
  public setCommandExecutor(
    executor: (command: string) => Promise<ToolCallResult>
  ): void {
    this.commandExecutor = executor;
  }

  /**
   * Executes a single Minecraft command
   *
   * @param command - The Minecraft command to execute (without the "/" prefix)
   * @returns The command execution result
   *
   * @protected
   * @example
   * ```typescript
   * const result = await this.executeCommand("setblock 0 64 0 minecraft:stone");
   * ```
   */
  protected async executeCommand(command: string): Promise<ToolCallResult> {
    if (!this.commandExecutor) {
      return { success: false, message: "Command executor not set" };
    }

    try {
      return await this.commandExecutor(command);
    } catch (error) {
      return {
        success: false,
        message: `Command execution error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Only echo full per-command results for small batches (token safety). */
  private static readonly BATCH_DETAIL_LIMIT = 25;
  /** Cap the failures list so a fully-failing huge batch can't token-bomb. */
  private static readonly BATCH_FAILURE_LIST_CAP = 50;

  /**
   * Executes multiple Minecraft commands as a batch
   *
   * Failure semantics match the {@link BatchTool} MCP surface so there is a
   * single mental model across both batch entry points: by default the batch
   * keeps going on errors and reports a tally; pass `stopOnError = true` to
   * halt at the first failure.
   *
   * Output is token-bounded: full per-command results are only echoed for
   * small batches; larger batches return a tally plus a capped failures list
   * so a big (or fully failing) batch can't blow up the MCP response.
   *
   * @param commands - The array of commands to execute
   * @param stopOnError - Whether to stop execution on an error (default: false)
   * @returns The batch execution result
   *
   * @protected
   * @example
   * ```typescript
   * const commands = [
   *   "setblock 0 64 0 minecraft:stone",
   *   "setblock 1 64 0 minecraft:dirt"
   * ];
   * const result = await this.executeBatch(commands);
   * ```
   */
  protected async executeBatch(
    commands: string[],
    stopOnError: boolean = false
  ): Promise<ToolCallResult> {
    const results: ToolCallResult[] = [];
    const failures: Array<{ i: number; message: string }> = [];
    let succeeded = 0;
    let hasError = false;
    const totalCommands = commands.length;
    const batchSize = 50; // Split into smaller batch sizes

    // Report progress for a large number of commands
    const shouldReportProgress = totalCommands > 100;

    for (
      let batchStart = 0;
      batchStart < totalCommands;
      batchStart += batchSize
    ) {
      const batchEnd = Math.min(batchStart + batchSize, totalCommands);
      const currentBatch = commands.slice(batchStart, batchEnd);

      // Progress report
      if (shouldReportProgress && batchStart > 0) {
        const progress = Math.round((batchStart / totalCommands) * 100);
        console.error(
          `Building progress: ${progress}% (${batchStart}/${totalCommands} blocks)`
        );
      }

      // Execute the commands in the batch
      for (const [localIndex, command] of currentBatch.entries()) {
        const globalIndex = batchStart + localIndex;
        const result = await this.executeCommand(command);

        if (!result.success) {
          hasError = true;

          if (stopOnError) {
            return {
              success: false,
              message: `Batch execution failed at command ${globalIndex + 1}: ${result.message}`,
            };
          }

          if (failures.length < BaseTool.BATCH_FAILURE_LIST_CAP) {
            failures.push({
              i: globalIndex,
              message: result.message ?? "failed",
            });
          }
        } else {
          succeeded++;
        }

        // Only retain full per-command detail for small batches (token safety).
        if (totalCommands <= BaseTool.BATCH_DETAIL_LIMIT) {
          results.push(result);
        }

        // Spread out processing at reasonable intervals (to reduce server load)
        if ((globalIndex + 1) % 10 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }

      // Wait a little between batches (for server stability)
      if (batchEnd < totalCommands) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    const successful = succeeded;
    const failed = totalCommands - succeeded;

    let message = `Batch execution completed. Successful: ${successful}, Failed: ${failed}`;
    if (failures.length === BaseTool.BATCH_FAILURE_LIST_CAP) {
      message += ` (failure list truncated to first ${BaseTool.BATCH_FAILURE_LIST_CAP})`;
    }

    // Full per-command detail only for small batches to keep the MCP
    // response bounded; larger batches return a tally + capped failures.
    const resultsData: ToolCallData = results.map((r) => ({
      success: r.success,
      ...(r.message !== undefined ? { message: r.message } : {}),
      ...(r.error !== undefined ? { error: r.error } : {}),
    }));

    return {
      success: !hasError,
      message,
      data: {
        successful,
        failed,
        totalCommands,
        failures,
        ...(totalCommands <= BaseTool.BATCH_DETAIL_LIMIT
          ? { results: resultsData }
          : {}),
      },
    };
  }

  /**
   * Normalizes a coordinate (truncates the fractional part)
   *
   * @param coord - The coordinate value to normalize
   * @returns The normalized integer coordinate
   *
   * @protected
   * @example
   * ```typescript
   * const x = this.normalizeCoordinate(100.7); // Result: 100
   * ```
   */
  protected normalizeCoordinate(coord: number): number {
    return Math.floor(coord);
  }

  /**
   * Validates that Minecraft coordinates are valid
   *
   * @param x - X coordinate
   * @param y - Y coordinate (must be within the range -64 to 320)
   * @param z - Z coordinate
   * @returns Whether the coordinates are valid
   *
   * @protected
   * @example
   * ```typescript
   * if (!this.validateCoordinates(x, y, z)) {
   *   return this.createErrorResponse("Invalid coordinates");
   * }
   * ```
   */
  protected validateCoordinates(x: number, y: number, z: number): boolean {
    // Basic limits for Minecraft coordinates
    const MAX_COORD = 30000000;
    const MIN_Y = -64;
    const MAX_Y = 320;

    return (
      Math.abs(x) <= MAX_COORD &&
      Math.abs(z) <= MAX_COORD &&
      y >= MIN_Y &&
      y <= MAX_Y
    );
  }

  /**
   * Normalizes a block ID
   */
  protected normalizeBlockId(blockId: string): string {
    // Standardize the minecraft: prefix
    if (!blockId.includes(":")) {
      return `minecraft:${blockId}`;
    }
    return blockId.toLowerCase();
  }

  /**
   * Creates an error response
   */
  protected createErrorResponse(message: string): ToolCallResult {
    return { success: false, message };
  }

  /**
   * Creates a success response
   */
  protected createSuccessResponse(
    message?: string,
    data?: ToolCallData
  ): ToolCallResult {
    return {
      success: true,
      ...(message !== undefined ? { message } : {}),
      ...(data !== undefined ? { data } : {}),
    };
  }

  /**
   * Base implementation of sequence execution
   * Each tool can override the concrete step execution
   *
   * @param steps - The array of steps to execute
   * @returns The sequence execution result
   *
   * @protected
   * @example
   * ```typescript
   * const steps = [
   *   { type: 'move', x: 100, y: 64, z: 200, wait_time: 1 },
   *   { type: 'place', block: 'stone', wait_time: 0.5 }
   * ];
   * const result = await this.executeSequence(steps);
   * ```
   */
  protected async executeSequence(
    steps: SequenceStep[]
  ): Promise<ToolCallResult> {
    if (!steps || !Array.isArray(steps) || steps.length === 0) {
      return this.createErrorResponse(
        "Steps array is required for sequence execution"
      );
    }

    try {
      let totalDuration = 0;
      const results: string[] = [];

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (step === undefined) {
          continue;
        }
        const stepResult = await this.executeSequenceStep(step, i);

        if (!stepResult.success) {
          const errorAction = step.on_error || "stop";

          switch (errorAction) {
            case "continue":
              results.push(
                `Step ${i + 1}: Failed but continuing - ${stepResult.message}`
              );
              break;
            case "retry": {
              const retryResult = await this.retrySequenceStep(step, i);
              if (!retryResult.success) {
                return this.createErrorResponse(
                  `Step ${i + 1} failed after retries: ${retryResult.message}`
                );
              }
              results.push(
                `Step ${i + 1}: Succeeded after retry - ${retryResult.message}`
              );
              break;
            }
            case "stop":
            default:
              return this.createErrorResponse(
                `Step ${i + 1} failed: ${stepResult.message}`
              );
          }
        } else {
          results.push(`Step ${i + 1}: ${stepResult.message || "Executed"}`);
        }

        // Handle the wait time
        const waitTime = step.wait_time || 0;
        if (waitTime > 0 && i < steps.length - 1) {
          await this.delay(waitTime);
          totalDuration += waitTime;
        }
      }

      return this.createSuccessResponse(
        `Sequence completed: ${steps.length} steps executed over ${totalDuration.toFixed(1)}s\n` +
          results.join("\n")
      );
    } catch (error) {
      return this.createErrorResponse(
        `Sequence execution failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Executes a single step within a sequence
   * Each tool must override this with its concrete implementation
   *
   * @param step - The step to execute
   * @param index - The index of the step
   * @returns The step execution result
   *
   * @protected
   * @virtual
   */
  protected async executeSequenceStep(
    step: SequenceStep,
    _index: number
  ): Promise<ToolCallResult> {
    // Default implementation: anything other than "wait" must be overridden by each tool
    if (step.type === "wait") {
      const waitTime = step.wait_time || 1;
      await this.delay(waitTime);
      return this.createSuccessResponse(`Waited ${waitTime}s`);
    }

    return this.createErrorResponse(
      `Unknown step type: ${step.type}. Override executeSequenceStep in your tool.`
    );
  }

  /**
   * Retries a failed step
   *
   * @param step - The step to retry
   * @param index - The index of the step
   * @returns The retry result
   *
   * @protected
   */
  protected async retrySequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    const maxRetries = step.retry_count || 3;

    for (let retry = 1; retry <= maxRetries; retry++) {
      if (process.stdin.isTTY !== false) {
        console.error(
          `Retrying step ${index + 1}, attempt ${retry}/${maxRetries}`
        );
      }

      // Wait a little before retrying
      await this.delay(0.5);

      const result = await this.executeSequenceStep(step, index);
      if (result.success) {
        return result;
      }

      if (retry === maxRetries) {
        return this.createErrorResponse(
          `Step failed after ${maxRetries} retries: ${result.message}`
        );
      }
    }

    return this.createErrorResponse("Retry logic error");
  }

  /**
   * Promise-based delay utility
   *
   * @param seconds - The wait time (in seconds)
   * @returns Promise
   *
   * @protected
   */
  protected delay(seconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }

  /**
   * Retrieves the tool information (for the MCP protocol)
   */
  public getToolInfo(): Tool {
    return {
      name: this.name,
      description: this.description,
      inputSchema: this.inputSchema,
    };
  }
}
