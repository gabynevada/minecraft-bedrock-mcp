import { EquipmentSlot, GameMode, } from "@minecraft/server";
/** Apply the same exclusions to the structured view and schematic renderer. */
export function playerVisible(e) {
    try {
        if (e.typeId === "minecraft:player" &&
            e.getGameMode() === GameMode.Spectator)
            return false;
        return !e.getEffect("minecraft:invisibility");
    }
    catch {
        return false;
    }
}
export const playerReach = 3;
/** Resolve the closest hit against native collision bounds at the current pose. */
export function playerCrosshair(p, maxDistance) {
    const hit = p.getEntitiesFromViewDirection({
        maxDistance,
        ignoreBlockCollision: false,
        usePreciseRaycast: true,
    })[0];
    if (!hit ||
        !(hit.distance >= 0 && hit.distance <= maxDistance) ||
        !playerVisible(hit.entity))
        return;
    const eye = p.getHeadLocation(), d = p.getViewDirection();
    if (!pointInSight(p.dimension, eye, {
        x: eye.x + d.x * hit.distance,
        y: eye.y + d.y * hit.distance,
        z: eye.z + d.z * hit.distance,
    }))
        return;
    return hit;
}
export function pointInSight(dimension, eye, target) {
    const delta = {
        x: target.x - eye.x,
        y: target.y - eye.y,
        z: target.z - eye.z,
    };
    const distance = Math.hypot(delta.x, delta.y, delta.z);
    if (distance < 0.01)
        return true;
    // Bedrock budgets voxel crossings, including the first partial voxel.
    // Traverse the entire segment, then ignore hits beyond the sampled point.
    const ray = dimension.getBlockFromRay(eye, { x: delta.x / distance, y: delta.y / distance, z: delta.z / distance }, {
        maxDistance: Math.ceil(Math.abs(delta.x) + Math.abs(delta.y) + Math.abs(delta.z)) +
            2,
        includeLiquidBlocks: false,
        includePassableBlocks: true,
    });
    if (!ray)
        return true;
    const block = ray.block?.location;
    if (!block || !ray.faceLocation)
        return false;
    return (Math.hypot(block.x + ray.faceLocation.x - eye.x, block.y + ray.faceLocation.y - eye.y, block.z + ray.faceLocation.z - eye.z) >
        distance + 0.001);
}
/** Only externally visible state. Never includes inventory, lore or enchantments. */
export function entityVisual(e) {
    const read = (fn) => {
        try {
            return fn();
        }
        catch {
            return undefined;
        }
    };
    const bounds = read(() => e.getAABB());
    const equippable = read(() => e.getComponent("minecraft:equippable"));
    const equipment = {};
    for (const slot of [
        EquipmentSlot.Head,
        EquipmentSlot.Chest,
        EquipmentSlot.Legs,
        EquipmentSlot.Feet,
        EquipmentSlot.Mainhand,
        EquipmentSlot.Offhand,
    ]) {
        const item = read(() => equippable?.getEquipment(slot));
        if (item)
            equipment[slot.toLowerCase()] = item.typeId;
    }
    return {
        yaw: read(() => e.getRotation().y),
        width: bounds ? bounds.extent.x * 2 : undefined,
        height: bounds ? bounds.extent.y * 2 : undefined,
        baby: read(() => !!e.getComponent("minecraft:is_baby")),
        color: read(() => e.getComponent("minecraft:color")?.value),
        variant: read(() => e.getComponent("minecraft:variant")?.value),
        sheared: read(() => !!e.getComponent("minecraft:is_sheared")),
        equipment,
    };
}
/** Multiple points on collision bounds keep partially exposed entities as candidates.
 * The renderer subsequently clips individual model pixels against block depth. */
export function entityInSight(e, eye) {
    const bounds = e.getAABB();
    const points = [e.getHeadLocation(), bounds.center];
    for (const x of [-0.8, 0.8])
        for (const y of [-0.8, 0.8])
            for (const z of [-0.8, 0.8])
                points.push({
                    x: bounds.center.x + bounds.extent.x * x,
                    y: bounds.center.y + bounds.extent.y * y,
                    z: bounds.center.z + bounds.extent.z * z,
                });
    return points.some((target) => pointInSight(e.dimension, eye, target));
}
