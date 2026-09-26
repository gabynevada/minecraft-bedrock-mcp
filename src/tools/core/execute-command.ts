import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";

export class ExecuteCommandTool extends BaseTool {
  readonly name = "execute_command";
  readonly description =
    "Execute one Minecraft command. Use batch for many commands; use world.send_message for chat.";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      command: { type: "string", description: "Minecraft command to execute" },
    },
    required: ["command"],
  };
  async execute(args: { command: string }): Promise<ToolCallResult> {
    return this.executeCommand(args.command);
  }
}
