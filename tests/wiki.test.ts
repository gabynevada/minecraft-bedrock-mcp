import { afterEach, expect, spyOn, test } from "bun:test";
import { MinecraftWikiTool } from "../src/tools/core/minecraft-wiki.js";
const tool = new MinecraftWikiTool();
let stub: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
afterEach(() => {
  stub?.mockRestore();
});
function responses(...values: unknown[]): string[] {
  const urls: string[] = [];
  stub = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : input.toString());
        return Response.json(values.shift());
      },
      { preconnect: fetch.preconnect }
    )
  );
  return urls;
}
for (const action of ["get_page", "get_page_summary"]) {
  test(`${action} rejects missing and absent pages`, async () => {
    responses(
      { query: { pages: { "-1": { title: "Missing", missing: "" } } } },
      {}
    );
    expect(
      (await tool.execute({ action, page_title: "Missing" })).success
    ).toBe(false);
    expect(
      (await tool.execute({ action, page_title: "Missing" })).success
    ).toBe(false);
  });
}
test("full page retrieves and retains content beyond introduction and edition snippets", async () => {
  const extract =
    "Introduction\nBedrock Edition\n" + "Full section content.\n".repeat(100);
  const urls = responses({
    query: { pages: { "1": { title: "Stone", extract } } },
  });
  const r = await tool.execute({ action: "get_page", page_title: "Stone" });
  expect(r.success).toBe(true);
  expect(new URL(urls[0]!).searchParams.has("exintro")).toBe(false);
  expect(r.data).toMatchObject({ result: { extract } });
});
test("missing section and missing section body fail", async () => {
  responses(
    { parse: { sections: [] } },
    {
      parse: {
        sections: [{ index: "1", line: "Usage", anchor: "Usage", level: "2" }],
      },
    },
    {}
  );
  expect(
    (
      await tool.execute({
        action: "get_section",
        page_title: "Stone",
        section: "Usage",
      })
    ).success
  ).toBe(false);
  expect(
    (
      await tool.execute({
        action: "get_section",
        page_title: "Stone",
        section: "Usage",
      })
    ).success
  ).toBe(false);
});
test("wiki sequences preserve extracts in their short summaries", async () => {
  responses({
    query: {
      pages: { "1": { title: "Stone", extract: "Actual article content" } },
    },
  });
  const r = await tool.execute({
    action: "sequence",
    steps: [{ type: "get_page", page_title: "Stone" }],
  });
  expect(r.success).toBe(true);
  expect(JSON.stringify(r.data)).toContain("Actual article content");
  expect(JSON.stringify(r.data)).not.toContain("undefined...");
});

test("redirects are followed over https only", async () => {
  const urls: string[] = [];
  const places = [
    "https://www.minecraft.wiki/api.php",
    "http://minecraft.wiki/api.php",
  ];
  stub = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        urls.push(input instanceof Request ? input.url : input.toString());
        return new Response(null, {
          status: 302,
          headers: { Location: places.shift()! },
        });
      },
      { preconnect: fetch.preconnect }
    )
  );
  const r = await tool.execute({ action: "get_page", page_title: "Stone" });
  expect(r.success).toBe(false);
  expect(r.message).toContain("is not safe");
  expect(urls).toHaveLength(2);
  expect(urls.every((url) => url.startsWith("https://"))).toBe(true);
});
