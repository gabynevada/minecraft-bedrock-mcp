/**
 * Error Hint System
 * Adds context-aware resolution hints to error messages.
 *
 * Encourages the AI to proactively use the appropriate tool.
 */

/**
 * Error pattern and the associated hint definition.
 */
interface ErrorPattern {
  /** Error message pattern (regular expression or string) */
  pattern: RegExp | string;
  /** Hint message to display */
  hint: string;
  /** Recommended tool name (optional) */
  suggestedTool?: string;
  /** Error category */
  category:
    | "block_id"
    | "item_id"
    | "entity"
    | "player"
    | "world"
    | "syntax"
    | "permission"
    | "general";
}

/**
 * Error pattern database
 */
const ERROR_PATTERNS: ErrorPattern[] = [
  // Block ID related
  {
    pattern: /unknown block|invalid block|block (type |id )?not found/i,
    hint: "💡 Use the minecraft_wiki tool to search for valid block IDs and their properties.",
    suggestedTool: "minecraft_wiki",
    category: "block_id",
  },
  {
    pattern: /cannot find block/i,
    hint: '💡 Tip: Search minecraft_wiki tool with "blocks" to see available block types.',
    suggestedTool: "minecraft_wiki",
    category: "block_id",
  },

  // Item ID related
  {
    pattern: /unknown item|invalid item|item (type |id )?not found/i,
    hint: "💡 Use the minecraft_wiki tool to search for valid item IDs. Format: minecraft:item_name",
    suggestedTool: "minecraft_wiki",
    category: "item_id",
  },
  {
    pattern: /invalid typeId/i,
    hint: "💡 Check item/block format. Use minecraft_wiki tool to find correct IDs (e.g., minecraft:diamond)",
    suggestedTool: "minecraft_wiki",
    category: "item_id",
  },

  // Entity related
  {
    pattern: /entity not found|unknown entity|invalid entity/i,
    hint: "💡 Use minecraft_wiki tool to search for entity IDs and spawn information.",
    suggestedTool: "minecraft_wiki",
    category: "entity",
  },

  // Player related
  {
    pattern: /player not found|no player|player.*not connected/i,
    hint: "💡 Use player tool with action=list_all_players to see currently online players.",
    suggestedTool: "player",
    category: "player",
  },
  {
    pattern: /target selector.*failed|no targets matched/i,
    hint: "💡 Check selector syntax. Use @a (all), @p (nearest), @s (self). Verify players are online.",
    category: "player",
  },

  // World / coordinate related
  {
    pattern: /out of (world )?bounds|invalid (coordinates|position)/i,
    hint: "💡 Coordinates must be within world bounds. Use player tool action=get_location to get current position.",
    suggestedTool: "player",
    category: "world",
  },
  {
    pattern: /dimension not found|unknown dimension/i,
    hint: "💡 Valid dimensions: overworld, nether, the_end. Use minecraft_wiki to learn about dimensions.",
    suggestedTool: "minecraft_wiki",
    category: "world",
  },

  // Syntax errors
  {
    pattern: /syntax error|invalid syntax|parse error/i,
    hint: "💡 Check command syntax. Use minecraft_wiki to search for command usage examples.",
    suggestedTool: "minecraft_wiki",
    category: "syntax",
  },
  {
    pattern: /unexpected.*argument|too (many|few) arguments/i,
    hint: "💡 Verify command parameters. Search minecraft_wiki for correct command format.",
    suggestedTool: "minecraft_wiki",
    category: "syntax",
  },

  // Permission errors
  {
    pattern:
      /permission denied|not allowed|insufficient (permissions|privileges)/i,
    hint: "💡 This operation requires operator permissions. Check player gamemode and abilities.",
    category: "permission",
  },

  // Game mode related
  {
    pattern: /cannot.*in (survival|adventure|spectator) mode/i,
    hint: "💡 Use player tool with action=set_gamemode to change game mode (creative, survival, adventure, spectator).",
    suggestedTool: "player",
    category: "permission",
  },
];

/**
 * Adds an appropriate hint to an error message.
 *
 * @param errorMessage - The original error message
 * @returns The error message with a hint appended
 *
 * @example
 * ```typescript
 * const error = "Unknown block: minecraft:daimond_block";
 * const enriched = enrichErrorWithHints(error);
 * // "Unknown block: minecraft:daimond_block
 * //  💡 Use the minecraft_wiki tool to search for valid block IDs..."
 * ```
 */
export function enrichErrorWithHints(errorMessage: string): string {
  if (!errorMessage) return errorMessage;

  // Search for a matching pattern
  for (const pattern of ERROR_PATTERNS) {
    const matches =
      typeof pattern.pattern === "string"
        ? errorMessage.includes(pattern.pattern)
        : pattern.pattern.test(errorMessage);

    if (matches) {
      // Append the hint and return
      return `${errorMessage}\n\n${pattern.hint}`;
    }
  }

  // If no pattern matches, return the original message unchanged
  return errorMessage;
}
