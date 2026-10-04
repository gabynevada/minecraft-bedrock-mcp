import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";
import { nativeObjectSchema, type BaseTool } from "../tools/base/tool.js";
import { legacyToolInputContract } from "../tools/input-contracts.js";
import { SchemaToZodConverter } from "./schema-converter.js";

type ToolSchemaSource = Pick<
  BaseTool,
  "name" | "inputSchema" | "nativeInputSchema"
>;
type RegisteredToolInputSchema = StandardSchemaWithJSON<
  unknown,
  Record<string, unknown>
>;

/** Compile only the schema actually used for MCP discovery and validation. */
export function compileToolInputSchema(
  tool: ToolSchemaSource
): RegisteredToolInputSchema {
  if (tool.nativeInputSchema) return nativeObjectSchema(tool.nativeInputSchema);
  const canonical = legacyToolInputContract(tool.name, tool.inputSchema);
  if (canonical) return nativeObjectSchema(canonical);
  const schema = z.object(new SchemaToZodConverter().convert(tool.inputSchema));
  return ["agent", "observe", "agent_goal"].includes(tool.name)
    ? schema.strict()
    : schema;
}

/**
 * Tool definitions are fixed after construction. Cache their immutable schemas
 * by instance, since admin and gameplay tools can have the same name but
 * different inputs. Request handlers and authorization stay outside this cache.
 */
export class ToolSchemaCache {
  private readonly schemas = new WeakMap<
    ToolSchemaSource,
    RegisteredToolInputSchema
  >();

  get(tool: ToolSchemaSource): RegisteredToolInputSchema {
    let schema = this.schemas.get(tool);
    if (!schema) {
      schema = compileToolInputSchema(tool);
      this.schemas.set(tool, schema);
    }
    return schema;
  }
}
