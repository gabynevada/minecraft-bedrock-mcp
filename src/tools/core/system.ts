import { z } from "zod";
import {
  inputContract,
  toolInputMetadata,
  controls,
  wait,
} from "../schema-helpers.js";
import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { DisplaySlotId, ObjectiveSortOrder } from "../../types/minecraft.js";

/**
 * Parameters accepted by the system tool's operations
 */
interface SystemArgs {
  category: string;
  action: string;
  objective_id?: string;
  display_name?: string;
  player_name?: string;
  score?: number;
  display_slot?: string;
  sort_order?: string;
  title?: string;
  subtitle?: string;
  message?: string;
  fade_in?: number;
  stay?: number;
  fade_out?: number;
  steps?: SequenceStep[];
}

const inputFields = {
  category: z
    .enum(["scoreboard", "screen", "sequence"])
    .describe("System category to use"),
  action: z.string().describe("Action to perform within the category"),
  objective_id: z.string().describe("Scoreboard objective ID").optional(),
  display_name: z.string().describe("Display name for objective").optional(),
  player_name: z
    .string()
    .describe("Target player name (optional, defaults to local player)")
    .optional(),
  score: z.number().describe("Score value").optional(),
  display_slot: z
    .enum(["sidebar", "list", "belowname"])
    .describe("Display slot for scoreboard")
    .optional(),
  sort_order: z
    .enum(["ascending", "descending"])
    .describe("Sort order for scoreboard")
    .optional(),
  title: z.string().describe("Title text").optional(),
  subtitle: z.string().describe("Subtitle text").optional(),
  message: z.string().describe("Action bar message").optional(),
  fade_in: z
    .number()
    .describe("Fade in duration in ticks (default: 10)")
    .optional(),
  stay: z.number().describe("Stay duration in ticks (default: 70)").optional(),
  fade_out: z
    .number()
    .describe("Fade out duration in ticks (default: 20)")
    .optional(),
  steps: z
    .array(z.unknown())
    .describe(
      'Array of system actions for sequence. Each step should have "category" and "action" fields and relevant parameters.'
    )
    .optional(),
};

function createInputSchema() {
  const { branch } = inputContract("system", inputFields);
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

/**
 * Minecraft system tool
 * Specialized in scoreboards, screen displays, and system features
 */
export class SystemTool extends BaseTool {
  readonly name = "system";
  readonly description =
    "System features, selected by `category` + `action`. " +
    "category=scoreboard actions: list_objectives, create_objective, remove_objective, get_score, set_score, add_score, remove_score, reset_score, set_display, get_all_scores. " +
    "category=screen actions: show_title (big centered text; supports subtitle + fade_in/stay/fade_out), update_subtitle, show_action_bar (bottom message), set_title_duration, clear_title, reset_title, check_screen_valid. " +
    "category=sequence: run multiple system steps in order. " +
    "Use for scoreboards/game stats, on-screen titles & action bars, and player UI notifications.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Executes a system feature
   *
   * @param args - System operation parameters
   * @param args.category - System category (scoreboard, screen)
   * @param args.action - Action to perform
   * @param args.objective_id - Scoreboard objective ID
   * @param args.display_name - Display name
   * @param args.player_name - Target player name
   * @param args.score - Score value
   * @param args.display_slot - Display slot (sidebar, belowname, etc.)
   * @param args.sort_order - Sort order (ascending, descending)
   * @param args.title - Title text
   * @param args.subtitle - Subtitle text
   * @param args.message - Message text
   * @returns Tool execution result
   */
  async execute(args: SystemArgs): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available for system operations.",
      };
    }

    try {
      const { category, action } = args;

      switch (category) {
        case "scoreboard":
          return await this.executeScoreboardOperation(action, args);
        case "screen":
          return await this.executeScreenOperation(action, args);
        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence category"
            );
          }
          return await this.executeSequence(args.steps as SequenceStep[]);
        default:
          return {
            success: false,
            message: `Unknown category: ${category}. Use: scoreboard, screen, sequence`,
          };
      }
    } catch (error) {
      return this.createErrorResponse(
        `System operation error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  private async executeScoreboardOperation(
    action: string,
    args: SystemArgs
  ): Promise<ToolCallResult> {
    if (!this.world) {
      return { success: false, message: "World not available" };
    }
    const scoreboard = this.world.scoreboard;
    let result: ToolCallData;
    let message: string;

    switch (action) {
      case "list_objectives": {
        const objectives = await scoreboard.getObjectives();
        result = objectives.map((o) => o.toJSON());
        message = "Scoreboard objectives listed";
        break;
      }

      case "create_objective": {
        if (!args.objective_id)
          return {
            success: false,
            message: "objective_id required for create_objective",
          };
        const created =
          args.display_name !== undefined
            ? await scoreboard.addObjective(
                args.objective_id,
                args.display_name
              )
            : await scoreboard.addObjective(args.objective_id);
        if (!created)
          return this.createErrorResponse("Objective creation rejected");
        result = created.toJSON();
        message = `Objective ${args.objective_id} created`;
        break;
      }

      case "remove_objective":
        if (!args.objective_id)
          return {
            success: false,
            message: "objective_id required for remove_objective",
          };
        result = await scoreboard.removeObjective(args.objective_id);
        if (!result)
          return this.createErrorResponse("Objective removal rejected");
        message = `Objective ${args.objective_id} removed`;
        break;

      case "get_score": {
        if (!args.objective_id)
          return {
            success: false,
            message: "objective_id required for get_score",
          };
        const targetForGet = args.player_name || this.world.localPlayer?.name;
        if (!targetForGet)
          return { success: false, message: "No player available" };
        result = await scoreboard.getScore(targetForGet, args.objective_id);
        message = `Score retrieved for ${targetForGet} in ${args.objective_id}: ${String(result)}`;
        break;
      }

      case "set_score": {
        if (!args.objective_id || args.score === undefined) {
          return {
            success: false,
            message: "objective_id and score required for set_score",
          };
        }
        const targetForSet = args.player_name || this.world.localPlayer?.name;
        if (!targetForSet)
          return { success: false, message: "No player available" };
        result = await scoreboard.setScore(
          targetForSet,
          args.objective_id,
          args.score
        );
        message = `Score set to ${args.score} for ${targetForSet} in ${args.objective_id}`;
        break;
      }

      case "add_score": {
        if (!args.objective_id || args.score === undefined) {
          return {
            success: false,
            message: "objective_id and score required for add_score",
          };
        }
        const targetForAdd = args.player_name || this.world.localPlayer?.name;
        if (!targetForAdd)
          return { success: false, message: "No player available" };
        result = await scoreboard.addScore(
          targetForAdd,
          args.objective_id,
          args.score
        );
        message = `Added ${args.score} to ${targetForAdd} in ${args.objective_id}`;
        break;
      }

      case "remove_score": {
        if (!args.objective_id || args.score === undefined) {
          return {
            success: false,
            message: "objective_id and score required for remove_score",
          };
        }
        const targetForRemove =
          args.player_name || this.world.localPlayer?.name;
        if (!targetForRemove)
          return { success: false, message: "No player available" };
        result = await scoreboard.removeScore(
          targetForRemove,
          args.objective_id,
          args.score
        );
        message = `Removed ${args.score} from ${targetForRemove} in ${args.objective_id}`;
        break;
      }

      case "reset_score": {
        const targetForReset = args.player_name || this.world.localPlayer?.name;
        if (!targetForReset)
          return { success: false, message: "No player available" };
        await scoreboard.resetScore(targetForReset, args.objective_id);
        message = `Score reset for ${targetForReset}`;
        break;
      }

      case "set_display": {
        if (!args.display_slot)
          return {
            success: false,
            message: "display_slot required for set_display",
          };
        await scoreboard.setDisplay(
          args.display_slot as DisplaySlotId,
          args.objective_id,
          args.sort_order as ObjectiveSortOrder | undefined
        );
        message = `Display set for ${args.display_slot}`;
        break;
      }

      case "get_all_scores": {
        const targetForAll = args.player_name || this.world.localPlayer?.name;
        if (!targetForAll)
          return { success: false, message: "No player available" };
        result = await scoreboard.getScores(targetForAll);
        message = `All scores retrieved for ${targetForAll}`;
        break;
      }

      default:
        return {
          success: false,
          message: `Unknown scoreboard action: ${action}`,
        };
    }

    return {
      success: true,
      message: message,
      data: {
        category: "scoreboard",
        action,
        ...(result !== undefined ? { result } : {}),
        timestamp: Date.now(),
      },
    };
  }

  private async executeScreenOperation(
    action: string,
    args: SystemArgs
  ): Promise<ToolCallResult> {
    if (!this.world) {
      return { success: false, message: "World not available" };
    }
    // Get target player
    let player = this.world.localPlayer;
    if (args.player_name) {
      const players = await this.world.getPlayers();
      const targetPlayer = players.find((p) => p.name === args.player_name);
      if (!targetPlayer) {
        return {
          success: false,
          message: `Player ${args.player_name} not found`,
        };
      }
      player = targetPlayer;
    }

    // Null check for player
    if (!player) {
      return { success: false, message: "No player available" };
    }

    const screen = player.onScreenDisplay;
    let message: string;
    let result: ToolCallData;

    switch (action) {
      case "show_title": {
        if (!args.title)
          return { success: false, message: "title required for show_title" };
        const titleOptions = {
          ...(args.subtitle !== undefined ? { subtitle: args.subtitle } : {}),
          times: {
            fadeIn: args.fade_in || 10,
            stay: args.stay || 70,
            fadeOut: args.fade_out || 20,
          },
        };
        await screen.setTitle(args.title, titleOptions);
        message = `Title displayed to ${player.name}: "${args.title}"`;
        if (args.subtitle) message += ` with subtitle: "${args.subtitle}"`;
        break;
      }

      case "update_subtitle":
        if (!args.subtitle)
          return {
            success: false,
            message: "subtitle required for update_subtitle",
          };
        await screen.updateSubtitle(args.subtitle);
        message = `Subtitle updated for ${player.name}: "${args.subtitle}"`;
        break;

      case "show_action_bar":
        if (!args.message)
          return {
            success: false,
            message: "message required for show_action_bar",
          };
        await screen.setActionBar(args.message);
        message = `Action bar shown to ${player.name}: "${args.message}"`;
        break;

      case "set_title_duration": {
        if (
          args.fade_in === undefined ||
          args.stay === undefined ||
          args.fade_out === undefined
        ) {
          return {
            success: false,
            message:
              "fade_in, stay, and fade_out required for set_title_duration",
          };
        }
        await screen.setTitleDuration({
          fadeIn: args.fade_in,
          stay: args.stay,
          fadeOut: args.fade_out,
        });
        message = `Title duration set for ${player.name}: fadeIn=${args.fade_in}, stay=${args.stay}, fadeOut=${args.fade_out}`;
        break;
      }

      case "clear_title":
        await screen.clearTitle();
        message = `Title cleared for ${player.name}`;
        break;

      case "reset_title":
        await screen.resetTitle();
        message = `Title reset for ${player.name}`;
        break;

      case "check_screen_valid":
        result = screen.isValid;
        message = `Screen display validity checked for ${player.name}: ${String(result)}`;
        break;

      default:
        return { success: false, message: `Unknown screen action: ${action}` };
    }

    return {
      success: true,
      message: message,
      data: {
        category: "screen",
        action,
        ...(result !== undefined ? { result } : {}),
        targetPlayer: player.name,
        timestamp: Date.now(),
      },
    };
  }

  /**
   * Executes a system-specific sequence step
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

    // Execute the system-specific step
    // SystemTool requires a category, so convert step.type to category and step.action to action
    const stepCategory =
      typeof step.category === "string" ? step.category : step.type;
    const stepAction =
      typeof step.action === "string" ? step.action : "default_action";
    const systemArgs: SystemArgs = {
      ...step,
      category: stepCategory, // Use category if specified; otherwise treat type as the category
      action: stepAction,
    };
    return await this.execute(systemArgs);
  }
}
