import { world, system } from "@minecraft/server";
import { WorkBudget } from "./work-budget.js";
import type { TaskResult } from "./task-protocol.js";

// Lazily resolved: world.getDimension() is a native call that cannot run
// during early (module-evaluation) execution on modern @minecraft/server.
let _overworld: ReturnType<typeof world.getDimension> | undefined;
export function getOverworld(): ReturnType<typeof world.getDimension> {
  return (_overworld ??= world.getDimension("overworld"));
}

export const workBudget = new WorkBudget(
  () => system.currentTick,
  () => Date.now(),
  () => new Promise<void>((resolve) => system.runTimeout(resolve, 1))
);

export function ok(id: string, data?: unknown): TaskResult {
  return {
    id,
    statusCode: 0,
    statusMessage: "",
    ...(data !== undefined ? { data } : {}),
  };
}

export function fail(id: string, message: string): TaskResult {
  return { id, statusCode: -1, statusMessage: message };
}
