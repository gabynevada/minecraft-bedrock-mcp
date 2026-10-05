import { z } from "zod";
import {
  inputContract,
  toolInputMetadata,
  strings,
  managedSelector,
  type Shape,
} from "../schema-helpers.js";
import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { GameMode, AbilityType } from "../../types/minecraft.js";

const inputFields = {
  agent: z.string().describe("Named managed player").optional(),
  agent_id: z.string().describe("Stable managed player ID").optional(),
  action: z
    .enum([
      "get_info",
      "get_location",
      "teleport",
      "face",
      "get_inventory",
      "send_message",
      "give_item",
      "set_gamemode",
      "add_levels",
      "get_abilities",
      "set_ability",
      "get_tags",
      "check_tag",
      "get_ping",
      "list_all_players",
      "sequence",
    ])
    .describe(
      "Player operation to perform: get_info (returns player details), get_location (returns exact coordinates x,y,z including NEGATIVE values like x:-45.7, z:-123.2, plus rotation data), send_message (chat to player), give_item (add to inventory), set_gamemode (survival/creative/adventure/spectator), add_levels (XP), get/set_ability (mayfly/mute/worldbuilder), get/check_tag, get_ping, list_all_players. Use get_location before building to know exact position."
    ),
  player_name: z
    .string()
    .describe("Target player name (optional, defaults to local player)")
    .optional(),
  message: z.string().describe("Message to send to player").optional(),
  item_id: z
    .string()
    .describe("Item ID to give (e.g., minecraft:diamond, minecraft:iron_sword)")
    .optional(),
  amount: z.number().min(1).max(64).describe("Item amount (1-64)").optional(),
  gamemode: z
    .enum(["survival", "creative", "adventure", "spectator"])
    .describe("Game mode to set")
    .optional(),
  levels: z.number().min(1).describe("Experience levels to add").optional(),
  ability: z
    .enum(["mayfly", "mute", "worldbuilder"])
    .describe("Player ability to modify")
    .optional(),
  ability_value: z
    .boolean()
    .describe("Enable or disable the ability")
    .optional(),
  tag: z.string().describe("Tag to check for").optional(),
  x: z.number().describe("X coordinate (for teleport)").optional(),
  y: z.number().describe("Y coordinate (for teleport)").optional(),
  z: z.number().describe("Z coordinate (for teleport)").optional(),
  y_rot: z
    .number()
    .describe(
      "Minecraft yaw rotation for teleport or face: 0=south, -90=east, 90=west, ±180=north"
    )
    .optional(),
  x_rot: z
    .number()
    .describe(
      "Minecraft pitch rotation for teleport or face: -90=look up, 0=level, 90=look down"
    )
    .optional(),
  face_direction: z
    .enum(["north", "south", "east", "west"])
    .describe(
      "Cardinal direction to face (for face action). y_rot/x_rot take precedence if also provided."
    )
    .optional(),
  can_destroy: z
    .array(z.unknown())
    .describe("Blocks this item can destroy (optional)")
    .optional(),
  can_place_on: z
    .array(z.unknown())
    .describe("Blocks this item can be placed on (optional)")
    .optional(),
  keep_on_death: z
    .boolean()
    .describe("Keep item on death (optional)")
    .optional(),
  steps: z
    .array(
      z
        .object({
          type: z
            .string()
            .describe(
              "Player action: get_info, get_location, send_message, give_item, set_gamemode, add_levels, get_abilities, set_ability, get_tags, check_tag, get_ping"
            ),
          wait_time: z
            .number()
            .min(0)
            .max(60)
            .describe("Seconds to wait after this step (0-60)")
            .optional(),
          on_error: z
            .enum(["continue", "stop", "retry"])
            .describe(
              "Error handling: continue (ignore), stop (halt), retry (try again)"
            )
            .optional(),
        })
        .passthrough()
        .describe("Individual sequence step")
    )
    .describe(
      'Array of player sequence steps. Each step needs "type" (action) and params. Optional: "wait_time" (seconds), "on_error" (continue/stop/retry). Example: [{type:"send_message",message:"Hello!"},{type:"set_gamemode",gamemode:"creative",wait_time:1}]'
    )
    .optional(),
};

function createInputSchema() {
  const { branch, actions } = inputContract("player", inputFields);
  const selector = ["player_name", "agent", "agent_id"];
  const call = (
    action: string,
    allowed: string[] = [],
    needed: string[] = [],
    extra: Shape = {}
  ) => branch(action, [...selector, ...allowed], needed, "action", extra);
  return actions(
    [
      ...[
        "get_info",
        "get_location",
        "get_inventory",
        "get_abilities",
        "get_tags",
        "get_ping",
        "list_all_players",
      ].map((a) => call(a)),
      call("teleport", ["y_rot", "x_rot"], ["x", "y", "z"]),
      call("face", ["x_rot", "face_direction"], ["y_rot"]),
      call("face", ["x_rot", "y_rot"], ["face_direction"]),
      call("send_message", [], ["message"]),
      call("give_item", ["amount", "keep_on_death"], ["item_id"], {
        can_destroy: strings.optional(),
        can_place_on: strings.optional(),
      }),
      // Omitting gamemode intentionally resets it to the world's default.
      call("set_gamemode", ["gamemode"]),
      call("add_levels", [], ["levels"]),
      call("set_ability", [], ["ability", "ability_value"]),
      call("check_tag", [], ["tag"]),
    ],
    selector,
    managedSelector()
  );
}

/**
 * Player operation tool
 * Specialized in player management, permissions, and information retrieval
 */
export class PlayerTool extends BaseTool {
  private selfResolver?: (selector?: {
    agent?: string;
    agent_id?: string;
  }) => Promise<string>;
  setSelfResolver(
    resolve: (selector?: {
      agent?: string;
      agent_id?: string;
    }) => Promise<string>
  ): void {
    this.selfResolver = resolve;
  }
  readonly name = "player";
  readonly description =
    "PLAYER management: info/location/movement/inventory/abilities/gamemode. Actions: get_info/location (player details), teleport (move to x,y,z), face (change look direction), get_inventory (list held items), send_message, give_item, set_gamemode, add_levels, get/set_ability, get/check_tag, get_ping, list_all_players. Supports sequences.";

  override readonly nativeInputSchema = createInputSchema();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Executes a player operation
   *
   * @param args - Player operation parameters
   * @param args.action - Action to perform (get_info, send_message, give_item, etc.)
   * @param args.player_name - Target player name (defaults to the connected player if omitted)
   * @param args.message - Message to send (for send_message)
   * @param args.item_id - Item ID (for give_item)
   * @param args.amount - Quantity (for give_item, default: 1)
   * @param args.gamemode - Game mode (creative, survival, adventure, spectator)
   * @param args.levels - Number of levels to add (for add_levels)
   * @param args.ability - Ability type (fly, mayfly, instabuild, etc.)
   * @param args.ability_value - Enable/disable the ability
   * @param args.tag - Player tag
   * @returns Tool execution result
   */
  async execute(args: {
    action: string;
    target?: "self";
    agent?: string;
    agent_id?: string;
    player_name?: string;
    message?: string;
    item_id?: string;
    amount?: number;
    gamemode?: string;
    levels?: number;
    ability?: string;
    ability_value?: boolean;
    tag?: string;
    x?: number;
    y?: number;
    z?: number;
    y_rot?: number;
    x_rot?: number;
    face_direction?: string;
    can_destroy?: string[];
    can_place_on?: string[];
    keep_on_death?: boolean;
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    if (args.target !== undefined)
      return {
        success: false,
        message: "TARGET_REMOVED: use agent or agent_id",
      };
    if (args.agent !== undefined || args.agent_id !== undefined) {
      if (
        (args.agent !== undefined && args.agent_id !== undefined) ||
        args.player_name !== undefined
      )
        return {
          success: false,
          message:
            "Managed agent selector conflicts with an explicit player/camera",
        };
      if (!this.selfResolver)
        return { success: false, message: "SESSION_REQUIRED" };
      try {
        args = {
          ...args,
          player_name: await this.selfResolver({
            ...(args.agent ? { agent: args.agent } : {}),
            ...(args.agent_id ? { agent_id: args.agent_id } : {}),
          }),
        };
      } catch (e) {
        return { success: false, message: String(e) };
      }
    }
    if (!this.world) {
      return {
        success: false,
        message: "World not available for player operations.",
      };
    }

    try {
      const { action } = args;
      let result: ToolCallData;
      let message: string;

      // list_all_players is world-scoped, not player-scoped: handle it before
      // the player guard so it works even with no "local" player resolved.
      if (action === "list_all_players") {
        const allPlayers = await this.world.getPlayers();
        return {
          success: true,
          message: `Found ${allPlayers.length} players online`,
          data: {
            action,
            result: allPlayers.map((p) => ({
              name: p.name,
              isLocalPlayer: p.isLocalPlayer,
              isValid: p.isValid,
              isLoaded: p.isLoaded,
            })),
            timestamp: Date.now(),
          },
        };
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

      switch (action) {
        case "get_info":
          result = {
            name: player.name,
            rawName: player.rawName,
            uniqueId: player.uniqueId,
            uuid: player.uuid,
            deviceId: player.deviceId,
            xuid: player.xuid,
            isValid: player.isValid,
            isLoaded: player.isLoaded,
            isLocalPlayer: player.isLocalPlayer,
          };
          message = `Player info retrieved for ${player.name}`;
          break;

        case "get_location": {
          // The pack reports the entity location, which for a player is
          // the feet (the scripting API has a separate getHeadLocation).
          const feet = await player.getLocation();
          const queryResult = await player.query();
          // Convert Minecraft yaw to the compass coordinate system
          const compassBearing = this.minecraftYawToCompass(queryResult.yRot);
          result = {
            x: feet.x,
            y: Math.floor(feet.y), // Y of the block the feet occupy
            z: feet.z,
            rotation: {
              minecraft_yaw: queryResult.yRot, // Minecraft coordinate system: 0°=South, -90°=East, +90°=West, ±180°=North
              compass_bearing: compassBearing, // Compass coordinate system: 0°=North, 90°=East, 180°=South, 270°=West
            },
          };
          message = `Location and rotation retrieved for ${player.name} (y = feet block)`;
          break;
        }

        case "teleport": {
          if (
            args.x === undefined ||
            args.y === undefined ||
            args.z === undefined
          ) {
            return { success: false, message: "x, y, z required for teleport" };
          }
          const p = player as unknown as {
            teleport?: (...a: unknown[]) => Promise<void>;
          };
          if (typeof p.teleport === "function") {
            await p.teleport(args.x, args.y, args.z, args.y_rot, args.x_rot);
          } else {
            const rot =
              args.y_rot !== undefined
                ? ` ${args.y_rot} ${args.x_rot ?? 0}`
                : "";
            await this.executeCommand(
              `tp ${player.name} ${args.x} ${args.y} ${args.z}${rot}`
            );
          }
          result = { x: args.x, y: args.y, z: args.z };
          message = `Teleported ${player.name} to ${args.x}, ${args.y}, ${args.z}`;
          break;
        }

        case "face": {
          let yRot: number;
          const xRot = args.x_rot ?? 0;
          if (args.y_rot !== undefined) {
            yRot = args.y_rot;
          } else if (args.face_direction) {
            yRot = this.cardinalToYaw(args.face_direction);
          } else {
            return {
              success: false,
              message: "face_direction or y_rot required for face",
            };
          }
          const pr = player as unknown as {
            setRotation?: (y: number, x: number) => Promise<void>;
          };
          if (typeof pr.setRotation === "function") {
            await pr.setRotation(yRot, xRot);
          } else {
            await this.executeCommand(
              `tp ${player.name} ~ ~ ~ ${yRot} ${xRot}`
            );
          }
          result = { y_rot: yRot, x_rot: xRot };
          message = `${player.name} now facing yRot=${yRot}, xRot=${xRot}`;
          break;
        }

        case "get_inventory": {
          const pi = player as unknown as {
            getInventory?: (selector?: {
              agent?: string;
              agent_id?: string;
            }) => Promise<unknown>;
          };
          if (typeof pi.getInventory === "function") {
            result = await pi.getInventory();
          } else {
            result = [];
          }
          message = `Inventory retrieved for ${player.name}`;
          break;
        }

        case "send_message":
          if (!args.message)
            return {
              success: false,
              message: "Message required for send_message",
            };
          return await this.executeCommand(
            `tell ${JSON.stringify(player.name)} ${args.message}`
          );

        case "give_item": {
          if (!args.item_id)
            return {
              success: false,
              message: "item_id required for give_item",
            };
          const giveOptions = {
            data: 0,
            ...(args.can_destroy !== undefined
              ? { canDestroy: args.can_destroy }
              : {}),
            ...(args.can_place_on !== undefined
              ? { canPlaceOn: args.can_place_on }
              : {}),
            keepOnDeath: args.keep_on_death || false,
          };
          const giveAmount = args.amount || 1;
          await player.giveItem(
            this.normalizeItemId(args.item_id),
            giveAmount,
            giveOptions
          );
          message = `Gave ${giveAmount} ${args.item_id} to ${player.name}`;
          break;
        }

        case "set_gamemode":
          if (args.gamemode) {
            const gameMode = this.normalizeGameMode(args.gamemode);
            await player.setGameMode(gameMode);
            message = `Game mode set to ${args.gamemode} for ${player.name}`;
          } else {
            await player.setGameMode();
            message = `Game mode reset to default for ${player.name}`;
          }
          break;

        case "add_levels":
          if (!args.levels)
            return {
              success: false,
              message: "levels required for add_levels",
            };
          await player.addLevel(args.levels);
          message = `Added ${args.levels} levels to ${player.name}`;
          break;

        case "get_abilities":
          result = await player.getAbilities();
          message = `Abilities retrieved for ${player.name}`;
          break;

        case "set_ability":
          if (!args.ability || args.ability_value === undefined) {
            return {
              success: false,
              message: "ability and ability_value required for set_ability",
            };
          }
          await player.updateAbility(
            args.ability as AbilityType,
            args.ability_value
          );
          message = `Ability ${args.ability} set to ${args.ability_value} for ${player.name}`;
          break;

        case "get_tags":
          result = await player.getTags();
          message = `Tags retrieved for ${player.name}`;
          break;

        case "check_tag":
          if (!args.tag)
            return { success: false, message: "tag required for check_tag" };
          result = await player.hasTag(args.tag);
          message = `Tag ${args.tag} ${result ? "found" : "not found"} for ${player.name}`;
          break;

        case "get_ping": {
          const ping = await player.getPing();
          result = ping;
          message =
            ping === null
              ? `Ping unavailable for ${player.name}: the Bedrock scripting API does not expose it.`
              : `Ping retrieved for ${player.name}: ${ping}ms`;
          break;
        }

        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence action"
            );
          }
          return await this.executeSequence(
            args.steps.map((step) => ({
              ...step,
              ...(args.player_name &&
              step["player_name"] === undefined &&
              step["agent"] === undefined &&
              step["agent_id"] === undefined &&
              !step["target"]
                ? { player_name: args.player_name }
                : {}),
            })) as SequenceStep[]
          );

        default:
          return { success: false, message: `Unknown action: ${action}` };
      }

      return {
        success: true,
        message: message,
        data: {
          action,
          ...(result !== undefined ? { result } : {}),
          targetPlayer: player.name,
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return this.createErrorResponse(
        `Player operation error: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  private cardinalToYaw(direction: string): number {
    switch (direction.toLowerCase()) {
      case "south":
        return 0;
      case "west":
        return 90;
      case "north":
        return 180;
      case "east":
        return -90;
      default:
        return 0;
    }
  }

  private normalizeItemId(itemId: string): string {
    if (!itemId.includes(":")) {
      return `minecraft:${itemId}`;
    }
    return itemId.toLowerCase();
  }

  private normalizeGameMode(gameMode: string): GameMode {
    switch (gameMode.toLowerCase()) {
      case "survival":
        return GameMode.Survival;
      case "creative":
        return GameMode.Creative;
      case "adventure":
        return GameMode.Adventure;
      case "spectator":
        return GameMode.Spectator;
      default:
        return GameMode.Survival;
    }
  }

  /**
   * Converts Minecraft yaw degrees to the compass coordinate system (north-based, clockwise)
   * Minecraft: 0°=South, -90°=East, +90°=West, ±180°=North
   * Compass: 0°=North, 90°=East, 180°=South, 270°=West
   */
  private minecraftYawToCompass(minecraftYaw: number): number {
    // Convert Minecraft yaw to compass bearing
    // Minecraft: 0°=South, -90°=East, +90°=West, ±180°=North
    // Compass: 0°=North, 90°=East, 180°=South, 270°=West
    const compass = (((minecraftYaw + 180) % 360) + 360) % 360;

    return Math.round(compass * 100) / 100; // Up to 2 decimal places
  }

  /**
   * Executes a player-specific sequence step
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

    // Execute the player-specific step. The step carries the action as its
    // `type` plus optional, loosely-typed parameters; narrow each one to the
    // shape `execute` expects.
    const playerArgs: Parameters<PlayerTool["execute"]>[0] = {
      action: step.type,
      ...(typeof step["agent"] === "string" ? { agent: step["agent"] } : {}),
      ...(typeof step["agent_id"] === "string"
        ? { agent_id: step["agent_id"] }
        : {}),
      ...(step["target"] === "self" ? { target: "self" as const } : {}),
      ...(typeof step.player_name === "string"
        ? { player_name: step.player_name }
        : {}),
      ...(typeof step.message === "string" ? { message: step.message } : {}),
      ...(typeof step.item_id === "string" ? { item_id: step.item_id } : {}),
      ...(typeof step.amount === "number" ? { amount: step.amount } : {}),
      ...(typeof step.gamemode === "string" ? { gamemode: step.gamemode } : {}),
      ...(typeof step.levels === "number" ? { levels: step.levels } : {}),
      ...(typeof step.ability === "string" ? { ability: step.ability } : {}),
      ...(typeof step.ability_value === "boolean"
        ? { ability_value: step.ability_value }
        : {}),
      ...(typeof step.tag === "string" ? { tag: step.tag } : {}),
      ...(Array.isArray(step.can_destroy)
        ? { can_destroy: step.can_destroy as string[] }
        : {}),
      ...(Array.isArray(step.can_place_on)
        ? { can_place_on: step.can_place_on as string[] }
        : {}),
      ...(typeof step.keep_on_death === "boolean"
        ? { keep_on_death: step.keep_on_death }
        : {}),
      ...(typeof step.x === "number" ? { x: step.x } : {}),
      ...(typeof step.y === "number" ? { y: step.y } : {}),
      ...(typeof step.z === "number" ? { z: step.z } : {}),
      ...(typeof step.y_rot === "number" ? { y_rot: step.y_rot } : {}),
      ...(typeof step.x_rot === "number" ? { x_rot: step.x_rot } : {}),
      ...(typeof step.face_direction === "string"
        ? { face_direction: step.face_direction }
        : {}),
      ...(Array.isArray(step.steps)
        ? { steps: step.steps as SequenceStep[] }
        : {}),
    };
    return await this.execute(playerArgs);
  }
}
