import { expect, test } from "bun:test";
import { ToolResults } from "../src/resources/tool-results.js";
import { readToolData } from "./helpers/mcp-result.js";

test("large goal status/wait telemetry resolves all deferred pages without another tool invocation", async () => {
  const results = new ToolResults();
  const status = {
    state: "running",
    phase: "recover",
    protection: {
      recent_events: Array.from({ length: 64 }, (_, i) => ({
        event_id: String(i),
        details: { description: "native telemetry 🛡️".repeat(80) },
      })),
    },
  };
  const response = results.format("actor", { success: true, data: status });
  expect(
    (response.structuredContent as { delivery: { data: string } }).delivery.data
  ).toBe("resource");
  const reads: string[] = [];
  const value = await readToolData<typeof status>(
    response,
    async (uri) => {
      reads.push(uri);
      const match = /^minecraft:\/\/results\/([^/]+)\/(.+)$/.exec(uri)!;
      return { contents: [results.read("actor", match[1]!, match[2]!)] };
    },
    "agent_goal"
  );
  expect(value).toEqual(status);
  expect(value.state).toBe("running");
  expect(reads.length).toBeGreaterThan(2);
  expect(reads.length).toBeLessThanOrEqual(8);
});
test("inline data does not read resources", async () => {
  const result = await readToolData(
    { structuredContent: { success: true, data: { phase: "watch" } } },
    async () => {
      throw new Error("unnecessary read");
    },
    "agent_goal"
  );
  expect(result).toEqual({ phase: "watch" });
});
test("unavailable or missing data fails explicitly instead of returning undefined", async () => {
  for (const envelope of [
    { success: true },
    {
      success: true,
      delivery: {
        data: "unavailable",
        imagesReturned: 0,
        imagesTotal: 0,
        reason: "too large",
      },
    },
  ])
    await expect(
      readToolData(
        { structuredContent: envelope },
        async () => {
          throw new Error("unexpected read");
        },
        "agent_goal"
      )
    ).rejects.toThrow();
});
test("incomplete deferred pages are rejected rather than inventing status", async () => {
  const prefix = "minecraft://results/test/";
  await expect(
    readToolData(
      {
        structuredContent: {
          success: true,
          delivery: {
            data: "resource",
            uri: prefix + "index",
            imagesReturned: 0,
            imagesTotal: 0,
          },
        },
      },
      async (uri) => ({
        contents: [
          {
            uri,
            text: JSON.stringify(
              uri.endsWith("index")
                ? {
                    format: "json-text-pages",
                    characters: 100,
                    first: prefix + "data-0",
                  }
                : { offset: 0, chunk: "{}", next: null }
            ),
          },
        ],
      }),
      "agent_goal"
    )
  ).rejects.toThrow("truncated");
});
