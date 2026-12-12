import { agentContext } from "../agent/context.js";
import type { World } from "../types/minecraft.js";
import type { Bounds3, PackedVolume } from "./types.js";
import { readPackedVolume, validateBounds3 } from "./reader.js";

interface SharedRead {
  controller: AbortController;
  result: Promise<PackedVolume>;
  subscribers: number;
}
const pending = new WeakMap<World, Map<string, SharedRead>>();

/** Only export consumers can share immutable grids. Site validation,
 * inspection, checkpoint capture and post-write verification stay independent.
 * The bridge advances readEpoch before a pack can see any of the samples. */
export async function readExportVolume(
  world: World,
  input: Bounds3
): Promise<PackedVolume> {
  const context = agentContext.getStore();
  const epoch = world.readEpoch;
  if (!context?.access || epoch === undefined || !world.supportsRegionReads)
    return readPackedVolume(world, input);
  const { signal, access } = context;
  signal?.throwIfAborted();
  const bounds = validateBounds3(input);
  const key = JSON.stringify([epoch, access.role, access.principal, bounds]);
  let reads = pending.get(world);
  if (!reads) pending.set(world, (reads = new Map()));
  let entry = reads.get(key);
  if (!entry) {
    const controller = new AbortController();
    const result = agentContext.run(
      { ...context, signal: controller.signal },
      () => readPackedVolume(world, bounds)
    );
    const created = { controller, result, subscribers: 0 };
    entry = created;
    reads.set(key, created);
    const clear = () => {
      if (reads.get(key) === created) reads.delete(key);
    };
    void result.then(clear, clear);
  }
  const shared = entry;
  shared.subscribers++;
  return new Promise<PackedVolume>((resolve, reject) => {
    let active = true;
    const release = () => {
      active = false;
      signal?.removeEventListener("abort", cancel);
      shared.subscribers--;
    };
    const cancel = () => {
      release();
      if (shared.subscribers === 0) {
        reads.delete(key);
        shared.controller.abort(signal?.reason);
        // The last caller drains any in-flight lease acquisition and cleanup.
        const drained = () => reject(signal?.reason);
        void shared.result.then(drained, drained);
      } else reject(signal?.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    void shared.result.then(
      (grid) => {
        if (!active) return;
        release();
        // Metadata may be returned directly to separate tool callers.
        resolve({
          ...grid,
          bounds,
          coverage: { ...grid.coverage },
          capture: { ...grid.capture },
        });
      },
      (error) => {
        if (!active) return;
        release();
        reject(error);
      }
    );
  });
}
