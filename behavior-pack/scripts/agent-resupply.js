import { EquipmentSlot, system } from "@minecraft/server";
import { observeItem } from "./agent-items.js";
import { planRoute } from "./agent-behavior.js";
const armor = [
    [/_helmet$/, EquipmentSlot.Head],
    [/_chestplate$/, EquipmentSlot.Chest],
    [/_leggings$/, EquipmentSlot.Legs],
    [/_boots$/, EquipmentSlot.Feet],
];
/** Stock a guardian carries after resupply; the chest keeps the rest. */
const wanted = {
    melee: 1,
    bow: 1,
    arrow: 64,
    healing: 4,
    regeneration: 4,
    food: 16,
};
const stacked = (kind) => kind === "arrow" || kind === "food" || kind === "regeneration";
/** Reach for opening a chest. */
const REACH = 3;
/** Walk to a chest and move (never copy) a guardian kit into the agent. */
export function startResupply(p, input, result) {
    const chest = input.position;
    if (!chest)
        throw new Error("RESUPPLY_POSITION_REQUIRED");
    const center = { x: chest.x + 0.5, y: chest.y + 0.5, z: chest.z + 0.5 };
    const distance = () => Math.hypot(p.location.x - center.x, p.location.y - center.y, p.location.z - center.z);
    if (distance() > 128)
        throw new Error("TARGET_TOO_FAR");
    const ev = result.evidence;
    let planned = -Infinity, failures = 0;
    return {
        cancel: () => p.stopMoving(),
        check: () => {
            ev["remaining_distance"] = distance();
            if (distance() > REACH) {
                if (p.isInWater === true)
                    throw new Error("UNSAFE_PATH");
                if (system.currentTick - planned >= 20) {
                    // The chest itself is solid; route to open ground beside it.
                    const spot = beside(p, chest);
                    if (!spot)
                        throw new Error("RESUPPLY_NO_STANDING_SPOT");
                    failures = planRoute(p, spot, failures, ev);
                    planned = system.currentTick;
                    ev["stage"] = "route";
                }
                return false;
            }
            p.stopMoving();
            p.lookAtLocation(center);
            const container = p.dimension
                .getBlock(chest)
                ?.getComponent("minecraft:inventory")?.container;
            if (!container)
                throw new Error("RESUPPLY_CONTAINER_MISSING");
            ev["taken"] = takeKit(p, container);
            ev["stage"] = "resupplied";
            return true;
        },
    };
}
/** The nearest standable block beside the chest, as a feet position. */
function beside(p, chest) {
    const spots = [];
    for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
    ]) {
        const feet = { x: chest.x + dx, y: chest.y, z: chest.z + dz };
        try {
            const floor = p.dimension.getBlock({ ...feet, y: feet.y - 1 });
            if (floor?.isSolid &&
                !floor.isLiquid &&
                p.dimension.getBlock(feet)?.isAir &&
                p.dimension.getBlock({ ...feet, y: feet.y + 1 })?.isAir)
                spots.push({ x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 });
        }
        catch {
            /* Unloaded blocks are not standable. */
        }
    }
    const away = (s) => Math.hypot(s.x - p.location.x, s.y - p.location.y, s.z - p.location.z);
    return spots.sort((a, b) => away(a) - away(b))[0];
}
function takeKit(p, chest) {
    const inventory = p.getComponent("minecraft:inventory")?.container;
    const equipment = p.getComponent("minecraft:equippable");
    if (!inventory || !equipment)
        throw new Error("INVENTORY_UNAVAILABLE");
    const held = {
        melee: 0,
        bow: 0,
        arrow: 0,
        healing: 0,
        regeneration: 0,
        food: 0,
    };
    for (let i = 0; i < inventory.size; i++) {
        const item = inventory.getItem(i);
        if (!item)
            continue;
        const kind = item.typeId === "minecraft:arrow"
            ? "arrow"
            : observeItem(item, i).capability;
        if (kind)
            held[kind] += stacked(kind) ? item.amount : 1;
    }
    const taken = [];
    for (let i = 0; i < chest.size; i++) {
        const item = chest.getItem(i);
        if (!item)
            continue;
        const slot = item.typeId === "minecraft:shield"
            ? EquipmentSlot.Offhand
            : armor.find(([pattern]) => pattern.test(item.typeId))?.[1];
        if (slot) {
            if (equipment.getEquipment(slot))
                continue;
            if (!equipment.setEquipment(slot, item))
                continue;
            chest.setItem(i);
            taken.push(item.typeId);
            continue;
        }
        const kind = item.typeId === "minecraft:arrow"
            ? "arrow"
            : observeItem(item, i).capability;
        if (!kind || held[kind] >= wanted[kind])
            continue;
        const before = item.amount;
        const left = chest.transferItem(i, inventory);
        const moved = before - (left?.amount ?? 0);
        if (moved <= 0)
            continue;
        held[kind] += stacked(kind) ? moved : 1;
        taken.push(item.typeId);
    }
    return taken;
}
