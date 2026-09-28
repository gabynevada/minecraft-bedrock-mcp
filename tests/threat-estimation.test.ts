import { test, expect } from "bun:test";
import {
  projectileContact,
  meleeContact,
} from "../behavior-pack/src/threat-estimation.js";
const origin = { x: 0, y: 0, z: 0 },
  still = { ...origin };
test("projectile path predicts contact, not proximity", () => {
  expect(
    projectileContact(
      { x: 0, y: 1, z: 8 },
      { x: 0, y: 0, z: -1 },
      origin,
      still
    )
  ).toBeCloseTo(7.55);
  expect(
    projectileContact({ x: 0, y: 1, z: 8 }, { x: 0, y: 0, z: 1 }, origin, still)
  ).toBeUndefined();
  expect(
    projectileContact(
      { x: 2, y: 1, z: 8 },
      { x: 0, y: 0, z: -1 },
      origin,
      still
    )
  ).toBeUndefined();
  expect(
    projectileContact(
      { x: 0, y: 4, z: 8 },
      { x: 0, y: 0, z: -1 },
      origin,
      still
    )
  ).toBeUndefined();
  expect(
    projectileContact({ x: 0, y: 1, z: 8 }, still, origin, still)
  ).toBeUndefined();
  expect(
    projectileContact(
      { x: 0, y: 1, z: 20 },
      { x: 0, y: 0, z: -1 },
      origin,
      still
    )
  ).toBeUndefined();
});
test("projectile prediction includes actor motion and rejects nonfinite input", () => {
  expect(
    projectileContact({ x: 0, y: 1, z: 8 }, { x: 0, y: 0, z: -1 }, origin, {
      x: 1,
      y: 0,
      z: 0,
    })
  ).toBeUndefined();
  expect(
    projectileContact(
      { x: NaN, y: 1, z: 8 },
      { x: 0, y: 0, z: -1 },
      origin,
      still
    )
  ).toBeUndefined();
});
test("melee estimate requires facing and imminent closing or reach", () => {
  const p = { x: 0, y: 0, z: 4 },
    towards = { x: 0, y: 0, z: -1 };
  expect(
    meleeContact(p, { x: 0, y: 0, z: -0.1 }, towards, origin, still)
  ).toBeCloseTo(10);
  expect(meleeContact(p, still, towards, origin, still)).toBeUndefined();
  expect(
    meleeContact(p, { x: 0, y: 0, z: 0.1 }, towards, origin, still)
  ).toBeUndefined();
  expect(
    meleeContact({ x: 0, y: 0, z: 2 }, still, towards, origin, still)
  ).toBe(0);
  expect(
    meleeContact(
      { x: 0, y: 0, z: 2 },
      still,
      { x: 0, y: 0, z: 1 },
      origin,
      still
    )
  ).toBeUndefined();
  expect(
    meleeContact({ x: 0, y: 4, z: 2 }, still, towards, origin, still)
  ).toBeUndefined();
});
