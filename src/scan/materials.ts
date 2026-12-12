import type { World } from "../types/minecraft.js";
import type { BlockDefaults } from "../transport/task-protocol.js";
import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import { readBatches } from "../utils/bounded-reads.js";
import { object, states } from "./block-data.js";

/** Cache completed lookups for one world. Never share cancellable requests. */
export class MaterialDefaults {
  private readonly cache = new Map<string, BlockDefaults["states"]>();
  clear() {
    this.cache.clear();
  }

  async resolve(world: World, blocks: string[], current: () => boolean) {
    const check = () => {
      if (!current()) throw new Error("World changed during schematic lookup");
    };
    check();
    const result = new Map<string, BlockDefaults["states"]>();
    const missing = [...new Set(blocks)].filter((block) => {
      const cached = this.cache.get(block);
      if (cached) result.set(block, cached);
      return !cached;
    });
    const bulk = world.supportsMaterialDefaults;
    await readBatches(
      missing,
      bulk ? SCAN_LIMITS.MATERIAL_BATCH : 1,
      async (batch) => {
        check();
        const response = await world.blockQueryOp(
          bulk
            ? { op: "defaults", blockTypes: batch }
            : { op: "describe", blockType: batch[0]! }
        );
        check();
        const data = object(response.data);
        const rows = bulk
          ? data?.defaults
          : [
              {
                block: data?.block ?? batch[0],
                states: object(data?.example)?.states,
              },
            ];
        const invalid = new Error(
          `Runtime defaults unavailable for ${batch.join(", ")}; transformation/checkpoint placement refused`
        );
        if (
          response.statusCode !== 0 ||
          !Array.isArray(rows) ||
          rows.length !== batch.length
        )
          throw invalid;
        for (const [i, block] of batch.entries()) {
          const row = object(rows[i]);
          const normalized = states(row?.states);
          if (row?.block !== block || !normalized) throw invalid;
          result.set(block, normalized);
        }
        return true;
      },
      { scope: world }
    );
    check();
    // Publish only after every response has passed validation.
    for (const block of missing) {
      if (this.cache.size >= 512 && !this.cache.has(block))
        this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(block, result.get(block)!);
    }
    return result;
  }
}
