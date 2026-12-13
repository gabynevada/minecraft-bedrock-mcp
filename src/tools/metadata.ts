import type { ToolAnnotations } from "@modelcontextprotocol/server";

const readers = new Set([
  "scan",
  "look",
  "observe",
  "block_query",
  "biome",
  "minecraft_wiki",
]);
/** Hints describe the most powerful branch; authorization is enforced separately. */
export function toolAnnotations(name: string, player = false): ToolAnnotations {
  const readOnly = player
    ? ["observe", "inventory", "status"].includes(name)
    : readers.has(name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly,
    idempotentHint: readOnly,
    openWorldHint:
      name === "chat" ||
      name === "minecraft_wiki" ||
      name === "agent_goal" ||
      name === "embodied_agent" ||
      name === "sequence",
  };
}
