import { homedir } from "node:os";
import { join } from "node:path";
import { configuredJev } from "../jev.js";
import { EmbodiedAgentController } from "./controller.js";
import { embodiedMemory } from "./memory.js";
import { embodiedPlan } from "./skills.js";
import { PlayerClient } from "./transport.js";

const usage = `Usage: bun run agent:embodied '{"intent":"Explore the area and look for oak."}'`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) throw new Error(usage);
  const plan = embodiedPlan.parse(JSON.parse(args[0]!));
  const url =
    process.env["MCP_PLAYER_URL"] ?? "http://localhost:8060/mcp/player";
  const token = process.env["MCP_PLAYER_TOKEN"] ?? "";
  const client = new PlayerClient(url, token);
  const memory = embodiedMemory(
    process.env["JEV_MEMORY_DIR"] || join(homedir(), ".bedrock-mcp", "players"),
    url,
    token
  );
  const controller = new EmbodiedAgentController(
    client,
    configuredJev(),
    memory
  );
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  await client.connect();
  try {
    const result = await controller.run(plan, stop.signal);
    console.log(JSON.stringify(result));
    if (
      result.state !== "completed" &&
      !(
        result.reason === "CONTROL_LIMIT" &&
        ["survive", "explore", "intent"].includes(plan.objective)
      )
    )
      process.exitCode = 1;
  } finally {
    await client.close();
  }
}
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  console.error(
    message === usage || /^[A-Z_]+$/.test(message)
      ? message
      : "Check the plan, player endpoint and credentials."
  );
  process.exitCode = 1;
});
