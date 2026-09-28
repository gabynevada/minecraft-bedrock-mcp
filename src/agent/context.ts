import { AsyncLocalStorage } from "node:async_hooks";
export interface AgentContext {
  /** Set by authenticated transport, never from tool arguments or client headers. */
  access?: {
    role: "admin" | "agent";
    principal: string;
    maxAgents?: number;
    spawn?: { x: number; y: number; z: number };
  };
  /** Opaque application lease owner; independent of HTTP/protocol sessions. */
  controllerKey: string;
  agentId: string;
  initialized: boolean;
  closed: boolean;
  sequence?: boolean;
  signal?: AbortSignal | undefined;
  /** End this application controller, including its native leases. */
  releaseController?: () => Promise<void>;
}
export const agentContext = new AsyncLocalStorage<AgentContext>();
