import { McpCharacterTransport } from "./mcp.js";
import { JevDecisionProvider } from "./jev.js";
import { ReactiveController } from "./controller.js";
import { goalSchema } from "./policy.js";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error(
    'Usage: bun run controller <character-name> \'{"type":"follow","entity_id":"..."}\''
  );
  process.exit(2);
}
const name = args[0]!;
const goal = goalSchema.parse(JSON.parse(args[1]!));
const url =
  process.env["MCP_CONTROLLER_URL"] ?? "http://localhost:8060/mcp/agent";
if (new URL(url).pathname !== "/mcp/agent")
  throw new Error("RESTRICTED_ENDPOINT_REQUIRED");
const client = new McpCharacterTransport({
  url,
  token: process.env["MCP_AGENT_TOKEN"] ?? "",
  agent: name,
});
const provider = new JevDecisionProvider({
  apiKey: process.env["TYPESAFE_API_KEY"] ?? "",
});
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());
await client.connect();
try {
  const controller = new ReactiveController(client, provider);
  const result = await controller.run(goal, { signal: abort.signal });
  console.log(JSON.stringify(result));
  if (result.state !== "completed") process.exitCode = 1;
} finally {
  await client.close();
}
