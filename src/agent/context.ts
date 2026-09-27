import { AsyncLocalStorage } from "node:async_hooks";
export interface AgentContext {
  sessionKey: string;
  agentId: string;
  initialized: boolean;
  closed: boolean;
  sequence?: boolean;
}
export const agentContext = new AsyncLocalStorage<AgentContext>();
