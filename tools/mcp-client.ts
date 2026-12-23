/** bun tools/mcp-client.ts [tool '{"argument":"value"}'] */
import { runCall } from "../src/client/call.js";

await runCall(process.argv[2], process.argv[3]);
