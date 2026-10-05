import { z } from "zod";
import { inputContract, toolInputMetadata } from "../schema-helpers.js";
import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { WeatherType } from "../../types/minecraft.js";

const inputFields = {
  action: z
    .enum([
      "set_time",
      "get_time",
      "get_day",
      "set_weather",
      "get_weather",
      "get_players",
      "get_world_info",
      "send_message",
      "get_connection_info",
      "sequence",
    ])
    .describe("World management action to perform"),
  time: z
    .number()
    .min(0)
    .max(24000)
    .describe(
      "Time in ticks (0-24000, where 0=dawn, 6000=noon, 12000=dusk, 18000=midnight)"
    )
    .optional(),
  weather: z
    .enum(["clear", "rain", "thunder"])
    .describe("Weather type to set")
    .optional(),
  duration: z
    .number()
    .min(0)
    .describe("Weather duration in ticks (optional)")
    .optional(),
  message: z.string().describe("Message to send to all players").optional(),
  target: z
    .string()
    .describe("Target player for message (optional, defaults to all players)")
    .optional(),
  steps: z
    .array(z.unknown())
    .describe(
      'Array of world actions for sequence. Each step should have "type" field and relevant parameters.'
    )
    .optional(),
};

function createInputSchema() {
  const { branch, actions } = inputContract("world", inputFields);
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
}

/**
 * World management tool
 * Specialized in controlling time, weather, and world information
 */
export class WorldTool extends BaseTool {
  readonly name = "world";
  readonly description =
    "World time/weather, online players and connection information. Actions: set_time, get_time, get_day, set_weather, get_weather, get_players, get_world_info, get_connection_info, send_message (all players, or target), sequence. For raw commands use execute_command.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Executes a world management operation
   *
   * @param args - World operation parameters
   * @param args.action - Action to perform (set_time, set_weather, get_info, etc.)
   * @param args.time - Time setting (0-23999, 0=6 AM, 12000=6 PM)
   * @param args.weather - Weather type (clear, rain, thunder)
   * @param args.duration - Weather duration (seconds)
   * @param args.message - Broadcast message
   * @param args.target - Message recipient (defaults to all players if omitted)
   * @param args.command - Minecraft command to execute
   * @returns Tool execution result
   */
  async execute(args: {
    action: string;
    time?: number;
    weather?: string;
    duration?: number;
    message?: string;
    target?: string;
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    // get_connection_info is allowed through even with no world — it returns
    // the disconnected state rather than an opaque error, making it a reliable
    // connection probe.
    if (args.action === "get_connection_info" && !this.world) {
      return {
        success: false,
        message: "Not connected to Minecraft.",
        data: { isValid: false, connected: false },
      };
    }

    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    try {
      const { action } = args;
      let result: ToolCallData;
      let message: string;

      switch (action) {
        case "set_time": {
          if (args.time === undefined)
            return { success: false, message: "Time required for set_time" };
          await this.world.setTimeOfDay(args.time);
          const timeDesc = this.getTimeDescription(args.time);
          message = `Time set to ${args.time} ticks (${timeDesc})`;
          break;
        }

        case "get_time": {
          // One round-trip instead of three: derive day and timeOfDay from gametime.
          const timeResult = await this.world.runCommand("time query gametime");
          const totalTicks = Number(
            (timeResult.statusMessage ?? "0").match(/\d+/)?.[0] ?? 0
          );
          const timeOfDay = totalTicks % 24000;
          const day = Math.floor(totalTicks / 24000);
          result = {
            timeOfDay,
            day,
            totalTicks,
            description: this.getTimeDescription(timeOfDay),
          };
          message = `Current time: ${timeOfDay} ticks (${this.getTimeDescription(timeOfDay)}) on day ${day}`;
          break;
        }

        case "get_day": {
          const day = await this.world.getDay();
          result = day;
          message = `Current day: ${day}`;
          break;
        }

        case "set_weather": {
          if (!args.weather)
            return {
              success: false,
              message: "Weather required for set_weather",
            };
          const weatherType = this.normalizeWeatherType(args.weather);
          await this.world.setWeather(weatherType, args.duration);
          message = args.duration
            ? `Weather set to ${args.weather} for ${args.duration} ticks`
            : `Weather set to ${args.weather}`;
          break;
        }

        case "get_weather": {
          result = await this.world.getWeather();
          message = `Current weather: ${String(result)}`;
          break;
        }

        case "get_players": {
          const players = await this.world.getPlayers();
          const playerInfo = players.map((p) => ({
            name: p.name,
            isLocal: p.isLocalPlayer,
          }));
          result = playerInfo;
          message = `Found ${players.length} players online`;
          break;
        }

        case "get_world_info":
          result = {
            name: this.world.name,
            connectedAt: this.world.connectedAt,
            averagePing: this.world.averagePing,
            maxPlayers: this.world.maxPlayers,
            isValid: this.world.isValid,
          };
          message = `World info retrieved: ${this.world.name}`;
          break;

        case "send_message":
          if (!args.message)
            return {
              success: false,
              message: "Message required for send_message",
            };
          return await this.executeCommand(
            args.target
              ? `tell ${JSON.stringify(args.target)} ${args.message}`
              : `say ${args.message}`
          );

        case "get_connection_info":
          result = {
            averagePing: this.world.averagePing,
            connectedAt: this.world.connectedAt,
            maxPlayers: this.world.maxPlayers,
            isValid: this.world.isValid,
          };
          message = "Connection info retrieved";
          break;

        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence action"
            );
          }
          return await this.executeSequence(args.steps as SequenceStep[]);

        default:
          return { success: false, message: `Unknown action: ${action}` };
      }

      return {
        success: true,
        message: message,
        data: {
          action,
          ...(result !== undefined ? { result } : {}),
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return this.createErrorResponse(
        `World management error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  private getTimeDescription(ticks: number): string {
    if (ticks >= 0 && ticks < 1000) return "Dawn";
    if (ticks >= 1000 && ticks < 5000) return "Morning";
    if (ticks >= 5000 && ticks < 7000) return "Noon";
    if (ticks >= 7000 && ticks < 11000) return "Afternoon";
    if (ticks >= 11000 && ticks < 13000) return "Dusk";
    if (ticks >= 13000 && ticks < 17000) return "Night";
    if (ticks >= 17000 && ticks < 19000) return "Midnight";
    return "Late Night";
  }

  private normalizeWeatherType(weather: string): WeatherType {
    switch (weather.toLowerCase()) {
      case "clear":
        return WeatherType.Clear;
      case "rain":
        return WeatherType.Rain;
      case "thunder":
        return WeatherType.Thunder;
      default:
        return WeatherType.Clear;
    }
  }

  /**
   * Executes a world-specific sequence step
   *
   * @param step - Step to execute
   * @param index - Step index
   * @returns Step execution result
   *
   * @protected
   * @override
   */
  protected override async executeSequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    // The wait step is handled by the base class
    if (step.type === "wait") {
      return await super.executeSequenceStep(step, index);
    }

    // Execute the world-specific step. The step carries the action as its
    // `type` plus optional, loosely-typed parameters; narrow each one to the
    // shape `execute` expects.
    const worldArgs: Parameters<WorldTool["execute"]>[0] = {
      action: step.type,
      ...(typeof step.time === "number" ? { time: step.time } : {}),
      ...(typeof step.weather === "string" ? { weather: step.weather } : {}),
      ...(typeof step.duration === "number" ? { duration: step.duration } : {}),
      ...(typeof step.message === "string" ? { message: step.message } : {}),
      ...(typeof step.target === "string" ? { target: step.target } : {}),
      ...(Array.isArray(step.steps)
        ? { steps: step.steps as SequenceStep[] }
        : {}),
    };
    return await this.execute(worldArgs);
  }
}
