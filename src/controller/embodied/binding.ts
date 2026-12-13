import { randomUUID } from "node:crypto";
import { agentContext, type AgentContext } from "../../agent/context.js";
import {
  observationFailureReason,
  type AgentService,
} from "../../agent/service.js";
import { playerTools } from "../../tools/core/player-mode.js";
import type { ToolCallResult } from "../../types.js";
import { PlayerToolTransport, type PlayerTransport } from "./transport.js";

/** Only the supervisor sees claim/close. The controller gets a single player's
 * tools and the same principal as /mcp/player, without issuing a bearer token. */
export function bindPlayer(agents: AgentService, agentId: string) {
  if (!agentId) throw new Error("PLAYER_BINDING_REQUIRED");
  const worldSignal = agentContext.getStore()?.worldSignal;
  const context: AgentContext = {
    initialized: true,
    closed: false,
    controllerKey: randomUUID(),
    agentId: "default",
    access: {
      role: "agent",
      playerId: agentId,
      principal: "player:" + agentId,
    },
    ...(worldSignal ? { worldSignal } : {}),
  };
  agents.opened(context);
  const tools = new Map(playerTools(agents).map((tool) => [tool.name, tool]));
  let claimed = false;
  const client: PlayerTransport = new PlayerToolTransport(
    async (name, args, signal) => {
      const tool = tools.get(name);
      if (
        !tool ||
        context.closed ||
        worldSignal?.aborted ||
        (!claimed && name !== "observe")
      )
        throw new Error("PLAYER_OPERATION_FAILED");
      // Only observations inherit a cancellable request. Mutations drain their
      // own receipt even when the original administrative call has ended.
      return agentContext.run({ ...context, signal }, () => tool.execute(args));
    }
  );
  let handoff: Promise<ToolCallResult> | undefined;
  let closing: Promise<void> | undefined;
  return {
    client,
    async claim(): Promise<ToolCallResult> {
      if (agentContext.getStore()?.access?.role !== "admin")
        return { success: false, message: "ADMIN_REQUIRED" };
      if (context.closed || worldSignal?.aborted)
        return { success: false, message: "SESSION_CLOSED" };
      // Atomically acquire a live, idle agent before paying for any decisions.
      handoff ??= agents.delegate({ agent_id: agentId }, context).then(
        (result): ToolCallResult =>
          result.success
            ? { success: true }
            : {
                success: false,
                message: observationFailureReason(result.message),
              },
        (): ToolCallResult => ({
          success: false,
          outcome: "unknown",
          retryable: false,
          message: "HANDOFF_RESULT_UNKNOWN",
        })
      );
      const result = await handoff;
      if (!result.success) return result;
      if (context.closed || worldSignal?.aborted)
        return { success: false, message: "SESSION_CLOSED" };
      claimed = true;
      return { success: true };
    },
    close() {
      context.closed = true;
      return (closing ??= agentContext.run(context, async () => {
        // Even an uncertain handoff may have acquired the native lease.
        await handoff;
        await agents.closed(context);
      }));
    },
  };
}
