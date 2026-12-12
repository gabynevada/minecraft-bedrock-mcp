import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import type { AgentInput } from "../../agent/protocol.js";
import { agentSchema, gameplayAgentSchema } from "../../agent/schema.js";
import type { AgentService } from "../../agent/service.js";
/** The service resolves ownership through immutable async session context. */
export class AgentTool extends BaseTool {
  readonly name = "agent";
  readonly description: string =
    "Create and control named Bedrock players. create requires name, optional spawn and appearance; actions other than create/list/release require agent (name) or agent_id. release stops and releases all players controlled by this controller without deleting them. list returns players and appearance capabilities. inventory reads your slots and equipment. join resumes, leave suspends with appearance and supported equipment saved, remove deletes. appearance accepts arm_size Slim/Wide and skin_color RGB 0..1. Actions queue per player; different players run concurrently. stop cancels active and queued actions. batch runs up to 64 steps in order and stops on failure. Position is destination for navigate/turn, block for interact/mine, SUPPORT block for place plus face. slot defaults to selected hotbar slot for place. move defaults strafe to zero. request_id makes identical retries safe; queued/running is not completed. Query status with action_id. Use matching agent/agent_id in player and look.";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema;
  constructor(
    private readonly service: Pick<AgentService, "execute">,
    restricted = false
  ) {
    super();
    this.nativeInputSchema = restricted ? gameplayAgentSchema : agentSchema;
    if (restricted) {
      this.description =
        "Control your named Minecraft characters through native survival gameplay. create chooses a name at the server-assigned spawn; list shows only your characters. release stops and releases this controller's characters without deleting them and takes no selector. Use agent or agent_id for other actions. inventory reads your items and equipment. observe provides vision through your character. join reclaims a live character; absent characters need admin recovery. Characters stay in the world after disconnect. No leave/remove or spawn override. Actions queue per character; batch runs up to 64 ordered gameplay steps. place uses a support block position and face. request_id makes retries safe; query status with action_id for queued/running actions.";
    }
  }
  async execute(args: Record<string, unknown>): Promise<ToolCallResult> {
    const parsed = this.nativeInputSchema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    return this.executeParsed(parsed.data as AgentInput);
  }

  protected override async executeParsed(
    args: AgentInput
  ): Promise<ToolCallResult> {
    return this.service.execute(args);
  }
}
