export class EntityGroups {
    constructor(runtime, now = Date.now, capacity = 128) {
        this.runtime = runtime;
        this.now = now;
        this.capacity = capacity;
        this.groups = new Map();
    }
    /** Death is conclusive; generic entityRemove events also include unloads. */
    confirmedDeath(entityId) {
        for (const group of this.groups.values()) {
            if (group.ids.delete(entityId) && !group.ids.size && !group.spawning)
                group.ended = this.now();
        }
    }
    find(owner, groupId) {
        const group = this.groups.get(groupId);
        if (!group || group.owner !== owner)
            throw new Error("ENTITY_GROUP_NOT_FOUND");
        return group;
    }
    async spawn(owner, groupId, type, positions) {
        if (!owner ||
            !/^[a-f0-9-]{36}$/.test(groupId) ||
            !type ||
            type === "minecraft:player")
            throw new Error("INVALID_ENTITY_GROUP");
        if (positions.length < 1 ||
            positions.length > 200 ||
            positions.some((p) => ![p.x, p.y, p.z].every(Number.isFinite) || p.y < -64 || p.y > 319))
            throw new Error("INVALID_SPAWN_POSITIONS");
        const signature = JSON.stringify([type, positions]);
        const existing = this.groups.get(groupId);
        if (existing) {
            const group = this.find(owner, groupId);
            if (group.signature !== signature)
                throw new Error("ENTITY_GROUP_CONFLICT");
            if (group.spawning)
                throw new Error("ENTITY_GROUP_BUSY");
            return {
                ...this.query(owner, groupId),
                spawned: group.ids.size,
                failures: group.failures,
            };
        }
        // Never evict a group with potentially live entities. Empty receipts expire.
        for (const [id, group] of this.groups)
            if (group.ended !== undefined && this.now() - group.ended > 600000)
                this.groups.delete(id);
        if (this.groups.size >= this.capacity)
            throw new Error("ENTITY_GROUP_CAPACITY");
        const group = {
            owner,
            ids: new Set(),
            signature,
            spawning: true,
            failures: [],
        };
        this.groups.set(groupId, group);
        try {
            for (const [index, position] of positions.entries()) {
                const pause = this.runtime.checkpoint();
                if (pause)
                    await pause;
                let entity;
                try {
                    // Owned groups have an explicit cleanup lifecycle. Native spawn's
                    // default distance-despawn would otherwise strand their ID receipts.
                    entity = this.runtime.spawn(type, position, {
                        initialPersistence: true,
                    });
                    // Capture before any further native calls; failed tagging cannot orphan it.
                    group.ids.add(entity.id);
                    if (!entity.addTag(`mcp_group_${groupId}`))
                        throw new Error("ENTITY_GROUP_TAG_FAILED");
                }
                catch (error) {
                    group.failures.push({ index, error: String(error) });
                    if (entity) {
                        try {
                            entity.remove();
                            group.ids.delete(entity.id);
                        }
                        catch {
                            /* Keep its exact ID for later cleanup. */
                        }
                    }
                }
            }
        }
        finally {
            group.spawning = false;
            if (!group.ids.size)
                group.ended = this.now();
        }
        return {
            ...this.query(owner, groupId),
            spawned: group.ids.size,
            failures: group.failures,
        };
    }
    query(owner, groupId) {
        const group = this.find(owner, groupId);
        if (group.spawning)
            throw new Error("ENTITY_GROUP_BUSY");
        const entities = [];
        const unavailable = [];
        for (const id of group.ids) {
            try {
                const entity = this.runtime.get(id);
                if (!entity?.isValid)
                    unavailable.push(id);
                else
                    entities.push({
                        id,
                        typeId: entity.typeId,
                        location: { ...entity.location },
                    });
            }
            catch {
                unavailable.push(id);
            }
        }
        return {
            group_id: groupId,
            entity_ids: [...group.ids],
            entities,
            count: entities.length,
            unavailable_ids: unavailable,
        };
    }
    remove(owner, groupId) {
        const group = this.find(owner, groupId);
        if (group.spawning)
            throw new Error("ENTITY_GROUP_BUSY");
        let removed = 0;
        const failures = [];
        for (const id of group.ids) {
            try {
                const entity = this.runtime.get(id);
                if (!entity?.isValid)
                    continue; // Missing may mean unloaded; retain for retry.
                if (entity.typeId === "minecraft:player")
                    throw new Error("PLAYER_REMOVAL_FORBIDDEN");
                entity.remove();
                group.ids.delete(id);
                removed++;
            }
            catch (error) {
                failures.push({ id, error: String(error) });
            }
        }
        if (!group.ids.size)
            group.ended = this.now();
        return {
            ...this.query(owner, groupId),
            removed,
            complete: group.ids.size === 0,
            failures,
        };
    }
}
