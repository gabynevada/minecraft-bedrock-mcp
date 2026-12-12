/** Run with bun tests/render-performance.ts. No Minecraft connection required. */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { VoxelPool } from "../src/utils/render/voxel-pool.js";
import {
  renderVoxelViews,
  toToolImages,
  type VoxelViewInput,
} from "../src/utils/render/views.js";

const pool = new VoxelPool();
const median = (values: number[]) =>
  Math.round(
    values.sort((a, b) => a - b)[Math.floor(values.length / 2)]! * 10
  ) / 10;
try {
  for (const views of [
    ["iso"],
    ["iso_ne", "iso_nw", "iso_se", "iso_sw"],
  ] as const) {
    const input: VoxelViewInput = {
      views,
      origin: { x: 0, y: 0, z: 0 },
      size: [32, 32, 32],
      packed: {
        indices: new Uint16Array(32768).fill(1),
        palette: [{ block: "minecraft:stone", states: {} }],
      },
    };
    const direct = () => toToolImages(renderVoxelViews(input));
    const expected = direct();
    for (const mode of ["direct", "pool"]) {
      const elapsed: number[] = [],
        timer: number[] = [];
      for (let i = -1; i < 5; i++) {
        const start = performance.now();
        const tick = delay(1).then(() => performance.now() - start);
        const result: ReturnType<typeof direct> =
          mode === "direct" ? direct() : await pool.render(input);
        const duration = performance.now() - start;
        const timerMs = await tick;
        assert.deepEqual(result, expected);
        if (i >= 0) {
          elapsed.push(duration);
          timer.push(timerMs);
        }
      }
      console.log({
        mode,
        views: views.length,
        medianMs: median(elapsed),
        timerMedianMs: median(timer),
      });
    }
    if (views.length === 4) {
      const snapshot = {};
      for (const shared of [false, true]) {
        const elapsed: number[] = [];
        for (let i = -1; i < 5; i++) {
          const start = performance.now();
          const images: ReturnType<typeof direct>[] = await Promise.all(
            Array.from({ length: 8 }, () =>
              shared ? pool.renderSnapshot(snapshot, input) : pool.render(input)
            )
          );
          if (i >= 0) elapsed.push(performance.now() - start);
          for (const result of images) assert.deepEqual(result, expected);
        }
        console.log({ shared, subscribers: 8, medianMs: median(elapsed) });
      }
    }
  }
} finally {
  pool.dispose();
}
