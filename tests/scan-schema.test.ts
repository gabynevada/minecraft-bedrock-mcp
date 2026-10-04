import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { scanSchema } from "../src/scan/schema.js";
import { nativeObjectSchema } from "../src/tools/base/tool.js";
import { startHarness, type Harness } from "./helpers/harness.js";

const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 66, z: 2 } };
const malformed = [
  { action: "structure", x: 0, y: 64, z: 0 },
  { action: "probe", bounds },
  { action: "survey" },
  { action: "survey", target: { x: 0 } },
  {
    action: "survey",
    target: { x: 0, z: 0 },
    bounds: { min: { x: 0, z: 0 }, max: { x: 1, z: 1 } },
  },
  {
    action: "survey",
    bounds: { min: { x: 0, z: 0 }, max: { x: 1, z: 1 } },
    radius: 4,
  },
  { action: "survey", target: { player_name: "A", x: 0, z: 0 } },
  { action: "inspect", bounds, snapshot_id: "id" },
  { action: "inspect", bounds, candidate_id: "id" },
  { action: "inspect", bounds, render: { views: ["bogus"] } },
  { action: "inspect", bounds, coarse: 2 },
  { action: "inspect", bounds, dimension: "minecraft:nether" },
  { action: "validate_site", bounds, snapshot_id: "id" },
  { action: "validate_site", bounds, clearance: 0.5 },
  {
    action: "inspect",
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 1.5, y: 66, z: 1 } },
  },
];
describe("strict scan schema", () => {
  test.each(malformed)("rejects invalid/mixed action arguments %#", (args) => {
    expect(scanSchema.safeParse(args).success).toBe(false);
  });
  test("discovery retains strict native branches and nested coordinate requirements", () => {
    const schema = nativeObjectSchema(scanSchema)["~standard"].jsonSchema.input(
      { target: "draft-2020-12" }
    );
    expect(schema.type).toBe("object");
    const branches = schema.anyOf as Array<Record<string, unknown>>;
    expect(branches).toHaveLength(5);
    expect(branches.every((b) => b.additionalProperties === false)).toBe(true);
    expect(JSON.stringify(schema)).toContain('"candidate_id"');
    expect(JSON.stringify(schema)).toContain('"integer"');
  });
});

describe("scan native MCP schema", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h?.stop();
  });
  test("tools/list exposes union and real MCP calls retain bounds", async () => {
    const definition = (await h.client.listToolDefinitions()).find(
      (t) => t.name === "scan"
    )!;
    expect(definition.inputSchema.type).toBe("object");
    expect(definition.inputSchema.anyOf).toBeArray();
    const result = await h.client.callTool("scan", {
      action: "inspect",
      bounds,
      render: { format: "text" },
    });
    expect(result.isError).toBe(false);
    expect(result.raw.result?.structuredContent).toMatchObject({
      success: true,
      data: { bounds },
    });
  });
  test("wire validation rejects legacy and unknown action fields", async () => {
    for (const args of [malformed[0]!, malformed[3]!, malformed[10]!])
      expect((await h.client.callTool("scan", args)).isError).toBe(true);
  });
  test("survey and fresh site validation survive MCP structured/text transport", async () => {
    await h.client.callTool("execute_command", {
      command: "fill 40 63 40 46 63 46 grass_block",
    });
    const survey = await h.client.callTool("scan", {
      action: "survey",
      bounds: { min: { x: 40, z: 40 }, max: { x: 46, z: 46 } },
      footprint: { width: 3, depth: 3, height: 4 },
      render: { format: "text" },
    });
    expect(survey.isError).toBe(false);
    expect(survey.text).toContain("unvalidated");
    const content = survey.raw.result?.structuredContent as {
      data: { sites: Array<{ bounds: typeof bounds }> };
    };
    expect(content.data.sites.length).toBeGreaterThan(0);
    const site = content.data.sites[0]!.bounds;
    const clear = await h.client.callTool("scan", {
      action: "validate_site",
      bounds: site,
    });
    expect(clear.isError).toBe(false);
    expect(clear.raw.result?.structuredContent).toMatchObject({
      data: { status: "clear", coverage: { complete: true } },
    });
    await h.client.callTool("execute_command", {
      command: `setblock ${site.min.x} ${site.min.y} ${site.min.z} stone`,
    });
    const blocked = await h.client.callTool("scan", {
      action: "validate_site",
      bounds: site,
    });
    expect(blocked.isError).toBe(false);
    expect(blocked.text).toContain("Site status: blocked");
  });
  test("sequence preserves native arguments and rejects malformed scan before writes", async () => {
    const valid = await h.client.callTool("sequence", {
      steps: [
        { tool: "scan", type: "inspect", bounds, render: { format: "text" } },
      ],
    });
    expect(valid.isError).toBe(false);
    expect(valid.text).toContain("Coverage:");
    const invalid = await h.client.callTool("sequence", {
      steps: [
        {
          tool: "execute_command",
          type: "execute",
          command: "setblock 100 64 100 diamond_block",
        },
        { tool: "scan", type: "inspect", bounds, coarse: 2 },
      ],
    });
    expect(invalid.isError).toBe(true);
    expect(h.world.getBlockDirect(100, 64, 100).block).not.toBe(
      "minecraft:diamond_block"
    );
  });
});
