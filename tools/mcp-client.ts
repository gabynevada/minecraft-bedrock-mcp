/** bun tools/mcp-client.ts [tool '{"argument":"value"}'] */
import { MinecraftClient } from "../src/client/minecraft-client.js";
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
  const tool = process.argv[2];
  console.log(
    JSON.stringify(
      tool
        ? await client.sdk.callTool({
            name: tool,
            arguments: JSON.parse(process.argv[3] ?? "{}") as Record<
              string,
              unknown
            >,
          })
        : await client.sdk.listTools(),
      null,
      2
    )
  );
} finally {
  await client.close();
}
