import { expect, test } from "bun:test";
import {
  PACK_CAPABILITIES,
  negotiateCapabilities,
} from "../src/transport/task-protocol.js";

test("the current pack negotiates all its features and an older hello resets them", () => {
  expect(negotiateCapabilities(PACK_CAPABILITIES)).toEqual(PACK_CAPABILITIES);
  expect(Object.values(negotiateCapabilities()).every((flag) => !flag)).toBe(
    true
  );
});

test("capabilities require explicit true and their underlying protocol", () => {
  const flags = negotiateCapabilities({
    smallWriteBatches: true,
    guardedWrites: true,
    regionRanges: true,
    uniformRegions: true,
    sparseRegions: true,
    guardedViews: true,
    jobEvents: true,
    readDispatch: true,
    initialReadDispatch: true,
    compactReads: "true" as unknown as boolean,
    biomes: true,
  });
  expect(Object.entries(flags).filter(([, enabled]) => enabled)).toEqual([
    ["biomes", true],
  ]);
});
