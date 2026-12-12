import { expect, test } from "bun:test";
import { VoxelPool } from "../src/utils/render/voxel-pool.js";
import {
  renderVoxelViews,
  toToolImages,
  type VoxelViewInput,
} from "../src/utils/render/views.js";

function fixture() {
  return {
    size: [16, 16, 32],
    origin: { x: -8, y: 5, z: 1 },
    packed: {
      indices: Uint16Array.from({ length: 8192 }, (_, i) =>
        i % 127 === 0 ? 0 : (i % 2) + 1
      ),
      palette: [
        { block: "minecraft:stone", states: {} },
        { block: "minecraft:oak_log", states: { pillar_axis: "z" } },
      ],
    },
    entities: [{ typeId: "minecraft:cow", x: 1, y: 14, z: 15 }],
    cutY: 14,
    views: ["iso_nw", "north", "iso_se"],
  } satisfies VoxelViewInput;
}

test("workers preserve exact PNG order, cuts, unknown cells and reusable snapshots", async () => {
  const pool = new VoxelPool();
  const input = fixture();
  const expected = toToolImages(renderVoxelViews(input));
  try {
    const results = await Promise.all([pool.render(input), pool.render(input)]);
    for (const images of results) expect(images).toEqual(expected);
    expect(input.packed.indices.length).toBe(8192);
    expect(await pool.render(input)).toEqual(expected);
  } finally {
    pool.dispose();
  }
});

test("bounded rendering releases cancelled queue entries and settles all work on shutdown", async () => {
  const pool = new VoxelPool();
  const input = fixture();
  const running = new AbortController();
  const queued = new AbortController();
  const jobs = Array.from({ length: 10 }, (_, i) =>
    pool.render(
      input,
      i === 0 ? running.signal : i === 9 ? queued.signal : undefined
    )
  );
  const settled = Promise.allSettled(jobs);
  try {
    await expect(pool.render(input)).rejects.toThrow("queue full");
    running.abort(new Error("active cancelled"));
    queued.abort(new Error("waiting cancelled"));
    const replacement = pool.render(input);
    pool.dispose();
    await expect(replacement).rejects.toThrow("closed");
    const results = await settled;
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(results[0]).toMatchObject({ reason: new Error("active cancelled") });
    expect(results[9]).toMatchObject({
      reason: new Error("waiting cancelled"),
    });
    await expect(pool.render(input)).rejects.toThrow("closed");
  } finally {
    pool.dispose();
  }
});

test("identical snapshot subscribers share one frame and retain independent cancellation", async () => {
  const pool = new VoxelPool();
  const snapshot = {};
  const input = fixture();
  const active: AbortSignal[] = [];
  pool.render = async (_, signal) => {
    active.push(signal!);
    await Bun.sleep(5);
    return [{ mimeType: "image/png", data: "original" }];
  };
  const a = new AbortController();
  const first = pool.renderSnapshot(snapshot, input, a.signal);
  const others = Promise.all(
    Array.from({ length: 12 }, () => pool.renderSnapshot(snapshot, input))
  );
  a.abort(new Error("first left"));
  await expect(first).rejects.toThrow("first left");
  const images = await others;
  expect(active).toHaveLength(1);
  expect(active[0]?.aborted).toBe(false);
  images[0]![0]!.data = "changed";
  expect(images[1]![0]!.data).toBe("original");
  await Promise.all([
    pool.renderSnapshot(snapshot, input),
    pool.renderSnapshot({}, input),
    pool.renderSnapshot(snapshot, { ...input, cutY: 15 }),
    pool.renderSnapshot(snapshot, {
      ...input,
      views: [...input.views].reverse(),
    }),
  ]);
  expect(active).toHaveLength(5);
  const last = new AbortController();
  const pending = pool.renderSnapshot(snapshot, input, last.signal);
  last.abort(new Error("all left"));
  await expect(pending).rejects.toThrow("all left");
  expect(active[active.length - 1]?.aborted).toBe(true);
  pool.dispose();
});
