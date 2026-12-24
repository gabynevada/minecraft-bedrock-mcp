import { agentContext } from "../../agent/context.js";
/**
 * Chunk-loading guard for block writes.
 *
 * Bedrock only applies setblock/fill in loaded chunks. Builds away from any
 * player silently fail or partially apply. Experiment (Phase 0 / Track 2)
 * confirmed that `tickingarea add <region>` makes a player-less region fully
 * writable for both setblock and fill. This helper wraps a write operation:
 * add a temporary ticking area covering the target region, run the writes,
 * then always remove the ticking area.
 *
 * Best-effort: if the ticking-area add fails (e.g. the 10-area cap is hit),
 * the write still proceeds — behavior is then no worse than before.
 */

import type { World } from "../../types/minecraft.js";
import { UncertainBlockWriteError } from "./write-errors.js";
import { PackTaskError } from "../../transport/pack-errors.js";

export interface RegionBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export interface LoadedRegionContext {
  /** Whether this operation successfully acquired its temporary ticking area. */
  chunkLoaded: boolean;
}

let areaSeq = 0;

// The bridge reuses its adapter after reconnects.
const ownedAreas = new WeakMap<World | AbortSignal, Set<string>>();
export function isAreaTracked(world: World, name: string): boolean {
  return ownedAreas.get(world.connectionSignal ?? world)?.has(name) ?? false;
}
export function trackArea(world: World, name: string): void {
  let names = ownedAreas.get(world.connectionSignal ?? world);
  if (!names)
    ownedAreas.set(world.connectionSignal ?? world, (names = new Set()));
  names.add(name);
}
export function forgetArea(world: World, name: string): void {
  ownedAreas.get(world.connectionSignal ?? world)?.delete(name);
}

/** Called synchronously before new work is admitted on a proven reconnect.
 * Only owned names transfer. The interrupted operations stay cancelled. */
export function recoverTrackedAreas(world: World, previous: AbortSignal): void {
  const names = ownedAreas.get(previous);
  const current = world.connectionSignal;
  if (!previous.aborted || !current || current.aborted || !names?.size) return;
  ownedAreas.delete(previous);
  ownedAreas.set(current, names);
  void removeTrackedTickingAreas(world);
}

/** Cancellation must stop retry waits without preventing lease cleanup. */
async function waitForChunks(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** A failed, malformed or unsupported probe cannot establish readiness. */
export async function isRegionReady(
  world: World,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number }
): Promise<boolean> {
  const signal = agentContext.getStore()?.signal;
  signal?.throwIfAborted();
  try {
    const probe = await world.blockQueryOp({ op: "loaded", from, to });
    return (
      probe.statusCode >= 0 &&
      (probe.data as { loaded?: unknown } | undefined)?.loaded === true
    );
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/** A confirmed native probe can avoid settling; all unknown results retain it. */
export async function waitForRegionReady(
  world: World,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  settleMs = 800
): Promise<void> {
  const signal = agentContext.getStore()?.signal;
  signal?.throwIfAborted();
  if (settleMs <= 0) return;
  const settleUntil = Date.now() + settleMs;
  const ready = await isRegionReady(world, from, to);
  signal?.throwIfAborted();
  if (!ready) await waitForChunks(settleUntil - Date.now(), signal);
}

/**
 * Best-effort removal of every ticking area this process still owns. Used by
 * the graceful-shutdown path. Never throws; each removal is independent.
 */
export async function removeTrackedTickingAreas(world: World): Promise<void> {
  await Promise.all(
    [...(ownedAreas.get(world.connectionSignal ?? world) ?? [])].map(
      async (name) => {
        try {
          const result = await world.runCommand(`tickingarea remove ${name}`, {
            timeout: 2000,
          });
          if (result.statusCode >= 0) forgetArea(world, name);
        } catch {
          // Keep failed removals tracked for a later cleanup attempt.
        }
      }
    )
  );
}

/**
 * Run `fn` with a temporary ticking area covering `region` so writes land even
 * when no player is nearby. The ticking area is always removed afterward.
 *
 * @param world  World adapter (has runCommand)
 * @param region target bounds (any corner order)
 * @param fn     write operation; context reports whether the guard was acquired
 * @param settleMs fallback wait after adding the area (chunk gen). A confirmed
 *   native readiness check skips this delay; unsupported/unknown probes retain it.
 * @param isComplete optional predicate; when it returns false the write is
 *   retried with backoff while the ticking area is still held. This covers
 *   the case where `fn` does not throw but reports a short/partial result
 *   (e.g. fillBlocks with ignoreChunkBoundErrors landing in a sky region
 *   whose chunks are still generating). Without it the backoff loop only
 *   engages on a thrown error, so a caught-and-returned partial never retries.
 */
export async function withLoadedRegion<T>(
  world: World,
  region: RegionBounds,
  fn: (context: LoadedRegionContext) => Promise<T>,
  settleMs: number = 800,
  isComplete?: (result: T) => boolean
): Promise<T> {
  const context = agentContext.getStore();
  const connection = world.connectionSignal;
  const signal =
    connection && context?.signal
      ? AbortSignal.any([connection, context.signal])
      : (connection ?? context?.signal);
  signal?.throwIfAborted();
  const minX = Math.floor(Math.min(region.minX, region.maxX));
  const minY = Math.floor(Math.min(region.minY, region.maxY));
  const minZ = Math.floor(Math.min(region.minZ, region.maxZ));
  const maxX = Math.floor(Math.max(region.minX, region.maxX));
  const maxY = Math.floor(Math.max(region.minY, region.maxY));
  const maxZ = Math.floor(Math.max(region.minZ, region.maxZ));

  // Unique, command-safe name (lowercase alphanumeric + underscore).
  const name = `mcpld_${Date.now().toString(36)}_${(areaSeq++).toString(36)}`;

  let added = false;
  let addUncertain = false;
  try {
    try {
      // An add must be acknowledged even if its caller disconnects: otherwise
      // cancellation can leave an in-flight lease behind that we never remove.
      const add = () =>
        world.runCommand(
          `tickingarea add ${minX} ${minY} ${minZ} ${maxX} ${maxY} ${maxZ} ${name}`
        );
      addUncertain = true;
      trackArea(world, name);
      const res = context
        ? await agentContext.run({ ...context, signal: undefined }, add)
        : await add();
      // A negative command status means failure.
      const statusCode: number = res.statusCode;
      added = statusCode >= 0;
      addUncertain = false;
      if (!added) forgetArea(world, name);
    } catch {
      added = false; // best-effort; proceed without the guarantee
    }

    signal?.throwIfAborted();

    if (added && settleMs > 0) {
      await waitForRegionReady(
        world,
        { x: minX, y: minY, z: minZ },
        { x: maxX, y: maxY, z: maxZ },
        settleMs
      );
    }

    // A never-generated chunk can take several seconds to come online even
    // after the ticking area is added. If the write throws (some adapters throw
    // on setblock/fill failure), retry while the area is still held, with
    // increasing backoff, before giving up.
    if (!added) {
      const result = await fn({ chunkLoaded: false });
      signal?.throwIfAborted();
      return result;
    }
    const backoffsMs = [0, 800, 1500, 2500, 4000];
    let lastErr: unknown;
    let lastResult: T | undefined;
    let haveResult = false;
    for (let attempt = 0; attempt < backoffsMs.length; attempt++) {
      signal?.throwIfAborted();
      const backoff = backoffsMs[attempt] ?? 0;
      if (backoff > 0) {
        await waitForChunks(backoff, signal);
      }
      try {
        const result = await fn({ chunkLoaded: true });
        signal?.throwIfAborted();
        lastResult = result;
        haveResult = true;
        // No predicate, or the write is complete: done. Otherwise keep the
        // ticking area held and retry — the region's chunks are likely still
        // generating (a freshly added sky tickingarea is not instantly live).
        if (!isComplete || isComplete(result)) {
          return result;
        }
      } catch (err) {
        if (
          err instanceof UncertainBlockWriteError ||
          (err instanceof PackTaskError && err.outcome === "unknown")
        )
          throw err;
        signal?.throwIfAborted();
        lastErr = err;
      }
    }
    // Backoff exhausted. Prefer returning the best partial result we got
    // (the caller inspects it and reports an honest partial) over throwing.
    if (haveResult) {
      return lastResult as T;
    }
    throw lastErr;
  } finally {
    if (!connection?.aborted && (added || addUncertain)) {
      try {
        // A timed-out add may still have executed. The unique owned name is
        // safe to remove even when the bridge never acknowledged its creation.
        const remove = () => world.runCommand(`tickingarea remove ${name}`);
        const result = context
          ? await agentContext.run({ ...context, signal: undefined }, remove)
          : await remove();
        if (result.statusCode >= 0) forgetArea(world, name);
      } catch {
        // Retain ownership so graceful shutdown can retry.
      }
    }
  }
}

/**
 * {@link withLoadedRegion} for work that changes the world. Losing the
 * connection also ends the wait for the region, but it must not hide what the
 * work did, or that it never started.
 */
export async function withLoadedWrite<T>(
  world: World,
  region: RegionBounds,
  write: (context: LoadedRegionContext) => Promise<T>
): Promise<T> {
  const connection = world.connectionSignal;
  let started = false;
  let finished: { value: T } | undefined;
  let failed: { error: unknown } | undefined;
  try {
    return await withLoadedRegion(world, region, async (context) => {
      started = true;
      try {
        const value = await write(context);
        finished = { value };
        return value;
      } catch (error) {
        failed = { error };
        throw error;
      }
    });
  } catch (error) {
    if (finished) return finished.value;
    // The work's own error knows more than the end of the connection.
    if (failed && connection?.aborted) throw failed.error;
    if (started || !connection?.aborted) throw error;
    throw new PackTaskError(
      "World connection changed",
      "not_started",
      "WORLD_CHANGED"
    );
  }
}

/**
 * True when a fill error is the benign "0 blocks filled" case — Bedrock
 * returns this (and some adapters throw on it) when every target block is
 * already the requested block. That is a successful no-op, not a failure.
 */
export function isBenignZeroFill(err: unknown): boolean {
  return /\b0 blocks? filled/i.test(
    err instanceof Error ? err.message : String(err)
  );
}

/** Bounding box of a list of {from,to} rectangles. */
export function boundsOfRectangles(
  rectangles: Array<{
    from: { x: number; y: number; z: number };
    to: { x: number; y: number; z: number };
  }>
): RegionBounds | null {
  if (!rectangles.length) return null;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const r of rectangles) {
    minX = Math.min(minX, r.from.x, r.to.x);
    minY = Math.min(minY, r.from.y, r.to.y);
    minZ = Math.min(minZ, r.from.z, r.to.z);
    maxX = Math.max(maxX, r.from.x, r.to.x);
    maxY = Math.max(maxY, r.from.y, r.to.y);
    maxZ = Math.max(maxZ, r.from.z, r.to.z);
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}
