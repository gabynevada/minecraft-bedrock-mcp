import { z } from "zod";
import { describe, expect, test } from "bun:test";
import { scanSchema } from "../src/scan/schema.js";
import type { InputSchema } from "../src/types.js";
import { ToolSchemaCache } from "../src/utils/tool-schema-cache.js";

function actionSchema(actions: string[]): InputSchema {
  return {
    type: "object",
    properties: {
      action: { type: "string", description: "Action", enum: actions },
    },
    required: ["action"],
  };
}

describe("tool schema cache", () => {
  test("reuses a compiled schema while keeping same-name role variants isolated", async () => {
    const cache = new ToolSchemaCache();
    const admin = {
      name: "agent",
      inputSchema: actionSchema(["list", "create", "remove"]),
      nativeInputSchema: z
        .object({ action: z.enum(["list", "create", "remove"]) })
        .strict(),
    };
    const gameplay = {
      name: "agent",
      inputSchema: actionSchema(["list", "create"]),
      nativeInputSchema: z
        .object({ action: z.enum(["list", "create"]) })
        .strict(),
    };
    const adminSchema = cache.get(admin);
    const gameplaySchema = cache.get(gameplay);
    expect(cache.get(admin)).toBe(adminSchema);
    expect(cache.get(gameplay)).toBe(gameplaySchema);
    expect(gameplaySchema).not.toBe(adminSchema);
    expect(
      await adminSchema["~standard"].validate({ action: "remove" })
    ).toEqual({ value: { action: "remove" } });
    expect(
      (await gameplaySchema["~standard"].validate({ action: "remove" })).issues
    ).toBeDefined();
    const discovery = gameplaySchema["~standard"].jsonSchema.input({
      target: "draft-2020-12",
    });
    expect(JSON.stringify(discovery)).not.toContain('"remove"');
  });

  test.each(["agent", "observe", "agent_goal"])(
    "preserves strict unknown-field rejection for %s",
    async (name) => {
      const schema = new ToolSchemaCache().get({
        name,
        inputSchema: actionSchema(["list"]),
        nativeInputSchema: z.object({ action: z.literal("list") }).strict(),
      });
      expect(
        (
          await schema["~standard"].validate({
            action: "list",
            access: { role: "admin" },
          })
        ).issues
      ).toBeDefined();
    }
  );

  test("preserves the tool-owned stripping and passthrough choices", async () => {
    const schema = new ToolSchemaCache().get({
      name: "blocks",
      nativeInputSchema: z.object({
        position: z.object({ x: z.number() }).passthrough(),
      }),
      inputSchema: {
        type: "object",
        properties: {
          position: {
            type: "object",
            description: "Position",
            properties: { x: { type: "number", description: "X" } },
            required: ["x"],
          },
        },
        required: ["position"],
      },
    });
    expect(
      await schema["~standard"].validate({
        position: { x: 1, extra: 2 },
        extra: 3,
      })
    ).toEqual({ value: { position: { x: 1, extra: 2 } } });
    expect(
      (await schema["~standard"].validate({ position: {} })).issues
    ).toBeDefined();
  });

  test("native schemas bypass JSON conversion and retain strict union discovery", async () => {
    const cache = new ToolSchemaCache();
    const tool = {
      name: "scan",
      nativeInputSchema: scanSchema,
      get inputSchema(): InputSchema {
        throw new Error("Native tools must not convert the fallback schema");
      },
    };
    const schema = cache.get(tool);
    expect(cache.get(tool)).toBe(schema);
    const discovery = schema["~standard"].jsonSchema.input({
      target: "draft-2020-12",
    });
    expect(discovery.type).toBe("object");
    const branches = discovery.anyOf as Array<Record<string, unknown>>;
    expect(branches).toHaveLength(5);
    expect(branches.every((b) => b.additionalProperties === false)).toBe(true);
    const bounds = {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 2, y: 66, z: 2 },
    };
    const [valid, invalid] = await Promise.all([
      schema["~standard"].validate({ action: "inspect", bounds }),
      schema["~standard"].validate({ action: "inspect", bounds, coarse: 2 }),
    ]);
    expect(valid.issues).toBeUndefined();
    expect(invalid.issues).toBeDefined();
  });
});
