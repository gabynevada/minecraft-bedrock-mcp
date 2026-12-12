/** Run on the disposable BDS stack. Exercise history pressure without any
 * world edits. The unsplit final batch exceeds 1 MiB under native byte accounting. */
import assert from "node:assert/strict";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
const admin = new MinecraftClient({
  url: new URL("/mcp", process.env["MCP_URL"] ?? "http://localhost:8060").href,
  token: process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token",
});
const commands = "time query daytime";
const batch = async (count: number, width: number) => {
  const result = await admin.sdk.callTool({
    name: "batch",
    arguments: { commands: Array<string>(count).fill(commands.padEnd(width)) },
  });
  assert(!result.isError, JSON.stringify(result));
  const data = (
    result.structuredContent as {
      data: {
        succeeded: number;
        failed: number;
        job_id: string;
        results?: unknown[];
      };
    }
  ).data;
  assert.equal(data.succeeded, count);
  assert.equal(data.failed, 0);
  assert.equal(data.results?.length, count <= 25 ? count : undefined);
  return data.job_id;
};
await admin.connect();
try {
  const started = performance.now();
  const ids = new Set<string>();
  for (let i = 0; i < 65; i++) ids.add(await batch(1, commands.length));
  assert.equal(ids.size, 65);
  console.log(
    "PASS 65 sequential batches",
    Math.round(performance.now() - started),
    "ms"
  );
  const long = performance.now();
  await batch(512, 704);
  console.log(
    "PASS 512 long commands",
    Math.round(performance.now() - long),
    "ms"
  );
} finally {
  await admin.close();
}
