import { AsyncLocalStorage } from "node:async_hooks";
export interface AgentContext {
  /** Set by authenticated transport, never from tool arguments or client headers. */
  access?: {
    role: "admin" | "agent";
    principal: string;
    maxAgents?: number;
    spawn?: { x: number; y: number; z: number };
  };
  sessionKey: string;
  agentId: string;
  initialized: boolean;
  closed: boolean;
  sequence?: boolean;
}
export const agentContext = new AsyncLocalStorage<AgentContext>();
