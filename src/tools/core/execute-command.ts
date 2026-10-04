import { z } from "zod";
import { toolInputMetadata } from "../schema-helpers.js";
import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";

const inputFields = {
  command: z.string().describe("Minecraft command to execute"),
};

export class ExecuteCommandTool extends BaseTool {
  readonly name = "execute_command";
  readonly description =
    "Execute one Minecraft command. Use batch for many commands; use world.send_message for chat.";
  override readonly nativeInputSchema = z.object(inputFields);
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);
  async execute(args: { command: string }): Promise<ToolCallResult> {
    return this.executeCommand(args.command);
  }
}
