import { runSequence } from "../src/utils/sequence-runner.js";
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

  test("ordinary exact JSON uses fewer resource calls with bounded larger pages", () => {
    const store = new ToolResults();
    const original = { success: true, data: "x".repeat(64000) };
    const response = store.format("admin", original);
    const body = toolResultSchema.parse(response.structuredContent);
    const [id] = location(body.delivery!.uri!);
    const index = text(store.read("admin", id, "index"));
    expect(index["pageCharacters"]).toBe(16384);
    expect(index["pageBytes"]).toBe(32768);
    let uri = index["first"] as string | null;
    let combined = "";
    let reads = 0;
    while (uri) {
      const [, part] = location(uri);
      const raw = store.read("admin", id, part);
      expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThanOrEqual(
        RESULT_LIMITS.pageBytes
      );
      const page = text(raw);
      combined += page["chunk"] as string;
      uri = page["next"] as string | null;
      reads++;
    }
    expect(reads).toBe(4);
    expect(JSON.parse(combined)).toEqual(original);
  });

  test("UTF-8 and nested JSON escaping stay within the resource byte cap", () => {
    for (const value of [
      "界".repeat(20000),
      "🧱".repeat(20000),
      '\\"\u0000'.repeat(20000),
    ]) {
      const store = new ToolResults();
      const original = { success: true, data: value };
      const body = toolResultSchema.parse(
        store.format("owner", original).structuredContent
      );
      const [id] = location(body.delivery!.uri!);
      let uri: string | null = `minecraft://results/${id}/data-0`;
      let combined = "";
      while (uri) {
        const [, part] = location(uri);
        const raw = store.read("owner", id, part);
        expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThanOrEqual(
          RESULT_LIMITS.pageBytes
        );
        const page = text(raw);
        const chunk = page["chunk"] as string;
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(RESULT_LIMITS.pageCharacters);
        const last = chunk.charCodeAt(chunk.length - 1);
        expect(last < 0xd800 || last > 0xdbff).toBe(true);
        combined += chunk;
        uri = page["next"] as string | null;
      }
      expect(JSON.parse(combined)).toEqual(original);
    }
  });

  test("a noisy principal replaces its own oldest result before other principals", () => {
    const store = new ToolResults();
    const retain = (owner: string) => {
      const response = store.format(owner, {
        success: true,
        data: "x".repeat(40000),
      });
      const body = toolResultSchema.parse(response.structuredContent);
      return location(body.delivery!.uri!);
    };
    const quiet = retain("principal-quiet");
    const noisy = retain("principal-noisy");
    for (let n = 2; n < RESULT_LIMITS.entries + 1; n++)
      retain("principal-noisy");
    expect(text(store.read("principal-quiet", ...quiet))).toHaveProperty(
      "first"
    );
    expect(() => store.read("principal-noisy", ...noisy)).toThrow(
      "unavailable"
    );
    expect(() => store.read("principal-noisy", ...quiet)).toThrow(
      "unavailable"
    );
    // The owner is authenticated principal+role, not a claimed controller ID.
    const newest = retain("principal-quiet");
    expect(() => store.read("principal-quiet", ...quiet)).toThrow(
      "unavailable"
    );
    expect(text(store.read("principal-quiet", ...newest))).toHaveProperty(
      "first"
    );
  });

  test("owner-first byte eviction retains another principal under the global cap", () => {
    const store = new ToolResults();
    const retained = (owner: string, bytes: number) => {
      const response = store.format(owner, {
        success: true,
        data: "x".repeat(bytes),
      });
      return location(
        toolResultSchema.parse(response.structuredContent).delivery!.uri!
      );
    };
    const quiet = retained("quiet", 2 * 1024 * 1024);
    const oldest = retained("noisy", 15 * 1024 * 1024);
    const newest = retained("noisy", 16 * 1024 * 1024);
    expect(text(store.read("quiet", ...quiet))).toHaveProperty("first");
    expect(() => store.read("noisy", ...oldest)).toThrow("unavailable");
    expect(text(store.read("noisy", ...newest))).toHaveProperty("first");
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

test("sequence pages preserve per-step snapshots, Unicode, images and principal scope", async () => {
  const store = new ToolResults();
  const payload = { value: "" };
  const result = await runSequence(
    Array.from({ length: 10 }, () => ({ type: "read" })),
    async (_, i) => {
      payload.value = i + '🧱"\\'.repeat(1800);
      return {
        success: true,
        data: payload,
        images: [
          {
            mimeType: "image/png",
            data: Buffer.from("image" + i).toString("base64"),
          },
        ],
      };
    },
    async () => {}
  );
  const body = toolResultSchema.parse(
    store.format("owner", result).structuredContent
  );
  expect(body.delivery).toMatchObject({
    data: "resource",
    imagesReturned: 4,
    imagesTotal: 10,
  });
  const [id] = location(body.delivery!.uri!);
  expect(() => store.read("another", id, "data-0")).toThrow();
  let next: string | null = "minecraft://results/" + id + "/data-0";
  let exact = "";
  while (next) {
    const page = text(store.read("owner", ...location(next)));
    exact += page["chunk"] as string;
    next = page["next"] as string | null;
  }
  const { images, ...fields } = result;
  expect(JSON.parse(exact)).toEqual(JSON.parse(JSON.stringify(fields)));
  expect(JSON.parse(exact).data.results[0].data.value.startsWith("0")).toBe(
    true
  );
  expect(store.read("owner", id, "image-9")).toMatchObject({
    blob: images![9]!.data,
  });
});

test("overflow preserves a retrievable prefix, skipped detail counts and unknown receipts", async () => {
  const store = new ToolResults();
  const data = "b".repeat(512 * 1024);
  let calls = 0;
  const result = await runSequence(
    Array.from({ length: 65 }, () => ({ type: "write" })),
    async (_, i) => {
      calls++;
      return {
        success: i !== 64,
        ...(i === 64
          ? {
              outcome: "unknown" as const,
              retryable: false,
              message: "minecraft://operations/original",
            }
          : {}),
        images: [{ mimeType: "image/png", data }],
      };
    },
    async () => {}
  );
  expect(calls).toBe(65);
  expect(result.images).toHaveLength(61);
  expect(result).toMatchObject({
    success: false,
    outcome: "unknown",
    retryable: false,
    data: { omittedSteps: 4, omittedImages: 4 },
  });
  expect((result.data as { results: unknown[] }).results[64]).toMatchObject({
    outcome: "unknown",
    detailsOmitted: true,
    message: "minecraft://operations/original",
    imageCount: 0,
  });
  const body = toolResultSchema.parse(
    store.format("owner", result).structuredContent
  );
  expect(body.delivery?.uri).toBeDefined();
  const [id] = location(body.delivery!.uri!);
  expect(store.read("owner", id, "image-60")).toMatchObject({ blob: data });
  expect(() => store.read("owner", id, "image-61")).toThrow();
});
