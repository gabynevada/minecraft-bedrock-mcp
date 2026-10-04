import { describe, expect, test } from "bun:test";
import {
  ToolResults,
  RESULT_LIMITS,
  toolResultSchema,
} from "../src/resources/tool-results.js";
import { toolAnnotations } from "../src/tools/metadata.js";

function text(
  result: ReturnType<ToolResults["read"]>
): Record<string, unknown> {
  if (!("text" in result)) throw new Error("Expected text resource");
  return JSON.parse(result.text) as Record<string, unknown>;
}
function location(uri: string): [string, string] {
  const parts = new URL(uri).pathname.split("/");
  return [parts[1]!, parts[2]!];
}

describe("bounded tool result delivery", () => {
  test("structured results match output schema and exact JSON text", () => {
    const result = new ToolResults().format("admin", {
      success: true,
      data: { block: "minecraft:stone" },
    });
    expect(toolResultSchema.safeParse(result.structuredContent).success).toBe(
      true
    );
    expect(JSON.parse((result.content![0] as { text: string }).text)).toEqual(
      result.structuredContent
    );
    expect(result.isError).toBe(false);
  });

  test("large results are bounded on wire and exact data can be reconstructed", () => {
    const store = new ToolResults();
    const original = {
      success: true,
      message: "Exact states",
      data: { value: '🧱"\\'.repeat(18000) },
    };
    const response = store.format("admin", original);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(
      RESULT_LIMITS.inlineJsonBytes
    );
    const body = toolResultSchema.parse(response.structuredContent);
    expect(body.data).toBeUndefined();
    expect(body.delivery?.data).toBe("resource");
    const [id, part] = location(body.delivery!.uri!);
    const index = text(store.read("admin", id, part));
    let uri = index["first"] as string | null;
    let combined = "";
    while (uri) {
      const [pageId, pagePart] = location(uri);
      const raw = store.read("admin", pageId, pagePart);
      expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(
        RESULT_LIMITS.inlineJsonBytes
      );
      const page = text(raw);
      combined += page["chunk"] as string;
      uri = page["next"] as string | null;
    }
    expect(JSON.parse(combined)).toEqual(original);
  });

  test("result handles cannot cross principals or survive expiration", () => {
    let now = 0;
    const store = new ToolResults(() => now);
    const response = store.format("team-a", {
      success: false,
      outcome: "partial",
      data: "x".repeat(40000),
    });
    const body = toolResultSchema.parse(response.structuredContent);
    const [id, part] = location(body.delivery!.uri!);
    expect(() => store.read("team-b", id, part)).toThrow("unavailable");
    expect(text(store.read("team-a", id, part))).toHaveProperty("first");
    now = RESULT_LIMITS.ttlMs;
    expect(() => store.read("team-a", id, part)).toThrow("unavailable");
    expect(response.isError).toBe(true);
    expect(body.outcome).toBe("partial");
  });

  test("sequence image overflow is explicitly deferred and retrievable", () => {
    const store = new ToolResults();
    const images = Array.from({ length: 7 }, (_, i) => ({
      data: Buffer.from(`image${i}`).toString("base64"),
      mimeType: "image/png" as const,
    }));
    const result = store.format("admin", { success: true, images });
    const body = toolResultSchema.parse(result.structuredContent);
    expect(result.content!.filter((c) => c.type === "image")).toHaveLength(
      RESULT_LIMITS.inlineImages
    );
    expect(body.delivery).toMatchObject({
      imagesTotal: 7,
      imagesReturned: 4,
      data: "inline",
    });
    const [id] = location(body.delivery!.uri!);
    expect(store.read("admin", id, "image-6")).toMatchObject({
      blob: images[6]!.data,
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      images[6]!.data
    );
  });

  test("image delivery metadata stays within the JSON envelope budget", () => {
    const store = new ToolResults();
    const result = store.format("admin", {
      success: true,
      data: "x".repeat(RESULT_LIMITS.inlineJsonBytes - 100),
      images: Array.from({ length: 5 }, () => ({
        data: "aA==",
        mimeType: "image/png" as const,
      })),
    });
    expect(
      Buffer.byteLength(JSON.stringify(result.structuredContent))
    ).toBeLessThanOrEqual(RESULT_LIMITS.inlineJsonBytes);
    expect(
      toolResultSchema.parse(result.structuredContent).delivery?.data
    ).toBe("resource");
  });

  test("bounded eviction and explicit unavailable delivery do not change mutation outcome", () => {
    const store = new ToolResults();
    const first = toolResultSchema.parse(
      store.format("admin", { success: true, data: "x".repeat(40000) })
        .structuredContent
    );
    for (let n = 0; n < RESULT_LIMITS.entries; n++)
      store.format("admin", { success: true, data: "x".repeat(40000) });
    const [id, part] = location(first.delivery!.uri!);
    expect(() => store.read("admin", id, part)).toThrow("unavailable");
    const huge = toolResultSchema.parse(
      store.format("admin", {
        success: true,
        outcome: "completed",
        data: "x".repeat(RESULT_LIMITS.retainedBytes + 1),
      }).structuredContent
    );
    expect(huge).toMatchObject({
      success: true,
      outcome: "completed",
      delivery: { data: "unavailable" },
    });
    expect(huge.delivery?.reason).toContain("Do not replay");
  });

  test("mixed mutation tools have conservative annotations", () => {
    for (const tool of [
      "agent",
      "jobs",
      "player",
      "blocks",
      "world",
      "sequence",
      "persistent_data",
    ]) {
      expect(toolAnnotations(tool)).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
    }
    expect(toolAnnotations("block_query").readOnlyHint).toBe(true);
    expect(toolAnnotations("minecraft_wiki").openWorldHint).toBe(true);
  });
});
