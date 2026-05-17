import { expect, test, describe } from "bun:test";
import { z } from "zod";
import { SchemaToZodConverter } from "../src/utils/schema-converter.js";
import type { InputSchema } from "../src/types.js";

const converter = new SchemaToZodConverter();

/** Wrap the per-property schema map in a Zod object for end-to-end parsing. */
const objOf = (schema: InputSchema) => z.object(converter.convert(schema));

describe("SchemaToZodConverter", () => {
  test("required vs optional properties", () => {
    const schema = objOf({
      type: "object",
      properties: {
        name: { type: "string", description: "the name" },
        nickname: { type: "string", description: "optional alias" },
      },
      required: ["name"],
    });

    expect(schema.safeParse({ name: "Steve" }).success).toBe(true);
    expect(schema.safeParse({ nickname: "S" }).success).toBe(false);
  });

  test("string enums only accept listed members", () => {
    const schema = objOf({
      type: "object",
      properties: {
        mode: {
          type: "string",
          description: "game mode",
          enum: ["creative", "survival"],
        },
      },
      required: ["mode"],
    });

    expect(schema.safeParse({ mode: "creative" }).success).toBe(true);
    expect(schema.safeParse({ mode: "adventure" }).success).toBe(false);
  });

  test("number min/max constraints are enforced", () => {
    const schema = objOf({
      type: "object",
      properties: {
        count: { type: "number", description: "n", minimum: 1, maximum: 10 },
      },
      required: ["count"],
    });

    expect(schema.safeParse({ count: 5 }).success).toBe(true);
    expect(schema.safeParse({ count: 0 }).success).toBe(false);
    expect(schema.safeParse({ count: 11 }).success).toBe(false);
  });

  test("booleans are converted", () => {
    const schema = objOf({
      type: "object",
      properties: { flag: { type: "boolean", description: "f" } },
      required: ["flag"],
    });
    expect(schema.safeParse({ flag: true }).success).toBe(true);
    expect(schema.safeParse({ flag: "yes" }).success).toBe(false);
  });

  test("arrays validate their item type", () => {
    const schema = objOf({
      type: "object",
      properties: {
        tags: {
          type: "array",
          description: "list of tags",
          items: { type: "string", description: "a tag" },
        },
      },
      required: ["tags"],
    });

    expect(schema.safeParse({ tags: ["a", "b"] }).success).toBe(true);
    expect(schema.safeParse({ tags: [1, 2] }).success).toBe(false);
  });

  test("nested objects validate their own required fields", () => {
    const schema = objOf({
      type: "object",
      properties: {
        pos: {
          type: "object",
          description: "a 3D position",
          properties: {
            x: { type: "number", description: "x" },
            y: { type: "number", description: "y" },
          },
          required: ["x", "y"],
        },
      },
      required: ["pos"],
    });

    expect(schema.safeParse({ pos: { x: 1, y: 2 } }).success).toBe(true);
    expect(schema.safeParse({ pos: { x: 1 } }).success).toBe(false);
  });

  test("unknown types degrade to z.any()", () => {
    const zodSchema = converter.convert({
      type: "object",
      properties: {
        anything: { type: "weird", description: "passthrough" },
      },
      required: ["anything"],
    });
    expect(zodSchema.anything!.safeParse({ deep: [1] }).success).toBe(true);
  });
});
