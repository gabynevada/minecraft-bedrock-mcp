import { BaseTool } from "../base/tool.js";
import type { InputSchema } from "../../types.js";
import { goalToolSchema, type GoalService } from "../../controller/goals.js";
export class AgentGoalTool extends BaseTool {
  readonly name = "agent_goal";
  readonly description =
    "Run bounded physical goals for your character: follow, farm, retreat, protect or hunt. Start requires request_id, one character selector and goal. Acceptance returns goal_id, not completion; use wait/status. One goal owns each character: direct actions/jobs fail CONTROL_IN_USE until pause/cancel. Farm requires behavior.allow_block_breaking:true. Protect/hunt require Jev credentials and decision:jev (default); no rules fallback. Other goals default to auto; rules never calls a model. Default limits: 60s, 100 actions, 300 model calls; ordinary maximum 5min/1000 actions, persistent protect up to 24h/100000. Paused time counts. Goals survive disconnects but not bridge restarts; persistent protect also recovers after a server restart. Update behavior while paused; resume revalidates. Follow completes at distance. Agent credentials may hunt only owned characters. See minecraft://help/agent-goal for combat, perception, navigation and recovery rules.";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema = goalToolSchema;
  constructor(private readonly goals: Pick<GoalService, "execute">) {
    super();
  }
  execute(args: unknown) {
    return this.goals.execute(args);
  }
}
