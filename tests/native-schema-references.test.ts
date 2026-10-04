import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { nativeObjectSchema } from "../src/tools/base/tool.js";
import { PlayerTool } from "../src/tools/core/player.js";
import { CameraTool } from "../src/tools/core/camera.js";
import { EntitiesTool } from "../src/tools/core/entities.js";
import { SystemTool } from "../src/tools/core/system.js";
import { compileToolInputSchema } from "../src/utils/tool-schema-cache.js";

const target = "draft-2020-12" as const;
describe("referenced native schema discovery", () => {
  const point = z
    .strictObject({ x: z.number(), y: z.number(), z: z.number() })
    .describe("Exact location");
  const original = z
    .union([
      z.strictObject({ action: z.literal("set"), from: point, to: point }),
      z.strictObject({ action: z.literal("read"), position: point }),
    ])
    .describe("Example action contract");
  const wrapped = nativeObjectSchema(original)["~standard"];
  for (const direction of ["input", "output"] as const) {
    test(`${direction} preserves object root, metadata, strictness and local refs`, async () => {
      const schema = wrapped.jsonSchema[direction]({ target });
      const expanded = wrapped.jsonSchema[direction]({
        target,
        libraryOptions: { reused: "inline" },
      });
      expect(schema.type).toBe("object");
      expect(schema.description).toBe("Example action contract");
      expect(schema.$schema).toBe(expanded.$schema);
      expect(schema.$defs).toBeDefined();
      expect(JSON.stringify(schema)).toContain('"$ref":"#/$defs/');
      expect(JSON.stringify(schema).length).toBeLessThan(
        JSON.stringify(expanded).length
      );
      const validate = new AjvJsonSchemaValidator().getValidator(schema);
      const expandedValidate = new AjvJsonSchemaValidator().getValidator(
        expanded
      );
      const values = [
        {
          action: "set",
          from: { x: 0, y: 64, z: 1 },
          to: { x: 2, y: 64, z: 2 },
        },
        { action: "read", position: { x: 0, y: 64, z: 1 } },
        { action: "read", position: { x: 0, y: 64 } },
        { action: "read", position: { x: 0, y: 64, z: 1 }, hidden: true },
        {
          action: "set",
          from: { x: 0, y: 64, z: 1, hidden: true },
          to: { x: 2, y: 64, z: 2 },
        },
      ];
      for (const value of values) {
        const valid = !(await wrapped.validate(value)).issues;
        expect(validate(value).valid).toBe(valid);
        expect(expandedValidate(value).valid).toBe(valid);
      }
    });
  }
  test("caller JSON conversion options are preserved", () => {
    const defaults = nativeObjectSchema(
      z.strictObject({ count: z.number().default(3) })
    )["~standard"].jsonSchema;
    expect(defaults.input({ target }).required).toBeUndefined();
    expect(defaults.output({ target }).required).toEqual(["count"]);
    const converted = wrapped.jsonSchema.input({
      target,
      libraryOptions: {
        reused: "inline",
        override: ({ jsonSchema }: { jsonSchema: Record<string, unknown> }) => {
          jsonSchema["x-conversion-marker"] = true;
        },
      },
    });
    expect(converted["x-conversion-marker"]).toBe(true);
    expect(converted.$defs).toBeUndefined();
  });
  test("largest repeated administrator contracts shrink without changing roots", () => {
    let before = 0,
      after = 0;
    for (const tool of [
      new PlayerTool(),
      new CameraTool(),
      new EntitiesTool(),
      new SystemTool(),
    ]) {
      const standard = compileToolInputSchema(tool)["~standard"];
      const compact = standard.jsonSchema.input({ target });
      const expanded = standard.jsonSchema.input({
        target,
        libraryOptions: { reused: "inline" },
      });
      expect(compact.type).toBe("object");
      expect(JSON.stringify(compact).length).toBeLessThan(
        JSON.stringify(expanded).length
      );
      after += JSON.stringify(compact).length;
      before += JSON.stringify(expanded).length;
    }
    expect(after).toBeLessThan(before * 0.85);
  });
});
