/**
 * Entry point of the compiled `bedrock-mcp` executable.
 *
 *   bedrock-mcp [--port=8059] [--mcp-port=8060] [--lang=en]   run the bridge
 *   bedrock-mcp call [tool '{"argument":"value"}']            call a running one
 */
import { runCall } from "./client/call.js";
import { main } from "./server-pack.js";

const [command, tool, args] = process.argv.slice(2);
if (command === "call") await runCall(tool, args);
else if (command === undefined || command.startsWith("--")) main();
else {
  console.error(`Unknown command: ${command}. Use "call" or server flags.`);
  process.exitCode = 2;
}
