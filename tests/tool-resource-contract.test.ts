import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { startHarness, type Harness } from "./helpers/harness.js";
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.stop();
});

test("all exposed tools have result schemas and truthful annotations", async () => {
  const definitions = await h.client.listToolDefinitions();
  expect(definitions).toHaveLength(23);
  const embodied = definitions.find((t) => t.name === "embodied_agent")!;
  expect(embodied).toMatchObject({
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
      readOnlyHint: false,
    },
  });
  const branches = embodied.inputSchema["oneOf"] as Record<string, unknown>[];
  expect(
    branches.every((branch) => branch["additionalProperties"] === false)
  ).toBe(true);
  expect(branches).toContainEqual(
    expect.objectContaining({
      properties: expect.objectContaining({
        action: { type: "string", const: "create" },
        name: expect.any(Object),
        objective: expect.any(Object),
        intent: expect.any(Object),
        players: expect.any(Object),
        permissions: expect.any(Object),
        max_model_calls: expect.any(Object),
      }),
      required: expect.arrayContaining(["action", "name"]),
    })
  );
  for (const definition of definitions) {
    expect(definition).toHaveProperty("outputSchema");
    expect(definition).toHaveProperty("annotations");
  }
});

test("goal policies and runtime metadata remain available without extra tools", async () => {
  const help = await h.client.readResource("minecraft://help/agent-goal");
  expect(help.error).toBeUndefined();
  expect(JSON.stringify(help.result)).toContain("Protect");
  const block = await h.client.readResource(
    "minecraft://blocks/minecraft:stone"
  );
  expect(block.error).toBeUndefined();
  expect(JSON.stringify(block.result)).toContain("minecraft:stone");
  const missing = await h.client.readResource(
    "minecraft://blocks/not_a_fixture"
  );
  expect(missing.error).toBeDefined();
});

test("native operation receipts are available through authenticated MCP resources", async () => {
  const response = await h.client.callTool("execute_command", {
    command: "say receipt fixture",
  });
  const envelope = response.raw.result!["structuredContent"] as {
    data: { id: string };
  };
  const resource = await h.client.readResource(
    `minecraft://operations/${envelope.data.id}`
  );
  expect(resource.error).toBeUndefined();
  expect(JSON.stringify(resource.result)).toContain(
    '\\"outcome\\":\\"completed\\"'
  );
  expect(JSON.stringify(resource.result)).toContain("receipt fixture");
  const missing = await h.client.readResource("minecraft://operations/missing");
  expect(missing.error).toBeDefined();
});

test("oversized MCP result is retrievable as bounded resources and measured", async () => {
  const value = "exact".repeat(12000);
  const stub = spyOn(h.world, "executeTask").mockImplementationOnce((task) => ({
    id: task.id,
    statusCode: 0,
    statusMessage: "",
    data: { block: "minecraft:stone", value },
  }));
  try {
    const response = await h.client.callTool("block_query", {
      op: "get",
      x: 0,
      y: 64,
      z: 0,
    });
    const body = response.raw.result!["structuredContent"] as {
      delivery: { uri: string };
    };
    expect(JSON.stringify(response.raw)).not.toContain(value);
    const resource = await h.client.readResource(body.delivery.uri);
    expect(resource.error).toBeUndefined();
    expect(JSON.stringify(resource.result)).toContain("json-text-pages");
    const metrics = await h.client.readResource(
      "minecraft://diagnostics/tools"
    );
    expect(JSON.stringify(metrics.result)).toContain("block_query.get");
    expect(JSON.stringify(metrics.result)).not.toContain(value);
  } finally {
    stub.mockRestore();
  }
});

test("a block resource without data from the pack is an error, not an empty resource", async () => {
  const query = spyOn(h.world, "executeTask").mockImplementation((task) => ({
    id: task.id,
    statusCode: 0,
    statusMessage: "",
  }));
  try {
    for (const uri of [
      "minecraft://blocks/minecraft:stone",
      "minecraft://block-catalog/_/0",
    ])
      expect((await h.client.readResource(uri)).error).toBeDefined();
  } finally {
    query.mockRestore();
  }
});
