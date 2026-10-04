import { expect, test } from "bun:test";
import { probeLoadedRegion } from "../behavior-pack/src/region-readiness.js";

const noPause = () => undefined;

test("readiness checks interior chunks and vertical sections, with exact Y bounds", async () => {
  const seen: Array<{ x: number; y: number; z: number }> = [];
  const result = await probeLoadedRegion(
    { x: 33.9, y: 49.9, z: 33.9 },
    { x: -1.1, y: -1.1, z: -1.1 },
    (location) => {
      seen.push(location);
      return true;
    },
    noPause
  );
  expect(result).toEqual({ loaded: true, checked: 96 });
  expect([...new Set(seen.map((p) => p.x))]).toEqual([-2, 0, 16, 32]);
  expect([...new Set(seen.map((p) => p.z))]).toEqual([-2, 0, 16, 32]);
  expect([...new Set(seen.map((p) => p.y))]).toEqual([-2, 0, 16, 32, 48, 49]);
  expect(new Set(seen.map((p) => `${p.x},${p.y},${p.z}`)).size).toBe(96);
});

test("readiness does not infer an unloaded interior chunk from loaded corners", async () => {
  const result = await probeLoadedRegion(
    { x: 0, y: 64, z: 0 },
    { x: 47, y: 64, z: 47 },
    ({ x, z }) => x !== 16 || z !== 16,
    noPause
  );
  expect(result).toEqual({ loaded: false, checked: 5 });
});

test("readiness fails closed when the top or an intermediate sky section is unavailable", async () => {
  for (const unavailableY of [128, 319]) {
    const result = await probeLoadedRegion(
      { x: 0, y: -64, z: 0 },
      { x: 0, y: 319, z: 0 },
      ({ y }) => y !== unavailableY,
      noPause
    );
    expect(result.loaded).toBe(false);
  }
});

test("readiness rejects missing or throwing native blocks without reporting loaded air", async () => {
  const point = { x: 0, y: 64, z: 0 };
  expect(await probeLoadedRegion(point, point, () => false, noPause)).toEqual({
    loaded: false,
    checked: 1,
  });
  expect(
    await probeLoadedRegion(
      point,
      point,
      () => {
        throw new Error("LocationInUnloadedChunkError");
      },
      noPause
    )
  ).toEqual({ loaded: false, checked: 1 });
});

test("readiness bounds work before allocating or calling native probes", async () => {
  let probes = 0;
  for (const to of [
    { x: NaN, y: 0, z: 0 },
    { x: Infinity, y: 0, z: 0 },
    { x: Number.MAX_VALUE, y: 0, z: 0 },
    { x: 16 * 4096, y: 0, z: 0 },
    { x: 16 * 99, y: 16 * 99, z: 16 * 99 },
  ]) {
    expect(
      await probeLoadedRegion(
        { x: 0, y: 0, z: 0 },
        to,
        () => {
          probes++;
          return true;
        },
        noPause
      )
    ).toEqual({ loaded: false, checked: 0 });
  }
  expect(probes).toBe(0);
});

test("readiness pauses at bounded intervals and checks at most 4096 locations", async () => {
  let probes = 0;
  let checkpoints = 0;
  expect(
    await probeLoadedRegion(
      { x: 0, y: 0, z: 0 },
      { x: 16 * 4095, y: 0, z: 0 },
      () => {
        probes++;
        return true;
      },
      async () => {
        expect(probes % 16).toBe(0);
        checkpoints++;
      }
    )
  ).toEqual({ loaded: true, checked: 4096 });
  expect(checkpoints).toBe(256);
});
