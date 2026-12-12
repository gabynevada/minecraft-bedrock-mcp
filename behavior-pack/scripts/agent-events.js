const pending = new Map();
export function notifyAgentChange(agent, owner, kind, actionId) {
    if (!owner)
        return;
    const key = JSON.stringify([agent, owner, kind, actionId ?? null]);
    pending.set(key, { agent, owner, kind, ...(actionId ? { actionId } : {}) });
    while (pending.size > 256)
        pending.delete(pending.keys().next().value);
}
export function takeAgentChanges() {
    const changes = [...pending.values()];
    pending.clear();
    return changes;
}
// Keep completion traffic separate from the bounded agent event queue.
const completedJobs = new Map();
export function notifyJobCompletion(id, scope) {
    completedJobs.set(id, scope);
    if (completedJobs.size > 64)
        completedJobs.delete(completedJobs.keys().next().value);
}
export function takeJobCompletions() {
    const jobs = Array.from(completedJobs, ([id, scope]) => ({ id, scope }));
    completedJobs.clear();
    return jobs;
}
