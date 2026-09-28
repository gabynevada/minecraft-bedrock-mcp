/** bun tools/mcp-client.ts [tool '{"argument":"value"}'] */
import { MinecraftClient } from "../src/client/minecraft-client.js";
const token = process.env["MCP_BRIDGE_TOKEN"];
if (!token) throw new Error("Set MCP_BRIDGE_TOKEN in the client environment");
const controllerId = process.env["MCP_CONTROLLER_ID"];
const client = new MinecraftClient({
  url: process.env["MCP_URL"] ?? "http://localhost:8060/mcp",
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
