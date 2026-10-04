import { world, system } from "@minecraft/server";
import { WorkBudget } from "./work-budget.js";
// Lazily resolved: world.getDimension() is a native call that cannot run
// during early (module-evaluation) execution on modern @minecraft/server.
let _overworld;
export function getOverworld() {
    return (_overworld ?? (_overworld = world.getDimension("overworld")));
}
export const workBudget = new WorkBudget(() => system.currentTick, () => Date.now(), () => new Promise((resolve) => system.runTimeout(resolve, 1)));
export function ok(id, data) {
    return {
        id,
        statusCode: 0,
        statusMessage: "",
        ...(data !== undefined ? { data } : {}),
    };
}
export function fail(id, message) {
    return { id, statusCode: -1, statusMessage: message };
}
