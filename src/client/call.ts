import { MinecraftClient } from "./minecraft-client.js";

/** List tools, or call one with JSON arguments, and print the result. */
export async function runCall(
  tool: string | undefined,
  args = "{}"
): Promise<void> {
  const url = process.env["MCP_URL"] ?? "http://localhost:8060/mcp";
  const variable =
    new URL(url).pathname === "/mcp/player"
      ? "MCP_PLAYER_TOKEN"
      : "MCP_BRIDGE_TOKEN";
  const token = process.env[variable];
  if (!token) throw new Error(`Set ${variable} in the client environment`);
  const controllerId = process.env["MCP_CONTROLLER_ID"];
  const client = new MinecraftClient({
    url,
    token,
    ...(controllerId ? { controllerId } : {}),
  });
  await client.connect();
  try {
    console.log(
      JSON.stringify(
        tool
          ? await client.sdk.callTool({
              name: tool,
              arguments: JSON.parse(args) as Record<string, unknown>,
            })
          : await client.sdk.listTools(),
        null,
        2
      )
    );
  } finally {
    await client.close();
  }
}
