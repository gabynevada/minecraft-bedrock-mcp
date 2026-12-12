import { agentContext } from "../agent/context.js";
import type { World } from "../types/minecraft.js";
import type { Bounds3, PackedVolume } from "./types.js";
import { readPackedVolume, validateBounds3 } from "./reader.js";

import { SharedWork } from "../utils/shared-work.js";

const pending = new SharedWork<PackedVolume>();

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
  const grid = await pending.join(world, key, signal, (sharedSignal) =>
    agentContext.run({ ...context, signal: sharedSignal }, () =>
      readPackedVolume(world, bounds)
    )
  );
  return {
    ...grid,
    bounds,
    coverage: { ...grid.coverage },
    capture: { ...grid.capture },
  };
}
