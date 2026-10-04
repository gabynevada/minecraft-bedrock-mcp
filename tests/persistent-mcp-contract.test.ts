import { afterAll, beforeAll, expect, test } from "bun:test";
import { startHarness, type Harness } from "./helpers/harness.js";
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.stop();
});
test("MCP persistence accepts advertised JSON values and retains native numbers", async () => {
  for (const value of [42, true, { items: [1, null, false] }, [1, 2]]) {
    const set = await h.client.callTool("persistent_data", {
      op: "set",
      scope: "world",
      key: "contract",
      value,
    });
    expect(set.isError).toBe(false);
    const get = await h.client.callTool("persistent_data", {
      op: "get",
      scope: "world",
      key: "contract",
    });
    expect(get.isError).toBe(false);
    expect(get.raw.result?.["structuredContent"]).toMatchObject({
      success: true,
      data: { value },
    });
  }
});
test("MCP invalid scope requirements fail before sequence writes", async () => {
  const invalid = await h.client.callTool("sequence", {
    steps: [
      {
        tool: "execute_command",
        type: "execute",
        command: "setblock 100 64 100 diamond_block",
      },
      {
        tool: "persistent_data",
        type: "get",
        scope: "player",
        key: "missing-player",
      },
    ],
  });
  expect(invalid.isError).toBe(true);
  expect(h.world.getBlockDirect(100, 64, 100).block).not.toBe(
    "minecraft:diamond_block"
  );
});

test("oversized persistence values fail whole-sequence preflight", async () => {
  const invalid = await h.client.callTool("sequence", {
    steps: [
      {
        tool: "execute_command",
        type: "execute",
        command: "setblock 101 64 100 diamond_block",
      },
      {
        tool: "persistent_data",
        type: "set",
        scope: "world",
        key: "too-large",
        value: { text: "🪨".repeat(8192) },
      },
    ],
  });
  expect(invalid.isError).toBe(true);
  expect(h.world.getBlockDirect(101, 64, 100).block).not.toBe(
    "minecraft:diamond_block"
  );
});
