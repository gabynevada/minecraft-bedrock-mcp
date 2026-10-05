import assert from "node:assert/strict";
import { McpTestClient } from "../helpers/mcp-client.js";
const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
async function read(uri: string) {
  const response = await client.readResource(uri);
  assert(!response.error, JSON.stringify(response));
  const contents = response.result!["contents"] as Array<{ text: string }>;
  return JSON.parse(contents[0]!.text) as Record<string, unknown>;
}
const key = `contract_${Date.now()}`;
try {
  await client.connect();
  const stair = await read("minecraft://blocks/minecraft:oak_stairs");
  assert.equal(stair["source"], "runtime_registry");
  const states = stair["states"] as Record<
    string,
    { default: unknown; values: unknown[] }
  >;
  assert(states["weirdo_direction"]!.values.includes(3));
  assert(states["upside_down_bit"]!.values.includes(false));
  const catalog = await read("minecraft://block-catalog/stairs/0");
  assert((catalog["blocks"] as string[]).includes("minecraft:oak_stairs"));
  assert((catalog["blocks"] as string[]).length <= 64);
  const command = await client.callTool("execute_command", {
    command: "testforblock 0 -64 0 bedrock",
  });
  assert(!command.isError, command.text);
  const operation = command.raw.result!["structuredContent"] as {
    data: { id: string };
  };
  const receipt = await read(`minecraft://operations/${operation.data.id}`);
  assert.equal(receipt["outcome"], "completed");
  assert.equal((receipt["result"] as { statusCode: number }).statusCode, 0);
  for (const value of [42, true, { stage: 3, done: false }]) {
    const set = await client.callTool("persistent_data", {
      op: "set",
      scope: "world",
      key,
      value,
    });
    assert(!set.isError, set.text);
    const get = await client.callTool("persistent_data", {
      op: "get",
      scope: "world",
      key,
    });
    assert(!get.isError, get.text);
    const body = get.raw.result!["structuredContent"] as {
      data: { value: unknown };
    };
    assert.deepEqual(body.data.value, value);
  }
  console.log(
    "PASS runtime block/state catalog, operation receipts and typed persistent values"
  );
} finally {
  await client
    .callTool("persistent_data", { op: "delete", scope: "world", key })
    .catch(() => {});
  await client.close();
}
