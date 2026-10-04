/** No observations or entity queries here: bounded/coalesced wake hints only. */
interface AgentChange {
  agent: string;
  owner: string;
  kind: "damage" | "threat" | "navigation" | "action";
  actionId?: string;
}
const pending = new Map<string, AgentChange>();
export function notifyAgentChange(
  agent: string,
  owner: string,
  kind: AgentChange["kind"],
  actionId?: string
): void {
  if (!owner) return;
  const key = JSON.stringify([agent, owner, kind, actionId ?? null]);
  pending.set(key, { agent, owner, kind, ...(actionId ? { actionId } : {}) });
  while (pending.size > 256) pending.delete(pending.keys().next().value!);
}
export function takeAgentChanges(): AgentChange[] {
  const changes = [...pending.values()];
  pending.clear();
  return changes;
}
