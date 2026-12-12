import { describe, expect, test } from "bun:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { BaseTool } from "../src/tools/base/tool.js";
import { BuildShapeTool } from "../src/tools/advanced/building/build-shape.js";
import { ExecuteCommandTool } from "../src/tools/core/execute-command.js";
import { SequenceTool } from "../src/tools/core/sequence.js";
import { compileToolInputSchema } from "../src/utils/tool-schema-cache.js";
import { shapeCases } from "./helpers/shape-cases.js";

const tool = new BuildShapeTool();
const standard = compileToolInputSchema(tool)["~standard"];
const discovery = new AjvJsonSchemaValidator().getValidator(
  standard.jsonSchema.input({ target: "draft-2020-12" })
);
const invalid = [
  { shape: "cube" },
  { shape: "cube", params: {} },
  { shape: "cube", params: { x1: 0, y1: 64, z1: 0, x2: 2, y2: 66 } },
  {
    shape: "sphere",
    params: { centerX: 0, centerY: 64, centerZ: 0, radius: -2 },
  },
  {
    shape: "sphere",
    params: { centerX: 0, centerY: 64, centerZ: 0, radius: "2" },
  },
  {
    shape: "sphere",
    params: { centerX: 0, centerY: 64, centerZ: 0, radius: 2, typo: true },
  },
];

describe("build_shape canonical contract", () => {
  test("every invalid later shape is rejected before any sequence mutation", async () => {
    const commands: string[] = [];
    const command = new ExecuteCommandTool();
    command.setCommandExecutor(async (value) => {
      commands.push(value);
      return { success: true };
    });
    const shape = new BuildShapeTool();
    shape.setCommandExecutor(async (value) => {
      commands.push(value);
      return { success: true };
    });
    const sequence = new SequenceTool();
    sequence.setToolRegistry(
      new Map<string, BaseTool>([
        [command.name, command],
        [shape.name, shape],
      ])
    );
    for (const arguments_ of [
      ...invalid,
      {
        shape: "cube",
        params: { x1: 32, x2: 0, y1: 0, y2: 31, z1: 0, z2: 31 },
      },
      {
        shape: "cube",
        params: { x1: 1, x2: 0, y1: 0, y2: 31, z1: 0, z2: 2000 },
      },
      {
        shape: "cube",
        params: { x1: 1, x2: 0, y1: 320, y2: 319, z1: 0, z2: 2 },
      },
      {
        shape: "cube",
        params: {
          x1: 0,
          x2: 10,
          y1: 318,
          y2: 318,
          z1: 0,
          z2: 0,
          direction: "+x",
        },
      },
    ]) {
      for (const step of [
        { tool: "build_shape", arguments: arguments_ },
        { tool: "build_shape", type: "execute", ...arguments_ },
      ]) {
        const result = await sequence.execute({
          steps: [
            {
              tool: "execute_command",
              arguments: { command: "say must-not-run" },
            },
            step,
          ],
        });
        expect(result.success).toBe(false);
        expect(result.message).toContain("Invalid build_shape step");
        expect(commands).toEqual([]);
      }
    }
  });

  test("discovery and runtime reject missing, malformed and unknown shape parameters", async () => {
    for (const args of invalid) {
      expect((await standard.validate(args)).issues).toBeDefined();
      expect(discovery(args).valid).toBe(false);
      expect((await tool.execute(args)).success).toBe(false);
    }
  });

  for (const { shape, params } of shapeCases()) {
    test(`${shape} describes the same parameters used for discovery and validation`, async () => {
      const args = { shape, params };
      expect((await standard.validate(args)).issues).toBeUndefined();
      expect(discovery(args).valid).toBe(true);
      const described = await tool.execute({ shape, action: "describe" });
      expect(described.success).toBe(true);
      const schema = (described.data as { schema: Record<string, unknown> })
        .schema;
      const parameters = new AjvJsonSchemaValidator().getValidator(schema);
      expect(parameters(params).valid).toBe(true);
      expect(parameters({ ...params, typo: true }).valid).toBe(false);
      expect(parameters({}).valid).toBe(false);
      expect(schema.additionalProperties).toBe(false);
      expect(
        (schema.properties as Record<string, unknown>).action
      ).toBeUndefined();
    });
  }
});
