export const registryPrefix = "mcp_agents:";
export function serializeAgent(m) {
    const value = JSON.stringify({
        version: 1,
        identity: m.identity,
        principal: m.principal,
        name: m.name,
        profile: m.profile,
        appearance: m.appearance,
        nativeSkin: m.nativeSkin,
        revision: m.revision,
        equipment: m.equipment,
        equipmentState: m.equipmentState,
        checkpoint: m.checkpoint,
        createId: m.createId,
        createSignature: m.createSignature,
        receipts: [...m.history.entries()]
            .filter(([, v]) => ["create", "join", "leave", "rename", "appearance"].includes(v.result.action) && ["completed", "failed"].includes(v.result.state))
            .slice(-16),
    });
    if (value.length > 15000)
        throw new Error("AGENT_RECORD_TOO_LARGE");
    return value;
}
/** Load records into controller-owned maps; module reloads retain no registry state. */
export function loadAgentRecords(store, agents, removedAgents) {
    for (const key of store
        .getDynamicPropertyIds()
        .filter((k) => k.startsWith(registryPrefix))) {
        const value = store.getDynamicProperty(key);
        if (typeof value !== "string")
            continue;
        const record = JSON.parse(value);
        if (record.version !== 1)
            throw new Error("UNSUPPORTED_AGENT_RECORD_VERSION");
        if (record.removed) {
            removedAgents.set(record.identity, record);
            continue;
        }
        const m = {
            ...record,
            owner: "",
            renewed: 0,
            released: Date.now(),
            history: new Map(record.receipts ?? []),
            seen: new Set((record.receipts ?? []).map((entry) => entry[0])),
            queue: [],
        };
        if (m.equipmentState === "transferring")
            m.equipmentState = "recovery_required";
        if (m.equipmentState === "live" && m.checkpoint) {
            // Simulated players do not survive a restart, so replaying the last
            // live snapshot cannot duplicate gear. Later changes are lost.
            m.equipment = m.checkpoint;
            m.equipmentState = "saved";
            m.loadError = "Equipment restored from the last live checkpoint";
        }
        else if (m.equipmentState === "live") {
            m.equipmentState = "none";
            m.loadError =
                "Equipment was not saved before the previous server shutdown";
        }
        m.checkpoint = undefined;
        agents.set(m.identity, m);
    }
}
