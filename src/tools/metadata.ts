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
export function toolAnnotations(name: string): ToolAnnotations {
  const readOnly = readers.has(name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly,
    idempotentHint: readOnly,
    openWorldHint:
      name === "minecraft_wiki" || name === "agent_goal" || name === "sequence",
  };
}
