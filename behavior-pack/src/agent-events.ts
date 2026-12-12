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

// Keep completion traffic separate from the bounded agent event queue.
const completedJobs = new Map<string, string>();
export function notifyJobCompletion(id: string, scope: string): void {
  completedJobs.set(id, scope);
  if (completedJobs.size > 64)
    completedJobs.delete(completedJobs.keys().next().value!);
}
export function takeJobCompletions() {
  const jobs = Array.from(completedJobs, ([id, scope]) => ({ id, scope }));
  completedJobs.clear();
  return jobs;
}
