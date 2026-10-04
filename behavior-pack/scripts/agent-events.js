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
